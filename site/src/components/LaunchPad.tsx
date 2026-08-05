import { useCallback, useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { formatEther, parseEther } from "viem";
import { connect, hasWallet, parseEthInput } from "../lib/wallet";
import {
  createPoolsTradeLaunch,
  defaultRequiredRaise,
  exitAuctionBid,
  hoursToAuctionBlocks,
  isJackpotPoolOpen,
  listAuctionBids,
  listJackpotLaunches,
  migrateLaunch,
  prepareJackpotCreator,
  quoteLabelOnChain,
  readAuctionStatus,
  readMigrationStatus,
  readErc20Meta,
  readLaunchTokenMeta,
  readQuoteBalance,
  readTokenBalance,
  simulateJackpotExactIn,
  submitAuctionBid,
  swapJackpotExactIn,
  explainMigrateError,
  type AuctionStatus,
  type ListedLaunch,
  type QuoteKind,
  JACKPOT_HOOK,
  LIQUIDITY_LAUNCHER,
  LBP_STRATEGY,
  IOU,
  ROBINHOODS,
  AUCTION_SUPPLY_BPS,
  LP_RESERVE_BPS,
} from "../lib/poolsTrade";
import { resolveLogo, uploadTokenLogo } from "../lib/logos";
import { fmtQuote, shortAddr } from "../lib/format";
import { client } from "../lib/chain";
import {
  fetchAllQuoteMarkets,
  formatMarketLine,
  type QuoteMarket,
} from "../lib/quoteMarkets";

type Phase =
  | "idle"
  | "connecting"
  | "creating"
  | "uploading"
  | "bidding"
  | "swapping"
  | "done"
  | "error";
type Tab = "create" | "live" | "detail";
type SwapSide = "buy" | "sell";

type LaunchRow = ListedLaunch & { name?: string; symbol?: string };

function launchDeepLink(token: Address): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "https://holdsum.lol";
  return `${origin}/#/launch/${token.toLowerCase()}`;
}

function quoteTag(currency: Address): string {
  const c = currency.toLowerCase();
  if (c === IOU.toLowerCase()) return "IOU";
  if (c === ROBINHOODS.toLowerCase()) return "ROBINHOODS";
  if (c === "0x0000000000000000000000000000000000000000") return "ETH";
  return shortAddr(currency);
}

export function LaunchPad({
  onClose,
  onLaunched,
  focusToken,
}: {
  onClose: () => void;
  onLaunched: () => void;
  /** Open detail for this token (from #/launch/0x…) */
  focusToken?: string | null;
}) {
  const [tab, setTab] = useState<Tab>(focusToken ? "live" : "create");
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [quote, setQuote] = useState<QuoteKind>("IOU");
  const [auctionHours, setAuctionHours] = useState(1);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreview, setLogoPreview] = useState<string | null>(null);
  const [account, setAccount] = useState<Address | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [launches, setLaunches] = useState<LaunchRow[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [selected, setSelected] = useState<LaunchRow | null>(null);
  const [meta, setMeta] = useState<{
    name: string;
    symbol: string;
    description?: string;
    website?: string;
    image?: string;
  } | null>(null);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [bn, setBn] = useState(0n);
  const [auction, setAuction] = useState<AuctionStatus | null>(null);
  const [auctionErr, setAuctionErr] = useState<string | null>(null);
  const [blocksPerHour, setBlocksPerHour] = useState(36_000);
  const [bidAmount, setBidAmount] = useState("1");
  const [quoteBal, setQuoteBal] = useState<bigint | null>(null);
  const [lastBidId, setLastBidId] = useState<bigint | null>(null);
  const [bids, setBids] = useState<
    { id: bigint; owner: Address; amount: bigint; blockNumber: bigint; txHash: `0x${string}` }[]
  >([]);
  /** Live quote marks (Dex + on-chain supply) → 2.5% raise target */
  const [markets, setMarkets] = useState<Partial<Record<QuoteKind, QuoteMarket>>>({});
  const [marketsErr, setMarketsErr] = useState<string | null>(null);
  /** Jackpot pool live (migrated or seeded) → show swap */
  const [poolOpen, setPoolOpen] = useState(false);
  const [swapSide, setSwapSide] = useState<SwapSide>("buy");
  const [swapAmt, setSwapAmt] = useState("1");
  const [tokenBal, setTokenBal] = useState<bigint | null>(null);
  const [swapEstOut, setSwapEstOut] = useState<bigint | null>(null);

  const valid = name.trim().length > 0 && symbol.trim().length > 0;
  const busy =
    phase === "connecting" ||
    phase === "creating" ||
    phase === "uploading" ||
    phase === "bidding" ||
    phase === "swapping";
  const estBlocks = Math.max(100, Math.floor(auctionHours * blocksPerHour));
  const estMinutes = Math.round((estBlocks / blocksPerHour) * 60);

  const refreshList = useCallback(async () => {
    setLoadingList(true);
    try {
      const [list, block] = await Promise.all([listJackpotLaunches(), client.getBlockNumber()]);
      setBn(block);
      // show rows immediately, then fill ERC20 name/symbol (UERC20 metadata)
      setLaunches(list);
      const enriched = await Promise.all(
        list.map(async (l) => {
          try {
            const m = await readErc20Meta(l.token);
            return { ...l, name: m.name, symbol: m.symbol };
          } catch {
            return l;
          }
        }),
      );
      setLaunches(enriched);
      return enriched;
    } catch (e) {
      console.warn(e);
      return [] as LaunchRow[];
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // load explore list once on open; honor focusToken deeplink; measure RH block rate
  useEffect(() => {
    void (async () => {
      try {
        const { blocksPerHour: bph } = await hoursToAuctionBlocks(1);
        setBlocksPerHour(bph);
      } catch {
        /* keep 36k default */
      }
      const list = await refreshList();
      if (!focusToken) return;
      const hit = list.find((l) => l.token.toLowerCase() === focusToken.toLowerCase());
      if (hit) {
        setSelected(hit);
        setTab("detail");
      } else {
        setMessage(`launch ${shortAddr(focusToken as Address)} not in indexed window`);
        setTab("live");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // realtime quote prices / mcap / 2.5% supply raise (poll while create open)
  useEffect(() => {
    if (tab !== "create") return;
    let cancelled = false;
    const pull = async () => {
      try {
        const all = await fetchAllQuoteMarkets();
        if (cancelled) return;
        setMarkets(all);
        setMarketsErr(null);
      } catch (e) {
        if (!cancelled) {
          setMarketsErr(e instanceof Error ? e.message.slice(0, 80) : "price feed fail");
        }
      }
    };
    void pull();
    const iv = setInterval(() => void pull(), 45_000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [tab]);

  useEffect(() => {
    if (!logoFile) {
      setLogoPreview(null);
      return;
    }
    const url = URL.createObjectURL(logoFile);
    setLogoPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [logoFile]);

  useEffect(() => {
    if (!selected) {
      setMeta(null);
      setLogoUrl(null);
      setAuction(null);
      setAuctionErr(null);
      setPoolOpen(false);
      setTokenBal(null);
      setSwapEstOut(null);
      return;
    }
    let cancelled = false;
    setLogoUrl(null);
    setPoolOpen(false);
    readLaunchTokenMeta(selected.token)
      .then((m) => {
        if (cancelled) return;
        setMeta({
          name: m.name,
          symbol: m.symbol,
          description: m.description,
          website: m.website,
          image: m.image,
        });
      })
      .catch(() => {
        readErc20Meta(selected.token).then((m) => {
          if (!cancelled) setMeta({ name: m.name, symbol: m.symbol });
        });
      });
    resolveLogo(selected.token).then((u) => {
      if (!cancelled) setLogoUrl(u);
    });
    setAuction(null);
    setAuctionErr(null);
    const pull = async () => {
      try {
        const s = await readAuctionStatus(selected.initializer);
        if (cancelled) return;
        setAuction(s);
        setBn(s.now);
        setAuctionErr(null);
      } catch (e) {
        if (!cancelled) setAuctionErr(e instanceof Error ? e.message.slice(0, 100) : "auction read failed");
      }
      try {
        const b = await listAuctionBids(selected.initializer, selected.blockNumber);
        if (!cancelled) setBids(b);
      } catch {
        if (!cancelled) setBids([]);
      }
      try {
        const open = await isJackpotPoolOpen(selected.token, selected.currency);
        if (!cancelled) setPoolOpen(open);
      } catch {
        if (!cancelled) setPoolOpen(false);
      }
      if (account) {
        try {
          const [qBal, tBal] = await Promise.all([
            readQuoteBalance(quoteKindFromCurrency(selected.currency), account),
            readTokenBalance(selected.token, account),
          ]);
          if (!cancelled) {
            setQuoteBal(qBal);
            setTokenBal(tBal);
          }
        } catch {
          if (!cancelled) {
            setQuoteBal(null);
            setTokenBal(null);
          }
        }
      } else if (!cancelled) {
        setQuoteBal(null);
        setTokenBal(null);
      }
    };
    void pull();
    // live poll while detail open (~3s — RH is fast)
    const iv = setInterval(() => void pull(), 3_000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [selected, account]);

  // soft quote for swap amount (when pool open + wallet)
  useEffect(() => {
    if (!selected || !poolOpen || !account) {
      setSwapEstOut(null);
      return;
    }
    const amt = parseEthInput(swapAmt);
    if (amt <= 0n) {
      setSwapEstOut(null);
      return;
    }
    let cancelled = false;
    const tokenIn = swapSide === "buy" ? selected.currency : selected.token;
    const t = setTimeout(() => {
      void simulateJackpotExactIn({
        account,
        token: selected.token,
        currency: selected.currency,
        tokenIn,
        amountIn: amt,
      }).then((out) => {
        if (!cancelled) setSwapEstOut(out);
      });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [selected, poolOpen, account, swapSide, swapAmt]);

  function onLogoPick(file: File | null) {
    if (!file) {
      setLogoFile(null);
      return;
    }
    if (!file.type.startsWith("image/")) {
      setMessage("logo must be an image (png/jpeg/webp/gif)");
      return;
    }
    if (file.size > 2_000_000) {
      setMessage("logo must be under 2MB");
      return;
    }
    setMessage(null);
    setLogoFile(file);
  }

  async function ensureAcct(): Promise<Address> {
    if (account) return account;
    setPhase("connecting");
    const a = await connect();
    setAccount(a);
    return a;
  }

  async function onCreate() {
    try {
      setMessage(null);
      const acct = await ensureAcct();
      setPhase("creating");
      const { blocks, blocksPerHour: bph } = await hoursToAuctionBlocks(auctionHours);
      setBlocksPerHour(bph);
      const sym = symbol.trim().slice(0, 12);
      const liveRaise = markets[quote]?.suggestedRaise;
      const requiredCurrencyRaised =
        liveRaise != null && liveRaise > 0n ? liveRaise : defaultRequiredRaise(quote);
      const { tx, token, initializer } = await createPoolsTradeLaunch({
        account: acct,
        name: name.trim(),
        symbol: sym,
        quote,
        auctionBlocks: blocks,
        requiredCurrencyRaised,
      });

      let logoNote = "";
      if (logoFile && token) {
        setPhase("uploading");
        try {
          await uploadTokenLogo({ file: logoFile, address: token, symbol: sym });
          logoNote = " · logo ok";
        } catch (logoErr) {
          console.warn("logo upload failed", logoErr);
          logoNote = ` · logo skipped: ${logoErr instanceof Error ? logoErr.message.slice(0, 48) : "fail"}`;
        }
      }

      setPhase("done");
      setMessage(
        `launched ${token ?? "?"} · init ${initializer ?? "?"} · ${tx.slice(0, 10)}… · quote ${quoteLabelOnChain(quote)} · raise ${fmtQuote(requiredCurrencyRaised)} · LP fee 0 / hook 1%${logoNote}`,
      );
      onLaunched();
      await refreshList();
      setTab("live");
    } catch (e) {
      setPhase("error");
      const raw = e instanceof Error ? e.message : "launch failed";
      setMessage(raw.split("\n")[0].slice(0, 200));
    }
  }

  async function onPrepareAndMigrate(l: ListedLaunch) {
    try {
      setMessage(null);
      // Hard gate: LBP migrate on non-graduated auction returns LP reserves to recipient (you get the bag).
      const st = auction ?? (await readAuctionStatus(l.initializer));
      if (!st.graduated) {
        setPhase("error");
        setMessage(
          `cannot migrate: auction not graduated (raised ${fmtQuote(st.currencyRaised)} quote). migrating now dumps reserved supply — aborted.`,
        );
        return;
      }
      if (st.now < l.migrationBlock) {
        setPhase("error");
        setMessage(`cannot migrate until block ${l.migrationBlock.toString()} (now ${st.now.toString()})`);
        return;
      }

      const acct = await ensureAcct();
      const mig = await readMigrationStatus(l.initializer, l.token, l.currency, acct);
      if (mig.state === "already-recovered") {
        setPhase("error");
        setMessage(
          `already recovered — LP was sent to ${shortAddr(mig.recipient)} after a failed migrate. cannot re-migrate (InitializerNotRegistered).`,
        );
        return;
      }
      if (mig.state === "already-migrated") {
        setPhase("error");
        setMessage("already migrated to Jackpot pool");
        return;
      }
      if (mig.state === "pool-id-cleared") {
        setPhase("error");
        setMessage(mig.hint);
        return;
      }
      if (mig.state === "ready" && mig.needsPrepare) {
        setPhase("creating");
        setMessage("preparing Jackpot creator…");
        // Self-serve prepareFromInitializer (creator wallet) or owner — never skip
        await prepareJackpotCreator(acct, l.token, l.currency, l.recipient, l.initializer);
      }

      setPhase("creating");
      setMessage("migrating to Jackpot pool…");
      const tx = await migrateLaunch(acct, l.initializer, l.token, l.currency);
      setPhase("done");
      setMessage(`migrated → Jackpot · ${tx}`);
      onLaunched();
      await refreshList();
      setAuction(await readAuctionStatus(l.initializer).catch(() => st));
    } catch (e) {
      setPhase("error");
      setMessage(explainMigrateError(e));
    }
  }

  const canMigrate = useMemo(() => {
    if (!selected || !auction) return false;
    return auction.graduated && auction.now >= selected.migrationBlock;
  }, [selected, auction]);

  const quoteSym = useMemo(
    () => (selected ? quoteTag(selected.currency) : "?"),
    [selected],
  );

  function quoteKindFromCurrency(currency: Address): QuoteKind {
    const c = currency.toLowerCase();
    if (c === ROBINHOODS.toLowerCase()) return "ROBINHOODS";
    if (c === "0x0000000000000000000000000000000000000000") return "ETH";
    return "IOU";
  }

  /** On-chain required when recovered from CCA bytecode; else quote default (create-time fallback only). */
  const requiredRaiseDisplay = useMemo(() => {
    if (auction?.requiredCurrencyRaised != null && auction.requiredCurrencyRaised > 0n) {
      return auction.requiredCurrencyRaised;
    }
    if (!selected) return defaultRequiredRaise("IOU");
    return defaultRequiredRaise(quoteKindFromCurrency(selected.currency));
  }, [selected, auction]);

  /** Stable bid notional from BidSubmitted events (does not thrash like demand Q96). */
  const bidTotal = useMemo(
    () => bids.reduce((acc, b) => acc + b.amount, 0n),
    [bids],
  );

  /** Primary meter = on-chain currencyRaised / required (what actually graduates). */
  const raisedFillPct = useMemo(() => {
    if (!auction) return 0;
    const req = requiredRaiseDisplay > 0n ? requiredRaiseDisplay : 1n;
    const raised = auction.currencyRaised;
    if (raised <= 0n) return 0;
    const pct = Number((raised * 10_000n) / req) / 100;
    return Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 0));
  }, [auction, requiredRaiseDisplay]);

  /** Secondary strip = bid book size vs required (demand, not filled). */
  const bidFillPct = useMemo(() => {
    const req = requiredRaiseDisplay > 0n ? requiredRaiseDisplay : 1n;
    if (bidTotal <= 0n) return 0;
    const pct = Number((bidTotal * 10_000n) / req) / 100;
    return Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 0));
  }, [bidTotal, requiredRaiseDisplay]);

  const raisedOverTarget =
    auction != null &&
    requiredRaiseDisplay > 0n &&
    auction.currencyRaised >= requiredRaiseDisplay;

  /** Degen countdown from remaining blocks × RH block rate. */
  const auctionClock = useMemo(() => {
    if (!auction) return null;
    const bph = blocksPerHour > 0 ? blocksPerHour : 36_000;
    const blocksToSecs = (blks: bigint) =>
      Math.max(0, Math.round((Number(blks < 0n ? 0n : blks) / bph) * 3600));
    const fmt = (secs: number) => {
      const s = Math.max(0, Math.floor(secs));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const r = s % 60;
      if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
      return `${m}:${String(r).padStart(2, "0")}`;
    };
    if (auction.phase === "upcoming") {
      const secs = blocksToSecs(auction.startBlock > auction.now ? auction.startBlock - auction.now : 0n);
      return { phase: "upcoming" as const, secs, display: fmt(secs), sub: "starts in", urgent: false };
    }
    if (auction.phase === "live") {
      const secs = blocksToSecs(auction.endBlock > auction.now ? auction.endBlock - auction.now : 0n);
      return {
        phase: "live" as const,
        secs,
        display: fmt(secs),
        sub: "left",
        urgent: secs > 0 && secs < 15 * 60,
      };
    }
    if (auction.phase === "ended-graduated" || auction.graduated) {
      return { phase: "graduated" as const, secs: 0, display: "GRAD", sub: "graduated", urgent: false };
    }
    return { phase: "ended" as const, secs: 0, display: "END", sub: "auction over", urgent: false };
  }, [auction, blocksPerHour]);

  /**
   * Real bid/time chart from on-chain auction window + BidSubmitted.
   * X = blocks (start → end), Y = cumulative bid notional. Now + required-raise markers.
   */
  const bidChart = useMemo(() => {
    if (!auction) return null;
    const start = auction.startBlock;
    const end = auction.endBlock > start ? auction.endBlock : start + 1n;
    const now = auction.now;
    const span = Number(end - start) || 1;
    const chrono = [...bids].sort((a, b) =>
      a.blockNumber === b.blockNumber ? 0 : a.blockNumber < b.blockNumber ? -1 : 1,
    );
    let cum = 0n;
    const series: { block: bigint; cum: bigint }[] = [{ block: start, cum: 0n }];
    for (const b of chrono) {
      cum += b.amount;
      const blk = b.blockNumber < start ? start : b.blockNumber > end ? end : b.blockNumber;
      series.push({ block: blk, cum });
    }
    const right = now < start ? start : now > end ? end : now;
    if (series[series.length - 1]!.block < right) {
      series.push({ block: right, cum });
    } else if (series.length === 1) {
      series.push({ block: right, cum: 0n });
    }

    const yMaxRaw =
      bidTotal > requiredRaiseDisplay
        ? bidTotal
        : requiredRaiseDisplay > 0n
          ? requiredRaiseDisplay
          : bidTotal > 0n
            ? bidTotal
            : 1n;
    // pad top so line isn't glued to ceiling
    const yCeil =
      yMaxRaw > 0n
        ? yMaxRaw + yMaxRaw / 8n > yMaxRaw
          ? yMaxRaw + yMaxRaw / 8n
          : yMaxRaw + 1n
        : 1n;

    const W = 400;
    const H = 132;
    const padL = 6;
    const padR = 6;
    const padT = 14;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const toX = (blk: bigint) => {
      const t = Number(blk - start) / span;
      return padL + Math.max(0, Math.min(1, t)) * plotW;
    };
    const toY = (v: bigint) => {
      const t = Number(v) / Number(yCeil);
      return padT + plotH - Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0)) * plotH;
    };

    let path = "";
    for (let i = 0; i < series.length; i++) {
      const x = toX(series[i]!.block);
      const y = toY(series[i]!.cum);
      if (i === 0) path = `M ${x.toFixed(1)} ${y.toFixed(1)}`;
      else {
        const prevY = toY(series[i - 1]!.cum);
        path += ` L ${x.toFixed(1)} ${prevY.toFixed(1)} L ${x.toFixed(1)} ${y.toFixed(1)}`;
      }
    }
    const last = series[series.length - 1]!;
    const lastX = toX(last.block);
    const baseY = padT + plotH;
    const area = `${path} L ${lastX.toFixed(1)} ${baseY} L ${toX(start).toFixed(1)} ${baseY} Z`;

    const dots = chrono.map((b) => {
      let running = 0n;
      for (const s of chrono) {
        running += s.amount;
        if (s.txHash === b.txHash && s.id === b.id) break;
      }
      const blk = b.blockNumber < start ? start : b.blockNumber > end ? end : b.blockNumber;
      return {
        key: b.txHash + b.id.toString(),
        x: toX(blk),
        y: toY(running),
        amount: b.amount,
      };
    });

    const nowClamped = now < start ? start : now > end ? end : now;
    const nowX = toX(nowClamped);
    const threshY =
      requiredRaiseDisplay > 0n ? toY(requiredRaiseDisplay > yCeil ? yCeil : requiredRaiseDisplay) : null;

    const blocksLeft = end > now ? end - now : 0n;
    const minsLeft =
      blocksPerHour > 0 ? Math.max(0, Math.round((Number(blocksLeft) / blocksPerHour) * 60)) : null;
    const elapsed = now > start ? now - start : 0n;
    const minsElapsed =
      blocksPerHour > 0 ? Math.max(0, Math.round((Number(elapsed) / blocksPerHour) * 60)) : null;

    return {
      W,
      H,
      path,
      area,
      dots,
      nowX,
      threshY,
      baseY,
      padT,
      plotH,
      yMaxLabel: fmtQuote(yMaxRaw),
      startLabel: start.toString(),
      endLabel: end.toString(),
      nowLabel: now.toString(),
      minsLeft,
      minsElapsed,
      empty: bids.length === 0,
      cumLabel: fmtQuote(bidTotal),
    };
  }, [auction, bids, bidTotal, requiredRaiseDisplay, blocksPerHour]);

  async function onApe() {
    if (!selected) return;
    try {
      setMessage(null);
      const acct = await ensureAcct();
      let amount: bigint;
      try {
        amount = parseEther(bidAmount.trim() || "0");
      } catch {
        throw new Error("invalid amount");
      }
      if (amount <= 0n) throw new Error("amount must be > 0");
      setPhase("bidding");
      const { tx, bidId } = await submitAuctionBid({
        account: acct,
        initializer: selected.initializer,
        amount,
      });
      if (bidId != null) setLastBidId(bidId);
      setPhase("done");
      setMessage(
        `bid ok · ${formatEther(amount)} ${quoteSym} · bidId ${bidId?.toString() ?? "?"} · ${tx.slice(0, 12)}…`,
      );
      const st = await readAuctionStatus(selected.initializer);
      setAuction(st);
      setBn(st.now);
      setQuoteBal(await readQuoteBalance(quoteKindFromCurrency(selected.currency), acct));
      setBids(await listAuctionBids(selected.initializer, selected.blockNumber));
    } catch (e) {
      setPhase("error");
      setMessage(e instanceof Error ? e.message.split("\n")[0].slice(0, 220) : "bid failed");
    }
  }

  async function onExitBid() {
    if (!selected || lastBidId == null) return;
    try {
      setMessage(null);
      const acct = await ensureAcct();
      setPhase("bidding");
      const tx = await exitAuctionBid({
        account: acct,
        initializer: selected.initializer,
        bidId: lastBidId,
      });
      setPhase("done");
      setMessage(`exitBid ${lastBidId.toString()} · ${tx.slice(0, 12)}…`);
      setAuction(await readAuctionStatus(selected.initializer));
    } catch (e) {
      setPhase("error");
      setMessage(e instanceof Error ? e.message.split("\n")[0].slice(0, 220) : "exit failed");
    }
  }

  async function onSwap() {
    if (!selected || !poolOpen) return;
    try {
      setMessage(null);
      const acct = await ensureAcct();
      const amount = parseEthInput(swapAmt);
      if (amount <= 0n) throw new Error("amount must be > 0");
      const tokenIn = swapSide === "buy" ? selected.currency : selected.token;
      const inSym = swapSide === "buy" ? quoteSym : meta?.symbol || "token";
      const outSym = swapSide === "buy" ? meta?.symbol || "token" : quoteSym;
      setPhase("swapping");
      setMessage(swapSide === "buy" ? "swapping quote → token…" : "swapping token → quote…");
      const { tx, amountOut } = await swapJackpotExactIn({
        account: acct,
        token: selected.token,
        currency: selected.currency,
        tokenIn,
        amountIn: amount,
      });
      setPhase("done");
      setMessage(
        `swapped ${fmtQuote(amount)} ${inSym} → ${fmtQuote(amountOut)} ${outSym} · ${tx.slice(0, 12)}… · 1% hook`,
      );
      const [qBal, tBal] = await Promise.all([
        readQuoteBalance(quoteKindFromCurrency(selected.currency), acct),
        readTokenBalance(selected.token, acct),
      ]);
      setQuoteBal(qBal);
      setTokenBal(tBal);
    } catch (e) {
      setPhase("error");
      const raw = e instanceof Error ? e.message : "swap failed";
      setMessage(raw.split("\n")[0].slice(0, 220));
    }
  }

  const tokenSym = meta?.symbol || (selected ? shortAddr(selected.token) : "TOKEN");
  const swapInSym = swapSide === "buy" ? quoteSym : tokenSym;
  const swapOutSym = swapSide === "buy" ? tokenSym : quoteSym;
  const swapInBal = swapSide === "buy" ? quoteBal : tokenBal;

  return (
    <div className="sheetveil" data-component="launchpad-veil" onClick={onClose} role="presentation">
      <div
        className="sheet sheet--wide"
        data-component="launchpad"
        role="dialog"
        aria-modal="true"
        aria-label="launch"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet__grab" data-el="lp-grab" aria-hidden="true" />
        <header className="sheet__head" data-el="lp-head">
          <h2 className="sheet__title" data-el="lp-title">
            LAUNCH
          </h2>
          <button className="sheet__close" data-el="lp-close" onClick={onClose} aria-label="close">
            ✕
          </button>
        </header>

        <p className="board__rule" data-el="lp-explainer">
          <b data-el="lp-b">Crowd</b> on Uni LBP (IOU/ROBINHOODS) → <b data-el="lp-b2">Jackpot</b> pool.
          UI shows ETH; rails settle quote. Hook fee 1% · LP fee 0.
        </p>

        <div className="lp-tabs" data-component="lp-tabs">
          {(["create", "live"] as Tab[]).map((t) => (
            <button
              key={t}
              type="button"
              className={`lp-tab${tab === t || (tab === "detail" && t === "live") ? " lp-tab--on" : ""}`}
              data-el={`lp-tab-${t}`}
              data-testid={`lp-tab-${t}`}
              onClick={() => {
                setTab(t);
                if (t === "live") setSelected(null);
              }}
            >
              {t}
            </button>
          ))}
        </div>

        {tab === "create" && (
          <div className="lp-create" data-component="lp-create">
            <div className="ls-row" data-el="lp-name-row">
              <label className="field" data-el="lp-name-field">
                <span className="field__label">name</span>
                <div className="amt">
                  <input
                    className="amt__input"
                    data-testid="lp-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="frog"
                    disabled={busy}
                  />
                </div>
              </label>
              <label className="field" data-el="lp-sym-field">
                <span className="field__label">symbol</span>
                <div className="amt">
                  <input
                    className="amt__input"
                    data-testid="lp-symbol"
                    value={symbol}
                    onChange={(e) => setSymbol(e.target.value.slice(0, 12))}
                    placeholder="FROG"
                    disabled={busy}
                  />
                </div>
              </label>
            </div>

            <label className="field ls-logo" data-component="lp-logo">
              <span className="field__label" data-el="lp-logo-label">
                logo (optional)
              </span>
              <div className="ls-logo__row" data-el="lp-logo-row">
                <div
                  className={`ls-logo__preview${logoPreview ? " ls-logo__preview--set" : ""}`}
                  data-el="lp-logo-preview"
                  aria-hidden={!logoPreview}
                >
                  {logoPreview ? (
                    <img src={logoPreview} alt="" data-el="lp-logo-img" />
                  ) : (
                    <span data-el="lp-logo-ph">?</span>
                  )}
                </div>
                <div className="ls-logo__controls" data-el="lp-logo-controls">
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="ls-logo__input"
                    data-el="lp-logo-input"
                    data-testid="lp-logo-input"
                    disabled={busy}
                    onChange={(e) => onLogoPick(e.target.files?.[0] ?? null)}
                    aria-label="token logo"
                  />
                  {logoFile && (
                    <button
                      type="button"
                      className="ls-logo__clear"
                      data-el="lp-logo-clear"
                      data-testid="lp-logo-clear"
                      disabled={busy}
                      onClick={() => onLogoPick(null)}
                    >
                      clear
                    </button>
                  )}
                  <span className="ls-logo__hint" data-el="lp-logo-hint">
                    png/jpeg/webp/gif · max 2MB · uploaded after launch
                  </span>
                </div>
              </div>
            </label>

            <label className="field" data-el="lp-quote-field">
              <span className="field__label">auction quote</span>
              <div className="lp-quote-pick" data-el="lp-quote-pick">
                {(["IOU", "ROBINHOODS", "ETH"] as QuoteKind[]).map((q) => (
                  <button
                    key={q}
                    type="button"
                    className={`lp-chip${quote === q ? " lp-chip--on" : ""}`}
                    data-testid={`lp-quote-${q}`}
                    data-el={`lp-quote-${q}`}
                    onClick={() => setQuote(q)}
                  >
                    {q === "ETH" ? "ETH" : q}
                  </button>
                ))}
              </div>
              <div className="lp-quote-live" data-el="lp-quote-live" data-component="lp-quote-live">
                {markets[quote] ? (
                  <>
                    <p className="num lp-quote-live__line" data-el="lp-quote-live-line">
                      {formatMarketLine(markets[quote]!)}
                    </p>
                    <p className="lp-quote-live__raise" data-el="lp-quote-live-raise">
                      graduate at{" "}
                      <b className="num">
                        {fmtQuote(markets[quote]!.suggestedRaise)} {quoteLabelOnChain(quote)}
                      </b>
                      {markets[quote]!.kind !== "ETH" && markets[quote]!.priceUsd > 0 ? (
                        <>
                          {" "}
                          · ≈$
                          {(
                            Number(formatEther(markets[quote]!.suggestedRaise)) *
                            markets[quote]!.priceUsd
                          ).toFixed(0)}
                        </>
                      ) : null}
                    </p>
                  </>
                ) : (
                  <p className="ls-logo__hint" data-el="lp-quote-live-load">
                    {marketsErr
                      ? `prices: ${marketsErr} · fallback raise ${fmtQuote(defaultRequiredRaise(quote))}`
                      : "loading live price / mcap / 2.5% supply raise…"}
                  </p>
                )}
                <p className="ls-logo__hint" data-el="lp-quote-hint">
                  IOU/RH raise = <b>2.5% of total supply</b> (on-chain). ETH ≈ 2.5% of deeper quote mcap.
                  Live via Dexscreener{markets[quote]?.source ? ` · ${markets[quote]!.source}` : ""}.
                </p>
              </div>
            </label>

            <label className="field" data-el="lp-hours-field">
              <span className="field__label">auction wall-clock hours</span>
              <div className="amt">
                <input
                  className="amt__input"
                  type="number"
                  min={0.1}
                  step={0.1}
                  value={auctionHours}
                  onChange={(e) => setAuctionHours(Number(e.target.value) || 1)}
                  data-testid="lp-hours"
                  disabled={busy}
                />
              </div>
              <span className="ls-logo__hint" data-el="lp-hours-hint">
                ≈ {estBlocks.toLocaleString()} blocks · ~{estMinutes} min wall · RH ~{blocksPerHour.toLocaleString()}{" "}
                blk/h (~0.1s/block — not 2s). Old builds used ×1800 → 2h field ≈ 6 min live.
              </span>
            </label>

            <p className="lp-split-policy" data-el="lp-split-policy" data-component="lp-split-policy">
              <b>supply split</b> · {Number(AUCTION_SUPPLY_BPS) / 100}% auction / {Number(LP_RESERVE_BPS) / 100}%
              LP on grad (not 50/50). Pool gets <b>raise + ≤25% supply</b> — rest is not free dump inventory.
              Migrate = prepare (creator) then Jackpot pool at auction price.
            </p>

            <div className="lp-meta" data-el="lp-meta">
              <div data-el="lp-meta-row">
                launcher <code>{shortAddr(LIQUIDITY_LAUNCHER)}</code>
              </div>
              <div data-el="lp-meta-row">
                LBP <code>{shortAddr(LBP_STRATEGY)}</code>
              </div>
              <div data-el="lp-meta-row">
                Jackpot <code>{shortAddr(JACKPOT_HOOK)}</code> · fee 0 + hook 1%
              </div>
            </div>

            <button
              type="button"
              className="cta"
              data-testid="lp-create-btn"
              disabled={!valid || busy || !hasWallet()}
              onClick={onCreate}
            >
              {phase === "uploading"
                ? "uploading logo…"
                : phase === "creating"
                  ? "launching…"
                  : phase === "connecting"
                    ? "connect…"
                    : "create on pools.trade rails"}
            </button>
          </div>
        )}

        {(tab === "live" || tab === "detail") && !selected && (
          <div className="lp-live" data-component="lp-live">
            <div className="lp-live__head" data-el="lp-live-head">
              <span data-el="lp-live-count">{loadingList ? "loading…" : `${launches.length} jackpot-hook launches`}</span>
              <button type="button" className="lp-chip" data-testid="lp-refresh" onClick={refreshList}>
                refresh
              </button>
            </div>
            {launches.length === 0 && !loadingList && (
              <p className="board__rule" data-el="lp-empty">
                no Jackpot-hook LBP launches indexed yet — create one above (block {bn.toString()}).
              </p>
            )}
            <ul className="lp-list" data-el="lp-list">
              {launches.map((l) => {
                const title =
                  l.symbol || l.name
                    ? `${l.symbol ?? "???"}${l.name && l.name !== l.symbol ? ` · ${l.name}` : ""}`
                    : shortAddr(l.token);
                return (
                  <li key={l.initializer} className="lp-list__item" data-el="lp-item">
                    <button
                      type="button"
                      className="lp-list__btn"
                      data-testid="lp-open"
                      onClick={() => {
                        setSelected(l);
                        setTab("detail");
                        if (l.name || l.symbol) {
                          setMeta({
                            name: l.name ?? l.symbol ?? "???",
                            symbol: l.symbol ?? "???",
                          });
                        }
                      }}
                    >
                      <span className="lp-list__meta" data-el="lp-item-meta">
                        <span className="lp-list__sym" data-el="lp-item-sym">
                          {title}
                        </span>
                        <span className="num lp-list__ca" data-el="lp-item-token" title={l.token}>
                          {shortAddr(l.token)}
                        </span>
                      </span>
                      <span data-el="lp-item-quote">{quoteTag(l.currency)}</span>
                      <span className="num" data-el="lp-item-mig">
                        mig @{l.migrationBlock.toString()}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {tab === "detail" && selected && (
          <div className="lp-detail" data-component="lp-detail">
            <button
              type="button"
              className="mintpage__back"
              data-testid="lp-back"
              data-el="lp-back"
              onClick={() => {
                setSelected(null);
                setTab("live");
                if (window.location.hash.toLowerCase().startsWith("#/launch/")) {
                  history.replaceState(null, "", window.location.pathname + window.location.search);
                }
              }}
            >
              ← live
            </button>

            <div className="lp-hero" data-component="lp-hero" data-el="lp-hero">
              <div className="lp-hero__top" data-el="lp-hero-top">
                <div className="lp-hero__logo" data-el="lp-hero-logo" data-component="lp-hero-logo">
                  {logoUrl || meta?.image ? (
                    <img
                      src={logoUrl || meta?.image || ""}
                      alt=""
                      data-el="lp-hero-logo-img"
                      onError={(e) => {
                        (e.target as HTMLImageElement).style.display = "none";
                      }}
                    />
                  ) : (
                    <span data-el="lp-hero-logo-ph">
                      {(meta?.symbol || "?").slice(0, 2).toUpperCase()}
                    </span>
                  )}
                </div>
                <div className="lp-hero__id" data-el="lp-hero-id">
                  <div className="lp-hero__row" data-el="lp-hero-row">
                    <h3 className="lp-detail__title" data-el="lp-detail-title">
                      {meta ? meta.symbol || meta.name : shortAddr(selected.token)}
                    </h3>
                    <span className="lp-hero__quote" data-el="lp-hero-quote">
                      {quoteSym}
                    </span>
                    <button
                      type="button"
                      className="lp-chip"
                      data-testid="lp-copy-link"
                      data-el="lp-copy-link"
                      onClick={async () => {
                        const u = launchDeepLink(selected.token);
                        try {
                          await navigator.clipboard.writeText(u);
                          setMessage("link copied");
                        } catch {
                          setMessage(u);
                        }
                      }}
                    >
                      share
                    </button>
                  </div>
                  {meta?.name && meta.name !== meta.symbol && (
                    <p className="lp-hero__name" data-el="lp-hero-name">
                      {meta.name}
                    </p>
                  )}
                </div>
              </div>
              {meta?.description ? (
                <p className="lp-hero__desc" data-el="lp-hero-desc">
                  {meta.description}
                </p>
              ) : null}
              {meta?.website ? (
                <a
                  className="lp-hero__web"
                  data-el="lp-hero-web"
                  href={meta.website.startsWith("http") ? meta.website : `https://${meta.website}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {meta.website.replace(/^https?:\/\//, "")}
                </a>
              ) : null}
              <dl className="lp-hero__addrs num" data-el="lp-hero-addrs">
                <div data-el="lp-hero-token">
                  <dt>token</dt>
                  <dd title={selected.token}>{shortAddr(selected.token)}</dd>
                </div>
                <div data-el="lp-hero-init">
                  <dt>init</dt>
                  <dd title={selected.initializer}>{shortAddr(selected.initializer)}</dd>
                </div>
                <div data-el="lp-hero-quote-ca">
                  <dt>quote</dt>
                  <dd title={selected.currency}>
                    {quoteSym} · {shortAddr(selected.currency)}
                  </dd>
                </div>
              </dl>
            </div>

            {poolOpen && (
              <div className="lp-swap" data-component="lp-swap" data-el="lp-swap">
                <div className="lp-swap__head" data-el="lp-swap-head">
                  <span data-el="lp-swap-title">swap</span>
                  <span className="lp-swap__badge" data-el="lp-swap-live">
                    live · hook 1%
                  </span>
                </div>
                <div className="lp-swap__modes" data-el="lp-swap-modes" role="group" aria-label="buy or sell">
                  <button
                    type="button"
                    className={`lp-swap__mode${swapSide === "buy" ? " lp-swap__mode--on" : ""}`}
                    data-testid="lp-swap-buy"
                    data-el="lp-swap-buy"
                    disabled={busy}
                    onClick={() => setSwapSide("buy")}
                  >
                    buy {tokenSym}
                  </button>
                  <button
                    type="button"
                    className={`lp-swap__mode${swapSide === "sell" ? " lp-swap__mode--on" : ""}`}
                    data-testid="lp-swap-sell"
                    data-el="lp-swap-sell"
                    disabled={busy}
                    onClick={() => setSwapSide("sell")}
                  >
                    sell {tokenSym}
                  </button>
                </div>
                <label className="field" data-el="lp-swap-field">
                  <span className="field__label">
                    {swapSide === "buy" ? `pay ${quoteSym}` : `sell ${tokenSym}`}
                  </span>
                  <div className="amt">
                    <input
                      className="amt__input"
                      data-testid="lp-swap-amt"
                      data-el="lp-swap-amt"
                      value={swapAmt}
                      onChange={(e) => setSwapAmt(e.target.value)}
                      disabled={busy}
                      inputMode="decimal"
                    />
                    <span className="amt__suffix">{swapInSym}</span>
                  </div>
                  <span className="ls-logo__hint" data-el="lp-swap-hint">
                    bal {swapInBal != null ? fmtQuote(swapInBal) : "—"} {swapInSym}
                    {swapEstOut != null && swapEstOut > 0n
                      ? ` · est ~${fmtQuote(swapEstOut)} ${swapOutSym}`
                      : ""}
                    {" · "}via PoolSwapTest (Uni won&apos;t list this hook)
                  </span>
                </label>
                <div className="lp-swap__actions" data-el="lp-swap-actions">
                  <button
                    type="button"
                    className="lp-chip"
                    data-el="lp-swap-max"
                    disabled={busy || swapInBal == null || swapInBal <= 0n}
                    onClick={() => {
                      if (swapInBal == null || swapInBal <= 0n) return;
                      // leave dust for gas if paying native ETH
                      const isEth =
                        selected.currency.toLowerCase() ===
                          "0x0000000000000000000000000000000000000000" &&
                        swapSide === "buy";
                      const max = isEth && swapInBal > parseEther("0.002")
                        ? swapInBal - parseEther("0.002")
                        : swapInBal;
                      setSwapAmt(formatEther(max));
                    }}
                  >
                    max
                  </button>
                  <button
                    type="button"
                    className="cta"
                    data-testid="lp-swap"
                    data-el="lp-swap-btn"
                    disabled={busy || !hasWallet() || parseEthInput(swapAmt) <= 0n}
                    onClick={() => void onSwap()}
                  >
                    {phase === "swapping"
                      ? "swapping…"
                      : swapSide === "buy"
                        ? `BUY ${tokenSym}`
                        : `SELL ${tokenSym}`}
                  </button>
                </div>
              </div>
            )}

            {auctionErr && (
              <p className="sheet__msg sheet__msg--err" data-el="lp-auction-err">
                {auctionErr}
              </p>
            )}
            {!auction && !auctionErr && (
              <p className="board__rule" data-el="lp-auction-load">
                loading…
              </p>
            )}

            {auctionClock && (
              <div
                className={`lp-clock${auctionClock.urgent ? " lp-clock--urgent" : ""}${
                  auctionClock.phase === "graduated" ? " lp-clock--ok" : ""
                }${auctionClock.phase === "ended" ? " lp-clock--dead" : ""}`}
                data-component="lp-clock"
                data-el="lp-clock"
              >
                <span className="num lp-clock__time" data-el="lp-clock-time">
                  {auctionClock.display}
                </span>
                <span className="lp-clock__sub" data-el="lp-clock-sub">
                  {auctionClock.sub}
                </span>
              </div>
            )}

            {auction && (
              <div className="lp-grad" data-el="lp-grad" data-component="lp-grad">
                <div className="lp-grad__head" data-el="lp-grad-head">
                  <span className="lp-grad__label" data-el="lp-grad-label">
                    {auction.graduated
                      ? "graduated"
                      : raisedOverTarget
                        ? "cleared · ready"
                        : "cleared → grad"}
                  </span>
                  <span className="num lp-grad__nums" data-el="lp-grad-nums">
                    {fmtQuote(auction.currencyRaised)} / {fmtQuote(requiredRaiseDisplay)} {quoteSym}
                  </span>
                </div>
                <div
                  className={`lp-grad__track${raisedOverTarget || auction.graduated ? " lp-grad__track--hot" : ""}`}
                  data-el="lp-grad-track"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(raisedFillPct)}
                  aria-label="currency raised toward graduation"
                >
                  {/* main = cleared (grads) */}
                  <div
                    className="lp-grad__fill"
                    data-el="lp-grad-fill"
                    style={{ width: `${raisedFillPct}%` }}
                  />
                  {/* ghost = bid book (demand only) */}
                  <div
                    className="lp-grad__book"
                    data-el="lp-grad-book"
                    style={{ width: `${bidFillPct}%` }}
                    title={`book ${fmtQuote(bidTotal)} ${quoteSym}`}
                  />
                </div>
                <p className="lp-grad__hint" data-el="lp-grad-hint">
                  bar = <b>cleared</b> (needs {fmtQuote(requiredRaiseDisplay)} {quoteSym} to grad). book{" "}
                  <b className="num">{fmtQuote(bidTotal)}</b> {quoteSym}
                  {bidTotal < requiredRaiseDisplay
                    ? ` · need ≥${fmtQuote(requiredRaiseDisplay - bidTotal)} more bid size just to have a shot`
                    : " · book ≥ goal — still only fills raise as supply drips"}
                </p>
              </div>
            )}

            {bidChart && (
              <div className="lp-chart" data-component="lp-chart" data-el="lp-chart">
                <div className="lp-chart__head" data-el="lp-chart-head">
                  <span data-el="lp-chart-title">chart</span>
                  <span className="num" data-el="lp-chart-meta">
                    {bidChart.cumLabel} {quoteSym} · {bids.length} bids
                  </span>
                </div>
                <svg
                  className="lp-chart__svg"
                  data-el="lp-chart-svg"
                  viewBox={`0 0 ${bidChart.W} ${bidChart.H}`}
                  role="img"
                  aria-label={`bids over time, total ${bidChart.cumLabel} ${quoteSym}`}
                >
                  <rect
                    className="lp-chart__frame"
                    x={6}
                    y={bidChart.padT}
                    width={bidChart.W - 12}
                    height={bidChart.plotH}
                    rx={4}
                  />
                  {bidChart.threshY != null && (
                    <line
                      className="lp-chart__thresh"
                      x1={6}
                      x2={bidChart.W - 6}
                      y1={bidChart.threshY}
                      y2={bidChart.threshY}
                      strokeDasharray="4 3"
                    />
                  )}
                  <path className="lp-chart__area" d={bidChart.area} />
                  <path className="lp-chart__line" d={bidChart.path} fill="none" />
                  <line
                    className="lp-chart__now"
                    x1={bidChart.nowX}
                    x2={bidChart.nowX}
                    y1={bidChart.padT}
                    y2={bidChart.baseY}
                  />
                  {bidChart.dots.map((d) => (
                    <circle key={d.key} className="lp-chart__dot" cx={d.x} cy={d.y} r={3.2} />
                  ))}
                  <text className="lp-chart__axis" x={6} y={bidChart.H - 6}>
                    start
                  </text>
                  <text
                    className="lp-chart__axis lp-chart__axis--mid"
                    x={bidChart.nowX}
                    y={bidChart.H - 6}
                    textAnchor="middle"
                  >
                    now
                  </text>
                  <text
                    className="lp-chart__axis"
                    x={bidChart.W - 6}
                    y={bidChart.H - 6}
                    textAnchor="end"
                  >
                    end
                  </text>
                  <text className="lp-chart__axis lp-chart__axis--y" x={8} y={bidChart.padT + 10}>
                    {bidChart.yMaxLabel}
                  </text>
                </svg>
              </div>
            )}

            <div className="lp-stream" data-component="lp-stream" data-el="lp-stream">
              <div className="lp-stream__head" data-el="lp-stream-head">
                <span data-el="lp-stream-title">bids</span>
                <span className="num" data-el="lp-stream-n">
                  {bids.length}
                </span>
              </div>
              {bids.length === 0 ? (
                <p className="lp-stream__empty" data-el="lp-stream-empty">
                  no bids yet — ape first
                </p>
              ) : (
                <ul className="lp-stream__list" data-el="lp-stream-list">
                  {bids.slice(0, 8).map((b) => (
                    <li
                      key={b.txHash + b.id.toString()}
                      className="lp-stream__item"
                      data-el="lp-stream-item"
                    >
                      <span className="num" data-el="lp-stream-amt">
                        {fmtQuote(b.amount)} {quoteSym}
                      </span>
                      <span className="num" data-el="lp-stream-who">
                        {shortAddr(b.owner)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {auction?.phase === "live" && (
              <div className="lp-trade" data-component="lp-ape" data-el="lp-ape">
                <label className="field" data-el="lp-bid-field">
                  <span className="field__label">ape {quoteSym}</span>
                  <div className="amt">
                    <input
                      className="amt__input"
                      data-testid="lp-bid-amt"
                      data-el="lp-bid-amt"
                      value={bidAmount}
                      onChange={(e) => setBidAmount(e.target.value)}
                      disabled={busy}
                      inputMode="decimal"
                    />
                    <span className="amt__suffix">{quoteSym}</span>
                  </div>
                  <span className="ls-logo__hint" data-el="lp-bid-hint">
                    bal {quoteBal != null ? fmtQuote(quoteBal) : "—"} {quoteSym}
                    {" · "}max price high (fill priority) · only filled spend raises
                  </span>
                </label>
                <button
                  type="button"
                  className="cta"
                  data-testid="lp-ape"
                  data-el="lp-ape-btn"
                  disabled={busy || !hasWallet()}
                  onClick={onApe}
                >
                  {phase === "bidding" ? "bidding…" : `APE ${quoteSym}`}
                </button>
              </div>
            )}

            {auction?.phase === "ended-failed" && (
              <p className="board__rule" data-el="lp-fail-note">
                failed raise — exit bid to refund. don&apos;t migrate.
              </p>
            )}

            <details className="lp-tech" data-el="lp-tech" data-component="lp-tech">
              <summary data-el="lp-tech-sum">details</summary>
              <p className="num lp-tech__body" data-el="lp-tech-body">
                token {shortAddr(selected.token)}
                <br />
                init {shortAddr(selected.initializer)}
                <br />
                {auction
                  ? `blocks ${auction.startBlock.toString()} → ${auction.endBlock.toString()} · now ${auction.now.toString()}`
                  : null}
                {auction ? (
                  <>
                    <br />
                    cleared {fmtQuote(auction.currencyRaised)} {quoteSym} · supply left{" "}
                    {fmtQuote(auction.remainingSupply)}
                  </>
                ) : null}
              </p>
              <button
                type="button"
                className="lp-chip"
                data-el="lp-tech-copy"
                onClick={async () => {
                  const u = launchDeepLink(selected.token);
                  try {
                    await navigator.clipboard.writeText(u);
                    setMessage("link copied");
                  } catch {
                    setMessage(u);
                  }
                }}
              >
                copy link
              </button>
            </details>

            {(auction?.phase === "ended-failed" || auction?.phase === "ended-graduated") &&
              lastBidId != null && (
                <button
                  type="button"
                  className="cta cta--ghost"
                  data-testid="lp-exit-bid"
                  data-el="lp-exit-bid"
                  disabled={busy}
                  onClick={onExitBid}
                >
                  dump/exit bid #{lastBidId.toString()}
                </button>
              )}

            {auction?.phase === "ended-graduated" && (
              <button
                type="button"
                className="cta cta--ghost"
                data-testid="lp-graduate"
                disabled={busy || !canMigrate}
                onClick={() => onPrepareAndMigrate(selected)}
              >
                {canMigrate
                  ? "migrate → Jackpot pool"
                  : `migrate after block ${selected.migrationBlock.toString()}`}
              </button>
            )}
          </div>
        )}

        {message && (
          <p className={`sheet__msg${phase === "error" ? " sheet__msg--err" : ""}`} data-el="lp-msg" role="status">
            {message}
          </p>
        )}
      </div>
    </div>
  );
}
