import { useEffect, useMemo, useRef, useState } from "react";
import { formatEther, parseAbi, parseEther, zeroAddress, type Address } from "viem";
import type { CurrencyBoard, GameKind, PoolRef } from "../lib/types";
import { client, SPRAY_BATCH } from "../lib/chain";
import {
  batchSprayDonate,
  batchSprayDump,
  batchSprayFlashEqual,
  bestFlashRoute,
  connect,
  formatEthInput,
  formatTxError,
  hasWallet,
  isFlashFillable,
  maxFlashNotionalForRoute,
  parseEthInput,
  resolveFlashRoute,
  stakeForFlashNotionalWei,
  type FlashRoute,
} from "../lib/wallet";
import { shortAddr } from "../lib/format";

type Phase = "idle" | "connecting" | "running" | "done" | "error";
type SprayMode = "flash" | "donate" | "dump";
type TargetKey = string;
/** sure = open/zero record (any size wins). longshot = live record (may waste fees). */
type WinClass = "sure" | "longshot";

const balAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";

function bestNativeEthPool(board: CurrencyBoard) {
  const ranked = [...board.pools]
    .filter((p) => p.currency0.toLowerCase() === zeroAddress && !/sink/i.test(p.label))
    .sort((a, b) => b.depth - a.depth);
  return (
    ranked[0] ??
    board.pools.find((p) => p.currency0.toLowerCase() === zeroAddress) ??
    null
  );
}

function allPoolsOf(boards: CurrencyBoard[]): PoolRef[] {
  return boards.flatMap((b) => b.pools);
}

function keyOf(addr: string, kind: GameKind): TargetKey {
  return `${addr.toLowerCase()}:${kind}`;
}

function isNativeMint(addr: string) {
  const a = addr.toLowerCase();
  return a === zeroAddress || a === WETH;
}

function gameOf(board: CurrencyBoard, kind: GameKind) {
  return kind === "donation" ? board.donation : board.swap;
}

/** Open round or zero high score → any positive play takes the crown (not a fee waste). */
function classifyWin(board: CurrencyBoard, kind: GameKind): WinClass {
  const g = gameOf(board, kind);
  const open = g.deadline === 0 || g.deadline <= Date.now();
  if (open || g.highScore === 0 || !g.leader) return "sure";
  return "longshot";
}

export function SpraySheet({
  boards,
  onClose,
  onDone,
}: {
  boards: CurrencyBoard[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [mode, setMode] = useState<SprayMode>("flash");
  /** Max total on-chain cost (fees+impact) for the spray — NOT flash principal. */
  const [budget, setBudget] = useState("0.001");
  /**
   * Flash size = stake × boost. At ~×28, round-trip fees≈full stake (budget).
   * Default full utilization so the budget field means what you actually pay.
   */
  const [boost, setBoost] = useState(28);
  const [selected, setSelected] = useState<Set<TargetKey>>(new Set());
  const [account, setAccount] = useState<Address | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [log, setLog] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  /** Live status while batching (replaces frozen "batching 41…") */
  const [progress, setProgress] = useState<string>("");
  /** Shallowest selected target max flash depth (ETH). */
  const [minDepthEth, setMinDepthEth] = useState<number | null>(null);
  const [depthLoading, setDepthLoading] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && phase !== "running" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, phase]);

  const universe = useMemo(() => allPoolsOf(boards), [boards]);

  /** Async multi-hop routes (jackpot ETH + vanilla ETH/quote bridges). */
  const [routeByMint, setRouteByMint] = useState<Map<string, FlashRoute | null>>(new Map());
  /** mint → flash sim fills (not just route exists). Dead quote-only LP books are false. */
  const [fillableByMint, setFillableByMint] = useState<Map<string, boolean>>(new Map());
  const [routesLoading, setRoutesLoading] = useState(false);

  useEffect(() => {
    if (mode !== "flash") return;
    let cancelled = false;
    setRoutesLoading(true);
    setFillableByMint(new Map());
    (async () => {
      const map = new Map<string, FlashRoute | null>();
      const fill = new Map<string, boolean>();
      // Resolve in parallel chunks so spray lists everyone with a path
      const list = boards.filter((b) => !isNativeMint(b.address) && !/^sink$/i.test(b.symbol));
      const CONC = 12;
      for (let i = 0; i < list.length; i += CONC) {
        const slice = list.slice(i, i + CONC);
        const results = await Promise.all(
          slice.map(async (b) => {
            const addr = b.address.toLowerCase();
            try {
              const route = await resolveFlashRoute(b, universe);
              if (!route) return [addr, null, false] as const;
              // real fill probe — multi-hop virgin books almost all fail until mint seed/kick
              const ok = await isFlashFillable(undefined, route, b.address as Address);
              return [addr, route, ok] as const;
            } catch {
              return [addr, null, false] as const;
            }
          }),
        );
        for (const [addr, r, ok] of results) {
          map.set(addr, r);
          fill.set(addr, ok);
        }
        if (cancelled) return;
        // progressive update so pills appear while probing
        setRouteByMint(new Map(map));
        setFillableByMint(new Map(fill));
      }
      if (!cancelled) {
        setRouteByMint(map);
        setFillableByMint(fill);
        setRoutesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [boards, mode, universe]);

  /**
   * Flash: every mint with a resolved multi-hop or ETH route.
   * flashable = route exists AND flash sim fills (not dead quote-only LP).
   * Donate: ETH/mint only. Dump: any pool.
   */
  const targets = useMemo(() => {
    const out: {
      board: CurrencyBoard;
      kind: GameKind;
      key: TargetKey;
      flashable: boolean;
      win: WinClass;
      route: FlashRoute | null;
    }[] = [];
    for (const b of boards) {
      if (isNativeMint(b.address)) continue;
      if (/^sink$/i.test(b.symbol)) continue;
      const ethPool = bestNativeEthPool(b);
      const addr = b.address.toLowerCase();
      const route =
        mode === "flash"
          ? (routeByMint.get(addr) ?? bestFlashRoute(b, universe))
          : ethPool
            ? ({ pool: ethPool, quoteIsC0: true, bridge: null, label: ethPool.label } as FlashRoute)
            : null;
      // require fill probe when we have one; while loading, treat routed as tentatively flashable
      const fillKnown = fillableByMint.has(addr);
      const fills = fillableByMint.get(addr) === true;
      const flashable = !!route && (fillKnown ? fills : !routesLoading);
      // FLASH: list ALL mints (dim if no route / no depth). Don't hide options.
      if (mode === "donate" && !ethPool) continue;
      if (mode === "dump" && b.pools.length === 0) continue;
      const kind: GameKind = mode === "donate" ? "donation" : "swap";
      const win = mode === "dump" ? ("sure" as WinClass) : classifyWin(b, kind);
      out.push({
        board: b,
        kind,
        key: keyOf(b.address, kind),
        flashable: mode === "flash" ? flashable : !!ethPool || mode === "dump",
        win,
        route,
      });
    }
    out.sort((a, b) => {
      if (a.flashable !== b.flashable) return a.flashable ? -1 : 1;
      if (a.win !== b.win) return a.win === "sure" ? -1 : 1;
      return a.board.symbol.localeCompare(b.board.symbol);
    });
    return out;
  }, [boards, mode, universe, routeByMint, fillableByMint, routesLoading]);

  const sureTargets = useMemo(() => targets.filter((t) => t.win === "sure"), [targets]);
  const longshotTargets = useMemo(() => targets.filter((t) => t.win === "longshot"), [targets]);
  const fillableTargets = useMemo(() => targets.filter((t) => t.flashable), [targets]);
  const fillableSure = useMemo(
    () => targets.filter((t) => t.flashable && t.win === "sure"),
    [targets],
  );
  const deadRouted = useMemo(
    () =>
      mode === "flash"
        ? targets.filter((t) => t.route && !t.flashable).length
        : 0,
    [targets, mode],
  );

  const skippedNoEth = useMemo(() => {
    if (mode === "dump") return [] as string[];
    return boards
      .filter((b) => {
        if (isNativeMint(b.address) || /^sink$/i.test(b.symbol)) return false;
        if (mode === "flash") {
          if (routesLoading && !routeByMint.has(b.address.toLowerCase())) return false; // still probing
          return !routeByMint.get(b.address.toLowerCase()) && !bestFlashRoute(b, universe);
        }
        return !bestNativeEthPool(b);
      })
      .map((b) => b.symbol);
  }, [boards, mode, universe, routeByMint, routesLoading]);

  /**
   * Selection policy — must NOT reset on every targets/fillable probe tick.
   * - auto: first useful default (winners if any, else all fillable), then lock
   * - winners | all: re-sync when fillable set grows (user intent sticky)
   * - custom: user toggled/cleared — never auto-overwrite
   */
  const selectPolicy = useRef<"auto" | "winners" | "all" | "custom">("auto");

  useEffect(() => {
    selectPolicy.current = "auto";
  }, [mode]);

  useEffect(() => {
    if (mode === "dump") {
      setSelected(new Set(targets.map((t) => t.key)));
      return;
    }
    const policy = selectPolicy.current;
    if (policy === "custom") return;

    const flashable = targets.filter((t) => t.flashable);
    if (flashable.length === 0) return;

    if (policy === "auto") {
      const winners = flashable.filter((t) => t.win === "sure");
      const pick = winners.length > 0 ? winners : flashable;
      setSelected(new Set(pick.map((t) => t.key)));
      // lock so progressive fill probes don't wipe ALL FILLABLE / clicks later
      selectPolicy.current = winners.length > 0 ? "winners" : "all";
      return;
    }
    if (policy === "winners") {
      setSelected(new Set(flashable.filter((t) => t.win === "sure").map((t) => t.key)));
      return;
    }
    if (policy === "all") {
      setSelected(new Set(flashable.map((t) => t.key)));
    }
  }, [mode, targets]);

  const picked = targets.filter((t) => selected.has(t.key));
  const n = picked.length;
  const surePicked = picked.filter((t) => t.win === "sure").length;
  const longshotPicked = n - surePicked;
  const budgetEth = parseFloat(budget) || 0;
  const busy = phase === "connecting" || phase === "running";
  /**
   * Budget is total fees to spend. Sizer drops dead books and dumps budget onto
   * fillable legs (deepest first) so expected spend ≈ budget at ×28.
   */
  const FEE_COVER_BOOST = 28;
  const estFeeTotal = budgetEth * (Math.min(boost, FEE_COVER_BOOST) / FEE_COVER_BOOST);
  const flashNotionalTotal =
    estFeeTotal > 0 ? estFeeTotal / 0.035 : 0;

  // Probe min flash depth across selected routes (direct ETH + multi-hop via bridge)
  useEffect(() => {
    if (mode !== "flash" || picked.length === 0) {
      setMinDepthEth(null);
      return;
    }
    let cancelled = false;
    setDepthLoading(true);
    (async () => {
      try {
        const depths: number[] = [];
        // probe up to 10 selected — includes multi-hop quote/mint venues
        for (const t of picked.slice(0, 10)) {
          let route = t.route;
          if (!route) {
            const p = bestNativeEthPool(t.board);
            if (p) {
              route = { pool: p, quoteIsC0: true, bridge: null, label: p.label };
            } else {
              continue;
            }
          }
          const wei = await maxFlashNotionalForRoute(
            undefined,
            route,
            t.board.address as Address,
            undefined,
            parseEther("0.25"),
          );
          if (wei > 0n) depths.push(Number(formatEther(wei)));
        }
        if (!cancelled) {
          const min = depths.length ? Math.min(...depths.filter((d) => d > 0)) : 0;
          setMinDepthEth(Number.isFinite(min) && min > 0 ? min : 0);
        }
      } catch {
        if (!cancelled) setMinDepthEth(0);
      } finally {
        if (!cancelled) setDepthLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, selected, targets]);

  // Fee-utilization cap only — do NOT clamp to 1 when depth probe is 0 (that starved spend).
  // Depth is enforced at size time; dead books are dropped and budget re-allocated.
  const maxBoostSpray = FEE_COVER_BOOST;

  /** MAX budget: fee stake covering full-depth flash on shallowest target × N. */
  function applySprayMax(frac = 1) {
    if (!(minDepthEth && minDepthEth > 0) || n === 0) return;
    const fracBps = BigInt(Math.max(1, Math.min(1000, Math.floor(frac * 1000))));
    // reconstruct notional from displayed eth without more float error than necessary
    const notionalFull = parseEthInput(minDepthEth.toFixed(8));
    const notional = (notionalFull * fracBps) / 1000n;
    if (notional === 0n) return;
    // budget field = fees (stake), not principal
    const stakeEach = stakeForFlashNotionalWei(notional);
    const total = stakeEach * BigInt(n);
    setBudget(formatEthInput(total, 6));
    setBoost(FEE_COVER_BOOST);
  }

  function toggle(k: TargetKey) {
    selectPolicy.current = "custom";
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }

  function selectWinners() {
    selectPolicy.current = "winners";
    setSelected(new Set(fillableSure.map((t) => t.key)));
  }

  function selectAll() {
    // sticky: progressive fill probes will keep adding as they resolve
    selectPolicy.current = "all";
    setSelected(new Set(fillableTargets.map((t) => t.key)));
  }

  function pushLog(line: string) {
    setLog((L) => [...L.slice(-48), line]);
  }

  async function tokenBal(acct: Address, token: Address): Promise<bigint> {
    return client.readContract({
      address: token,
      abi: balAbi,
      functionName: "balanceOf",
      args: [acct],
    });
  }

  async function run() {
    if (n === 0 || budgetEth <= 0) {
      setMessage("pick targets and set a budget");
      setPhase("error");
      return;
    }
    try {
      setMessage(null);
      setLog([]);
      let acct = account;
      if (!acct) {
        setPhase("connecting");
        acct = await connect();
        setAccount(acct);
      }
      setPhase("running");
      setProgress("preparing routes…");

      const ready: { board: CurrencyBoard; route: FlashRoute }[] = [];
      for (let ti = 0; ti < picked.length; ti++) {
        const t = picked[ti];
        setProgress(`routes ${ti + 1}/${picked.length}…`);
        let route = t.route;
        if (!route && mode === "flash") {
          route = await resolveFlashRoute(t.board, universe);
        }
        if (!route) {
          const p = bestNativeEthPool(t.board);
          route = p
            ? ({ pool: p, quoteIsC0: true, bridge: null, label: p.label } as FlashRoute)
            : null;
        }
        if (!route) {
          pushLog("skip " + t.board.symbol + ": no multi-hop ETH path");
          continue;
        }
        ready.push({ board: t.board, route });
        pushLog(
          `route ${t.board.symbol}: ${route.label}` +
            (route.bridge ? " · multi-hop ETH→quote→flash→ETH" : " · ETH flash in/out"),
        );
      }
      if (ready.length === 0) {
        setPhase("error");
        setProgress("");
        setMessage("no valid flash routes — open ETH/{mint} or ETH/quote + quote/{mint}");
        return;
      }

      // parse budget from the input string — never re-float (avoids 0.000999…996 dust)
      const totalWei = parseEthInput(budget) || parseEther(budgetEth.toFixed(8));
      if (totalWei === 0n) {
        setPhase("error");
        setProgress("");
        setMessage("budget too small");
        return;
      }
      pushLog(
        "batch " + SPRAY_BATCH.slice(0, 12) + " ... " + ready.length + " selected · fast gas-pack",
      );

      let tx: `0x${string}`;
      if (mode === "flash") {
        // ETH → (quote) → flash in/out → ETH. On fail: drop boost ÷1.4 and recurse.
        let boostN = Math.max(1, Math.min(boost, maxBoostSpray, FEE_COVER_BOOST));
        const routes = ready.map((r) => r.route);
        const mints = ready.map((r) => r.board.address as Address);
        const onProg = (p: {
          step: string;
          current?: number;
          total?: number;
          detail?: string;
        }) => {
          const label =
            p.detail ||
            (p.current != null && p.total != null
              ? `${p.step} ${p.current}/${p.total}`
              : p.step);
          setProgress(label);
          if (
            p.step === "gas-pack" ||
            p.step === "sign" ||
            p.step === "mine" ||
            (p.current != null && p.total != null && (p.current === p.total || p.current % 8 === 0))
          ) {
            pushLog(label);
          }
        };

        let lastErr: unknown = null;
        tx = "0x" as `0x${string}`;
        for (let attempt = 0; attempt < 10; attempt++) {
          try {
            pushLog(
              `flash · packing ${routes.length} · x${boostN} · ${formatEthInput(totalWei, 6)} ETH` +
                (attempt > 0 ? ` · retry #${attempt}` : ""),
            );
            setProgress(
              attempt > 0
                ? `retry x${boostN} (÷1.4 from fail)…`
                : `sizing 0/${routes.length}…`,
            );
            tx = await batchSprayFlashEqual(
              acct,
              routes,
              totalWei,
              boostN,
              acct,
              mints,
              onProg,
            );
            lastErr = null;
            break;
          } catch (e) {
            lastErr = e;
            const msg = e instanceof Error ? e.message : String(e);
            const next = Math.max(1, Math.floor(boostN / 1.4));
            pushLog(`fail x${boostN}: ${msg.slice(0, 100)}`);
            // don't spin on user-reject / no routes
            if (
              /user rejected|denied|cancelled|no routes fillable|budget too small|no flash routes/i.test(
                msg,
              )
            ) {
              throw e;
            }
            if (next >= boostN) {
              // already at 1×
              throw e;
            }
            pushLog(`→ try x${next} (boost / 1.4)`);
            setProgress(`fail · dropping boost x${boostN} → x${next}…`);
            boostN = next;
            // surface slider so user sees what we're trying
            setBoost(boostN);
          }
        }
        if (lastErr) throw lastErr;

        const fit = (window as unknown as { __lastSprayFit?: { fit: number; probed: number; gas: string } })
          .__lastSprayFit;
        if (fit) {
          pushLog(
            `gas-fit ${fit.fit}/${fit.probed} legs · gasLimit ${fit.gas}` +
              (fit.fit < fit.probed ? " · rest need another spray" : ""),
          );
        }
        pushLog("ok FLASH x" + boostN + " " + tx.slice(0, 14));
      } else if (mode === "donate") {
        setProgress("donate batch…");
        const stake = totalWei / BigInt(ready.length);
        const stakes = ready.map(() => stake);
        tx = await batchSprayDonate(
          acct,
          ready.map((r) => r.route.pool),
          stakes,
          9000,
          acct,
        );
        pushLog("ok DONATE " + ready.map((r) => r.board.symbol).join(",") + " " + tx.slice(0, 14));
      } else {
        const poolsDump: PoolRef[] = [];
        const amounts: bigint[] = [];
        for (const { board, route } of ready) {
          const bal = await tokenBal(acct, board.address as Address);
          const slice = bal / BigInt(Math.max(ready.length, 1));
          if (slice === 0n) {
            pushLog("skip " + board.symbol + ": no bag");
            continue;
          }
          poolsDump.push(route.pool);
          amounts.push(slice);
        }
        if (poolsDump.length === 0) {
          setPhase("error");
          setMessage("no bags to dump");
          return;
        }
        pushLog("token approve (once each) then 1 dump tx");
        tx = await batchSprayDump(acct, poolsDump, amounts, acct);
        pushLog("ok DUMP " + tx.slice(0, 14));
      }

      setPhase("done");
      setProgress("");
      setMessage("spray done -- 1 batch tx " + tx.slice(0, 18));
      onDone();
    } catch (e) {
      setPhase("error");
      setProgress("");
      // full error — never swallow as blank "reverted with the following reason:"
      const msg = e instanceof Error ? e.message : formatTxError(e, mode);
      console.error("[spray]", e);
      setMessage(msg);
      // log in chunks so the spray log shows the whole thing
      const chunk = 120;
      for (let i = 0; i < msg.length; i += chunk) {
        pushLog((i === 0 ? "fail " : "… ") + msg.slice(i, i + chunk));
      }
    }
  }

  return (
    <div className="sheetveil" data-component="spray-veil" onClick={() => !busy && onClose()} role="presentation">
      <div
        className="sheet sheet--spray"
        data-component="spray-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="multi game spray"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet__grab" data-el="spray-grab" aria-hidden="true" />
        <header className="sheet__head" data-el="spray-head">
          <h2 className="sheet__title" data-el="spray-title">
            SPRAY
          </h2>
          <button className="sheet__close" data-el="spray-close" onClick={onClose} aria-label="close" disabled={busy}>
            X
          </button>
        </header>

        <p className="board__rule" data-el="spray-explainer">
          <b data-el="spray-liquid">liquid ETH in/out</b> — one confirm.{" "}
          <b data-el="spray-b">FLASH</b> = ETH → (swap into quote if needed) → flash in/out on the
          mint book → swap back to ETH (you only lose fees).{" "}
          <b data-el="spray-b2">DONATE</b> = ETH → buy → gift to LPs.{" "}
          <span className="num" data-el="spray-addr">{SPRAY_BATCH.slice(0, 10)}…</span>
        </p>

        <div className="seg seg--3" data-component="spray-mode" role="tablist" aria-label="spray mode">
          <button
            type="button"
            className={`seg__btn${mode === "flash" ? " seg__btn--on" : ""}`}
            data-el="mode-flash"
            data-testid="spray-mode-flash"
            onClick={() => setMode("flash")}
            disabled={busy}
          >
            FLASH
          </button>
          <button
            type="button"
            className={`seg__btn${mode === "donate" ? " seg__btn--on" : ""}`}
            data-el="mode-don"
            data-testid="spray-mode-donate"
            onClick={() => setMode("donate")}
            disabled={busy}
          >
            DONATE
          </button>
          <button
            type="button"
            className={`seg__btn${mode === "dump" ? " seg__btn--on" : ""}`}
            data-el="mode-dump"
            data-testid="spray-mode-dump"
            onClick={() => setMode("dump")}
            disabled={busy}
          >
            DUMP
          </button>
        </div>

        <p className="sheet__fine" data-el="spray-mode-hint">
          {mode === "flash" &&
            "SWAP GAME · ETH → quote → flash mint in/out → ETH. Score the mint; pay only fees. Multi-hop if the venue isn’t ETH-paired."}
          {mode === "donate" &&
            "DONATE GAME · liquid ETH in. Buy each mint, gift ~90% to LPs — you lose that gift. Dust/leftover refunds. Lead → maybe get fees for a bit."}
          {mode === "dump" && "Not liquid-ETH play — sells bag slices (approve each token once)."}
        </p>

        {mode !== "dump" && (
          <label className="field" data-component="spray-budget">
            <span className="field__label" data-el="budget-label">
              {mode === "flash"
                ? "spend this much in fees+impact (budget dumps onto fillable books)"
                : "ETH you’ll spend (most becomes the donation you lose)"}
              {n > 0 && mode === "flash" && (
                <>
                  {" "}
                  · {n} selected · dead books dropped · budget re-allocated
                </>
              )}
              {n > 0 && mode === "donate" && (
                <>
                  {" "}
                  · {n} targets
                </>
              )}
            </span>
            <div className="amt" data-el="budget-wrap">
              <input
                className="amt__input num"
                data-el="budget-input"
                data-testid="spray-budget"
                inputMode="decimal"
                value={budget}
                disabled={busy}
                onChange={(e) => setBudget(e.target.value.replace(/[^0-9.]/g, ""))}
                aria-label="eth fees to spend after flash"
              />
              <span className="amt__sym" data-el="budget-sym">
                ETH
              </span>
            </div>
            {mode === "flash" && n > 0 && budgetEth > 0 && (
              <p className="sheet__fine" data-el="budget-expect">
                aim spend ~{estFeeTotal.toFixed(6)} ETH fees (×{Math.min(boost, maxBoostSpray)}
                {boost >= FEE_COVER_BOOST - 1 ? " full" : ""}) · flash notional ~{" "}
                {flashNotionalTotal.toFixed(4)} ETH total · gas separate · thin books skipped
              </p>
            )}
            {mode === "flash" && (
              <div className="maxrow" data-component="spray-max-row" data-el="spray-max-row">
                <button
                  type="button"
                  className="maxchip maxchip--hot"
                  data-el="spray-max"
                  data-testid="spray-max"
                  disabled={busy || depthLoading || !(minDepthEth && minDepthEth > 0) || n === 0}
                  onClick={() => applySprayMax(1)}
                  title="max fillable flash on shallowest selected target × N stakes"
                >
                  {depthLoading ? "…" : "MAX"}
                </button>
                <button
                  type="button"
                  className="maxchip"
                  data-el="spray-max-half"
                  disabled={busy || depthLoading || !(minDepthEth && minDepthEth > 0) || n === 0}
                  onClick={() => applySprayMax(0.5)}
                >
                  50%
                </button>
                <button
                  type="button"
                  className="maxchip"
                  data-el="spray-max-q"
                  disabled={busy || depthLoading || !(minDepthEth && minDepthEth > 0) || n === 0}
                  onClick={() => applySprayMax(0.25)}
                >
                  25%
                </button>
                <span className="maxrow__hint num" data-el="spray-max-hint">
                  {depthLoading
                    ? "probing depth…"
                    : minDepthEth != null && minDepthEth > 0
                      ? `shallowest max ~${minDepthEth.toFixed(4)} ETH / target`
                      : minDepthEth === 0
                        ? "no fillable depth"
                        : ""}
                </span>
              </div>
            )}
          </label>
        )}

        {mode === "flash" && (
          <label className="field" data-component="spray-boost">
            <span className="field__label" data-el="boost-label">
              spend aggression · ×{Math.min(boost, maxBoostSpray)}/28
              {boost >= FEE_COVER_BOOST - 1
                ? " · spend full budget on fillable books"
                : " · lower = spend less"}
              {minDepthEth != null && minDepthEth > 0 && (
                <> · shallowest depth ~{minDepthEth.toFixed(4)} ETH</>
              )}
            </span>
            <div className="flash__boostrow" data-el="spray-boost-row">
              <input
                type="range"
                min={1}
                max={Math.max(2, maxBoostSpray)}
                step={1}
                value={Math.min(boost, maxBoostSpray)}
                disabled={busy}
                onChange={(e) => setBoost(Number(e.target.value))}
                data-el="boost-range"
                data-testid="spray-boost"
                className="spray-range"
                aria-label="fee budget spend aggression"
              />
              <button
                type="button"
                className="maxchip maxchip--hot"
                data-el="spray-max-boost"
                disabled={busy || budgetEth <= 0}
                onClick={() => setBoost(maxBoostSpray)}
                title="spend the full fee budget on fillable books"
              >
                MAX ×
              </button>
            </div>
          </label>
        )}

        {/* Hard cost callout — answers “I’m not losing anything?” */}
        {mode !== "dump" && budgetEth > 0 && n > 0 && (
          <dl className="quote" data-component="spray-cost" data-el="spray-cost">
            <div className="quote__row" data-el="spray-cost-lose">
              <dt data-el="spray-cost-k">you lose</dt>
              <dd className="num" data-el="spray-cost-v">
                {mode === "flash"
                  ? `~${estFeeTotal.toFixed(6)} ETH fees (you asked ${budgetEth}; gas separate) · principal returns`
                  : `most of ${budgetEth} ETH (gifted to LPs after buy)`}
              </dd>
            </div>
            <div className="quote__row" data-el="spray-cost-flow">
              <dt data-el="spray-cost-k2">flow</dt>
              <dd data-el="spray-cost-v2">
                {mode === "flash"
                  ? `spend ~${budgetEth} ETH fees → flash ~${flashNotionalTotal.toFixed(4)} ETH score on fillable only · dead books skipped`
                  : `liquid ETH in → buy ${n} mints → donate ~90% → dust out`}
              </dd>
            </div>
            <div className="quote__row" data-el="spray-cost-win">
              <dt data-el="spray-cost-k3">targets</dt>
              <dd data-el="spray-cost-v3">
                {surePicked} assured win{surePicked === 1 ? "" : "s"}
                {longshotPicked > 0 && (
                  <span data-el="spray-longshot-warn"> · {longshotPicked} longshot (may waste fees)</span>
                )}
              </dd>
            </div>
            {longshotPicked > 0 && (
              <div className="quote__row" data-el="spray-cost-tip">
                <dt data-el="spray-cost-k4">tip</dt>
                <dd data-el="spray-cost-v4">
                  good spray = open / empty crowns only. longshots already have a leader — fees can miss.
                </dd>
              </div>
            )}
            {mode === "flash" && deadRouted > 0 && (
              <div className="quote__row" data-el="spray-cost-dead">
                <dt data-el="spray-cost-k5">dead books</dt>
                <dd data-el="spray-cost-v5">
                  {deadRouted} multi-hop with no flash depth (quote LP wrong side of price) — need mint
                  kickstart/seed
                  {routesLoading ? " · probing…" : ""}
                </dd>
              </div>
            )}
          </dl>
        )}

        <div className="spray-tools" data-component="spray-tools">
          <button
            type="button"
            className="spray-chip"
            data-el="sel-winners"
            data-testid="spray-select-winners"
            onClick={selectWinners}
            disabled={busy || fillableSure.length === 0}
            title="only open/empty crowns that actually flash-fill"
          >
            winners only ({fillableSure.length})
          </button>
          <button
            type="button"
            className="spray-chip spray-chip--ghost"
            data-el="sel-all"
            onClick={selectAll}
            disabled={busy || fillableTargets.length === 0}
            title="all books where flash sim fills"
          >
            all fillable ({fillableTargets.length})
          </button>
          <button
            type="button"
            className="spray-chip spray-chip--ghost"
            data-el="sel-clear"
            onClick={() => {
              selectPolicy.current = "custom";
              setSelected(new Set());
            }}
            disabled={busy}
          >
            clear
          </button>
        </div>

        <div className="spray-grid" data-component="spray-grid" role="group" aria-label="select mints">
          {targets.map((t) => {
            const on = selected.has(t.key);
            const g = gameOf(t.board, t.kind);
            const open = g.deadline === 0 || g.deadline <= Date.now();
            return (
              <button
                type="button"
                key={t.key}
                className={`spray-pill${on ? " spray-pill--on" : ""}${mode === "donate" ? " spray-pill--don" : ""}${t.win === "longshot" ? " spray-pill--longshot" : ""}${!t.flashable ? " spray-pill--noroute" : ""}`}
                data-component="spray-pill"
                data-testid={`spray-${t.board.symbol}`}
                data-win={t.win}
                data-route={t.flashable ? "1" : "0"}
                data-selected={on ? "1" : "0"}
                onClick={() => {
                  if (!t.flashable && mode === "flash") return;
                  toggle(t.key);
                }}
                disabled={busy || (mode === "flash" && !t.flashable)}
                aria-pressed={on}
                title={
                  !t.flashable
                    ? t.route
                      ? "dead book: route exists but flash PartialFill — mint-side seed or mint→quote kickstart needed"
                      : "no multi-hop ETH path (need ETH/mint or ETH/quote bridge)"
                    : t.route?.label
                      ? t.route.label
                      : t.win === "sure"
                        ? "assured: open or no record — any size takes the crown"
                        : `longshot: record ${g.highScore} · leader ${shortAddr(g.leader || "")}`
                }
              >
                <span className="spray-pill__sym" data-el="pill-sym">
                  {t.board.symbol}
                </span>
                <span className="spray-pill__kind" data-el="pill-kind">
                  {!t.flashable ? "—" : t.win === "sure" ? "WIN" : "LONG"}
                </span>
                <span className="spray-pill__meta num" data-el="pill-meta">
                  {!t.flashable
                    ? t.route
                      ? "dead"
                      : "no path"
                    : open
                      ? "open"
                      : g.highScore === 0
                        ? "empty"
                        : shortAddr(g.leader || "")}
                </span>
              </button>
            );
          })}
          {targets.length === 0 && (
            <p className="sheet__fine" data-el="spray-empty">
              no mint boards with ETH-native Jackpot pools yet
            </p>
          )}
        </div>
        {mode !== "dump" && sureTargets.length === 0 && longshotTargets.length > 0 && (
          <p className="sheet__fine" data-el="spray-no-sure">
            no open crowns right now — only longshots left. pick carefully or wait for settles.
          </p>
        )}

        {skippedNoEth.length > 0 && (
          <p className="sheet__fine" data-el="spray-skipped">
            {routesLoading
              ? `resolving multi-hop routes… ${routeByMint.size}/${boards.length}`
              : skippedNoEth.length > 0
                ? `no ETH path even via multi-hop (${skippedNoEth.length}): ${skippedNoEth.slice(0, 24).join(", ")}${skippedNoEth.length > 24 ? "…" : ""}`
                : null}
          </p>
        )}

        {log.length > 0 && (
          <div className="spray-log num" data-component="spray-log" aria-live="polite">
            {log.map((line, i) => (
              <div key={`${i}-${line.slice(0, 16)}`} data-el={`log-${i}`}>
                {line}
              </div>
            ))}
          </div>
        )}

        {message && (
          <p className={phase === "error" ? "sheet__warn" : "cp-done"} data-el="spray-msg" role="status">
            {message}
          </p>
        )}

        {!hasWallet() ? (
          <p className="sheet__warn" data-el="spray-nowallet">
            no wallet detected
          </p>
        ) : (
          <button
            className="cta"
            data-el="spray-go"
            data-testid="spray-go"
            disabled={busy || n === 0 || budgetEth <= 0}
            onClick={run}
          >
            {phase === "connecting"
              ? "connecting..."
              : phase === "running"
                ? progress || `working ${n}…`
                : phase === "done"
                  ? mode === "flash"
                    ? `spray again · flash ${n} x${boost}`
                    : mode === "donate"
                      ? `spray again · donate ${n}`
                      : `spray again · dump ${n}`
                  : account
                    ? mode === "flash"
                      ? `flash ${surePicked} win${longshotPicked ? `+${longshotPicked} long` : ""} · ≤${budgetEth} eth`
                      : mode === "donate"
                        ? `donate ${surePicked} win${longshotPicked ? `+${longshotPicked} long` : ""} · ~${budgetEth} eth`
                        : `dump ${n} (1 approve each)`
                    : "connect & spray"}
          </button>
        )}
        {phase === "running" && progress && (
          <p className="sheet__fine num" data-el="spray-progress" role="status" aria-live="polite">
            {progress}
          </p>
        )}
        <p className="sheet__fine" data-el="spray-fine">
          good spray = take open crowns · liquid ETH · failed legs skip · leftover refunds ·{" "}
          {SPRAY_BATCH.slice(0, 10)}…
        </p>
      </div>
    </div>
  );
}
