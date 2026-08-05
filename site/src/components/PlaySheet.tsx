import { useEffect, useMemo, useRef, useState } from "react";
import { parseUnits, zeroAddress, type Address } from "viem";
import type { CurrencyBoard, GameKind, PoolRef } from "../lib/types";
import { fmtAmount } from "../lib/format";
import { HOOK, HOOK_FEE_PPM } from "../lib/chain";
import {
  connect,
  findEthBridge,
  hasWallet,
  formatEthInput,
  formatTxError,
  maxFillableFlash,
  maxFlashNotionalForRoute,
  parseEthInput,
  playDonate,
  playFlash,
  playSwap,
  quoteSide,
  stakeForFlashNotionalWei,
  type FlashRoute,
} from "../lib/wallet";
import { formatEther, parseEther } from "viem";

const HOOK_FEE = HOOK_FEE_PPM / 1_000_000; // verified on-chain: 1%

type Phase = "idle" | "connecting" | "submitting" | "done" | "error";

function shortSym(addr: string, board: CurrencyBoard, allPools: PoolRef[]): string {
  if (addr.toLowerCase() === zeroAddress) return "ETH";
  if (addr.toLowerCase() === board.address.toLowerCase()) return board.symbol;
  for (const p of allPools) {
    if (p.counterCurrency.toLowerCase() === addr.toLowerCase() && p.label.includes("/")) {
      const parts = p.label.split("/");
      const other = parts.find((s) => s.toUpperCase() !== board.symbol.toUpperCase());
      if (other) return other;
    }
  }
  return `${addr.slice(0, 6)}…`;
}

export function PlaySheet({
  board,
  kind: initialKind,
  allPools = [],
  onClose,
  onPlayed,
}: {
  board: CurrencyBoard;
  kind: GameKind;
  /** Flat list of every jackpot pool (for ETH/quote bridge lookup). */
  allPools?: PoolRef[];
  onClose: () => void;
  onPlayed: () => void;
}) {
  const [kind, setKind] = useState<GameKind>(initialKind);
  const [amount, setAmount] = useState("");
  const [flash, setFlash] = useState(true); // flashloan-swaps-by-default
  const [boost, setBoost] = useState(10); // flash multiplier
  const [account, setAccount] = useState<Address | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  /** Live PartialFill ceiling for current venue (ETH notional). null = loading/unknown. */
  const [maxDepthEth, setMaxDepthEth] = useState<number | null>(null);
  const [depthLoading, setDepthLoading] = useState(false);

  const poolUniverse = useMemo(
    () => (allPools.length > 0 ? allPools : board.pools),
    [allPools, board.pools],
  );

  /** True when this sheet is the native-ETH game (mint = address(0)). */
  const isEthBoard = board.address.toLowerCase() === zeroAddress;

  /**
   * Per-pool flash readiness.
   * - ETH board: only ETH-paired venues, native flashPlay (ETH→token→ETH). Never invert to token-as-quote.
   * - Token board: native if paired with ETH; else ETH/quote bridge for quote→mint→quote.
   */
  const flashMeta = useMemo(() => {
    const mint = board.address as Address;
    const map = new Map<
      string,
      { can: boolean; quote: Address; bridge: PoolRef | null; quoteSym: string; counterSym: string }
    >();
    for (const p of board.pools) {
      const ethPaired = p.currency0.toLowerCase() === zeroAddress;
      if (isEthBoard) {
        // PLAY ETH: flash always borrows ETH on ETH/{token} — scores ETH record
        map.set(p.poolId, {
          can: ethPaired,
          quote: zeroAddress as Address,
          bridge: null,
          quoteSym: "ETH",
          counterSym: shortSym(p.currency1, board, poolUniverse),
        });
        continue;
      }
      const { quote } = quoteSide(p, mint);
      const native = quote.toLowerCase() === zeroAddress;
      const bridge = native ? null : findEthBridge(quote, poolUniverse);
      map.set(p.poolId, {
        can: native || !!bridge,
        quote,
        bridge,
        quoteSym: shortSym(quote, board, poolUniverse),
        counterSym: board.symbol,
      });
    }
    return map;
  }, [board, poolUniverse, isEthBoard]);

  const flashablePools = useMemo(() => {
    const rank = (p: PoolRef) => {
      // deprioritize SINK / protocol sink books — often thin or product-noise
      const sinkish = /sink/i.test(p.label) ? -1e9 : 0;
      return p.depth + sinkish;
    };
    return board.pools
      .filter((p) => flashMeta.get(p.poolId)?.can)
      .sort((a, b) => rank(b) - rank(a));
  }, [board.pools, flashMeta]);
  const canFlash = flashablePools.length > 0;
  const bestFlashPool = flashablePools[0] ?? null;

  const bestPool = useMemo(() => {
    if (bestFlashPool) return bestFlashPool;
    return [...board.pools].sort((a, b) => b.depth - a.depth)[0];
  }, [board.pools, bestFlashPool]);

  const [poolId, setPoolId] = useState(bestPool.poolId);
  /** Venue list is long on multi-pair mints — collapsed by default. */
  const [venuesOpen, setVenuesOpen] = useState(false);
  const pool = board.pools.find((p) => p.poolId === poolId) ?? bestPool;
  const meta = flashMeta.get(pool.poolId);
  const sheetRef = useRef<HTMLDivElement>(null);

  // Flash on → stay on a flashable venue (ETH quote or ETH/quote bridge)
  useEffect(() => {
    if (kind === "swap" && flash && canFlash && bestFlashPool) {
      const currentOk = flashMeta.get(poolId)?.can;
      if (!currentOk) setPoolId(bestFlashPool.poolId);
    }
  }, [kind, flash, canFlash, bestFlashPool, flashMeta, poolId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    sheetRef.current?.querySelector<HTMLElement>("input")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Probe real max flash notional (direct ETH or multi-hop via bridge)
  useEffect(() => {
    if (!(flash && kind === "swap" && meta?.can)) {
      setMaxDepthEth(null);
      return;
    }
    let cancelled = false;
    setDepthLoading(true);
    setMaxDepthEth(null);
    (async () => {
      try {
        const ceil = parseEther("0.25");
        const { quoteIsCurrency0 } = quoteSide(pool, board.address as Address);
        const route: FlashRoute = {
          pool,
          quoteIsC0: quoteIsCurrency0,
          bridge: meta.bridge ?? null,
          label: pool.label,
        };
        const maxWei = await maxFlashNotionalForRoute(
          account ?? undefined,
          route,
          board.address as Address,
          account ?? undefined,
          ceil,
        );
        if (!cancelled) setMaxDepthEth(Number(formatEther(maxWei)));
      } catch {
        if (!cancelled) setMaxDepthEth(0);
      } finally {
        if (!cancelled) setDepthLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    flash,
    kind,
    pool.poolId,
    pool.currency0,
    pool.currency1,
    pool.tickSpacing,
    meta?.can,
    meta?.bridge,
    board.address,
    account,
  ]);

  const stake = parseFloat(amount) || 0;
  const flashApplies = flash && kind === "swap" && !!meta?.can;
  const quoteSym = meta?.quoteSym ?? "ETH";
  const counterSym = meta?.counterSym ?? board.symbol;
  // ETH board flash always reports in ETH; token board flash reports quote size (ETH or bridged quote)
  const isNativeFlash =
    flashApplies && (isEthBoard || meta?.quote.toLowerCase() === zeroAddress);
  // Boost hard-cap: stake × boost ≤ pool depth (christ max)
  const maxBoostByDepth =
    flashApplies && maxDepthEth && maxDepthEth > 0 && stake > 0
      ? Math.max(1, Math.min(100, Math.floor(maxDepthEth / stake)))
      : 100;
  const effectiveBoost = flashApplies ? Math.min(boost, maxBoostByDepth) : boost;
  const playSize = flashApplies ? stake * effectiveBoost : stake;
  // What the board record is denominated in: ETH board → ETH; else mint symbol (flash still shows quote size)
  const playUnit = flashApplies ? (isEthBoard ? "ETH" : quoteSym) : board.symbol;
  const record = kind === "swap" ? board.swap.highScore : board.donation.highScore;
  // ETH board flash is directly comparable to ETH record; token-board flash is quote-notional
  const comparable = playUnit === board.symbol || (isEthBoard && flashApplies);
  const beats = comparable ? playSize > record : true;
  // 2 legs × 1% fee ≈ 2% of flash size; +50% headroom for impact (CostExceedsStake if under)
  const feeCost = kind === "swap" ? playSize * HOOK_FEE * (flashApplies ? 2 : 1) : 0;
  const minFlashStake = flashApplies ? Math.max(feeCost * 1.5, playSize * 0.03) : 0;
  const stakeCoversFlash = !flashApplies || stake >= minFlashStake - 1e-18;
  const overDepth =
    flashApplies && maxDepthEth != null && maxDepthEth > 0 && playSize > maxDepthEth * 1.001;
  const busy = phase === "connecting" || phase === "submitting";
  const valid =
    stake > 0 &&
    stakeCoversFlash &&
    !overDepth &&
    (kind === "donation" || flashApplies || !comparable || beats || record === 0);

  /** MAX = full pool flash depth: stake covers fees, boost fills the book (wei-clean). */
  function applyFlashMax(frac = 1) {
    if (!(maxDepthEth && maxDepthEth > 0)) return;
    const fracBps = BigInt(Math.max(1, Math.min(1000, Math.floor(frac * 1000))));
    const notionalFull = parseEthInput(maxDepthEth.toFixed(8));
    const notional = (notionalFull * fracBps) / 1000n;
    if (notional === 0n) return;
    const s = stakeForFlashNotionalWei(notional);
    const b = s > 0n ? Math.max(1, Math.min(100, Number(notional / s))) : 1;
    // re-solve so s * b ≈ notional
    const stakeAdj = notional / BigInt(b);
    setAmount(formatEthInput(stakeAdj, stakeAdj >= parseEther("0.001") ? 5 : 8));
    setBoost(b);
    setFlash(true);
  }

  // Keep boost inside depth envelope when amount/depth change
  useEffect(() => {
    if (flashApplies && boost > maxBoostByDepth) setBoost(maxBoostByDepth);
  }, [flashApplies, boost, maxBoostByDepth]);

  async function submit() {
    try {
      setMessage(null);
      if (flashApplies && !stakeCoversFlash) {
        setPhase("error");
        setMessage(
          `stake ${stake} ETH is below fees+impact for ${fmtAmount(playSize)} flash — need ≥${fmtAmount(minFlashStake)} ETH stake, or lower boost`,
        );
        return;
      }
      let acct = account;
      if (!acct) {
        setPhase("connecting");
        acct = await connect();
        setAccount(acct);
      }
      setPhase("submitting");
      const mint = board.address as Address;
      // flash: amount is ETH stake (max cost); boosted = stake×boost in quote units (depth-capped)
      const stakeWei = parseUnits(amount, 18);
      const boostedWei = stakeWei * BigInt(effectiveBoost);
      let tx: `0x${string}`;
      if (kind === "donation") {
        tx = await playDonate(acct, pool, HOOK, mint, parseUnits(amount, board.decimals), acct);
      } else if (flashApplies && meta) {
        // ETH board / native ETH quote: classic flashPlay. Token+bridge: flashPlayQuoted.
        tx = await playFlash(
          acct,
          pool,
          HOOK,
          boostedWei,
          stakeWei,
          acct,
          isEthBoard ? undefined : mint,
          isEthBoard ? null : meta.bridge,
        );
      } else {
        tx = await playSwap(acct, pool, HOOK, mint, parseUnits(amount, board.decimals), acct);
      }
      setPhase("done");
      setMessage(tx);
      onPlayed();
    } catch (e) {
      setPhase("error");
      console.error("[play]", e);
      const raw = e instanceof Error ? e.message : formatTxError(e, "play");
      if (raw.includes('returned no data ("0x")')) {
        setMessage("play routers not deployed on-chain yet — run DeployFlashPlayRouter first");
      } else if (raw.includes("4001") || raw.toLowerCase().includes("denied") || /user rejected/i.test(raw)) {
        setMessage("you rejected the wallet signature");
      } else if (raw.includes("CostExceedsStake")) {
        setMessage(
          `stake too low for fees+impact on ${fmtAmount(playSize)} flash — raise stake to ≥${fmtAmount(minFlashStake)} ETH or lower boost`,
        );
      } else if (flashApplies && raw.includes("PartialFill")) {
        setMessage("pool too thin for that size — checking max…");
        try {
          const acct = account;
          if (acct && meta) {
            const max = await maxFillableFlash(
              acct,
              pool,
              HOOK,
              acct,
              parseUnits("1", 18),
              isEthBoard ? undefined : (board.address as Address),
              isEthBoard ? null : meta.bridge,
            );
            setMessage(
              max > 0n
                ? `pool depth caps flash at ~${Number(formatEther(max)).toFixed(4)} ETH boosted — lower boost`
                : "pool has no fillable depth — pick a deeper venue or add liquidity",
            );
          } else {
            setMessage("pool too thin for that boosted size — lower boost or pick another venue");
          }
        } catch {
          setMessage("pool too thin for that boosted size — lower boost or pick another venue");
        }
      } else {
        // full decoded error (not the blank MetaMask "reason:" line)
        setMessage(formatTxError(e, "play"));
      }
    }
  }

  return (
    <div className="sheetveil" data-component="play-sheet-veil" onClick={onClose} role="presentation">
      <div
        className="sheet"
        data-component="play-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={`play ${board.symbol}`}
        ref={sheetRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet__grab" data-el="sheet-grab" aria-hidden="true" />

        <header className="sheet__head" data-el="sheet-head">
          <h2 className="sheet__title" data-el="sheet-title">
            PLAY {board.symbol}
          </h2>
          <button className="sheet__close" data-el="sheet-close" onClick={onClose} aria-label="close">
            ✕
          </button>
        </header>

        {/* swap-or-donate: equal-weight play modes */}
        <div className="seg" data-component="mode-toggle" role="tablist" aria-label="play mode">
          {(["swap", "donation"] as GameKind[]).map((k) => (
            <button
              key={k}
              role="tab"
              aria-selected={kind === k}
              className={`seg__btn ${kind === k ? "seg__btn--on" : ""}`}
              data-el="mode-btn"
              data-mode={k}
              onClick={() => setKind(k)}
              disabled={busy}
            >
              {k === "swap" ? "SWAP" : "DONATE"}
            </button>
          ))}
        </div>

        {/* multi-pool venues — collapsed by default; deepest preselected */}
        <div className="field" data-component="pool-field">
          <button
            type="button"
            className="field__label poolpick__toggle"
            data-el="pool-label"
            data-testid="venue-toggle"
            aria-expanded={venuesOpen}
            onClick={() => setVenuesOpen((o) => !o)}
            disabled={busy}
          >
            <span data-el="pool-label-text">
              venue — {pool.label}
              {!venuesOpen && board.pools.length > 1 && (
                <span className="poolpick__more num" data-el="pool-more">
                  {" "}
                  · {board.pools.length} pools
                </span>
              )}
            </span>
            <span className="poolpick__chev" data-el="pool-chev" aria-hidden="true">
              {venuesOpen ? "▴" : "▾"}
            </span>
          </button>
          {venuesOpen && (
            <div className="poolpick" data-el="pool-pick" role="radiogroup" aria-label="pool">
              <p className="poolpick__hint" data-el="pool-hint">
                same game across every pool · flash = swap into quote/base then out
              </p>
              {board.pools.map((p) => {
                const m = flashMeta.get(p.poolId);
                const flashLocked = kind === "swap" && flash && canFlash && !m?.can;
                return (
                  <button
                    key={p.poolId}
                    type="button"
                    role="radio"
                    aria-checked={poolId === p.poolId}
                    className={`poolpick__opt ${poolId === p.poolId ? "poolpick__opt--on" : ""}${flashLocked ? " poolpick__opt--dim" : ""}`}
                    data-el="pool-opt"
                    data-pool={p.label}
                    onClick={() => {
                      if (flashLocked) {
                        // no ETH/quote bridge — turn flash off so they can sell bag
                        setFlash(false);
                      }
                      setPoolId(p.poolId);
                      setVenuesOpen(false);
                    }}
                    disabled={busy}
                  >
                    <span data-el="pool-opt-label">
                      {p.label}
                      {m?.can && (
                        <span className="poolpick__flash-tag" data-el="pool-flash-tag">
                          {" "}
                          flash
                        </span>
                      )}
                    </span>
                    {p.depth > 0 && (
                      <span className="poolpick__depth num" data-el="pool-opt-depth">
                        depth {p.depth}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <label className="field" data-component="amount-field">
          <span className="field__label" data-el="amount-label">
            {kind === "swap"
              ? flashApplies
                ? "ETH stake — max you’ll lose to fees + impact (rest refunds)"
                : `swap size — you lose ~1% fee (sells ${board.symbol})`
              : "donation — you lose all of this to in-range LPs"}
          </span>
          <div className="amt" data-el="amount-wrap">
            <input
              className="amt__input num"
              data-el="amount-input"
              inputMode="decimal"
              placeholder="0.0"
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="amount"
              disabled={busy}
            />
            <span className="amt__sym" data-el="amount-symbol">
              {flashApplies ? "ETH" : board.symbol}
            </span>
          </div>
          {flashApplies && (
            <div className="maxrow" data-component="max-row" data-el="max-row">
              <button
                type="button"
                className="maxchip maxchip--hot"
                data-el="max-full"
                data-testid="max-flash"
                disabled={busy || depthLoading || !(maxDepthEth && maxDepthEth > 0)}
                onClick={() => applyFlashMax(1)}
                title={
                  maxDepthEth && maxDepthEth > 0
                    ? `fill entire pool depth ~${maxDepthEth.toFixed(4)} ETH flash`
                    : "probing pool depth…"
                }
              >
                {depthLoading ? "…" : "MAX"}
              </button>
              <button
                type="button"
                className="maxchip"
                data-el="max-half"
                disabled={busy || depthLoading || !(maxDepthEth && maxDepthEth > 0)}
                onClick={() => applyFlashMax(0.5)}
              >
                50%
              </button>
              <button
                type="button"
                className="maxchip"
                data-el="max-q"
                disabled={busy || depthLoading || !(maxDepthEth && maxDepthEth > 0)}
                onClick={() => applyFlashMax(0.25)}
              >
                25%
              </button>
              <span className="maxrow__hint num" data-el="max-hint">
                {depthLoading
                  ? "probing depth…"
                  : maxDepthEth != null && maxDepthEth > 0
                    ? `pool max ~${maxDepthEth.toFixed(4)} ETH flash`
                    : maxDepthEth === 0
                      ? "no fillable depth"
                      : ""}
              </span>
            </div>
          )}
        </label>

        {kind === "swap" && canFlash && (
          <div className={`flash ${flash ? "flash--on" : ""}`} data-component="flash-panel">
            <button
              className="flash__toggle"
              data-el="flash-toggle"
              role="switch"
              aria-checked={flash}
              onClick={() => {
                const next = !flash;
                setFlash(next);
                if (next && bestFlashPool) setPoolId(bestFlashPool.poolId);
              }}
              disabled={busy}
            >
              <span className="flash__knobtrack" data-el="flash-track" aria-hidden="true">
                <span className="flash__knob" data-el="flash-knob" />
              </span>
              <span data-el="flash-toggle-label">FLASH SWAP-IN / SWAP-OUT</span>
            </button>
            {flash && meta && (
              <div className="flash__body" data-el="flash-body">
                <div className="flash__boostrow" data-el="flash-boost-row">
                  <input
                    type="range"
                    className="flash__range"
                    data-el="flash-range"
                    min={1}
                    max={Math.max(2, maxBoostByDepth)}
                    value={Math.min(effectiveBoost, maxBoostByDepth)}
                    onChange={(e) => setBoost(Number(e.target.value))}
                    aria-label="flash multiplier"
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="maxchip maxchip--hot"
                    data-el="max-boost"
                    disabled={busy || depthLoading || !(maxDepthEth && maxDepthEth > 0) || stake <= 0}
                    onClick={() => {
                      if (maxDepthEth && stake > 0) {
                        setBoost(Math.max(1, Math.min(100, Math.floor(maxDepthEth / stake))));
                      } else if (maxDepthEth && maxDepthEth > 0) {
                        applyFlashMax(1);
                      }
                    }}
                    title="max boost for this stake without exceeding pool depth"
                  >
                    MAX ×
                  </button>
                </div>
                <p className="flash__note" data-el="flash-note">
                  {isEthBoard || isNativeFlash ? (
                    <>
                      flashloan <b className="num" data-el="flash-size">{fmtAmount(playSize)}</b> ETH
                      on <b data-el="flash-venue">{pool.label}</b> (in → {counterSym} → out) at{" "}
                      <b className="num" data-el="flash-x">{effectiveBoost}×</b>
                      {maxDepthEth != null && maxDepthEth > 0 && (
                        <>
                          {" "}
                          · depth max{" "}
                          <b className="num" data-el="flash-depth-max">
                            {maxDepthEth.toFixed(4)}
                          </b>
                        </>
                      )}
                      . you only <b data-el="flash-lose">lose fees + impact</b> — capital comes back.
                    </>
                  ) : (
                    <>
                      flashloan via ETH/{quoteSym} bridge on <b data-el="flash-venue">{pool.label}</b>
                      : score{" "}
                      <b className="num" data-el="flash-size">{fmtAmount(playSize)}</b> {quoteSym} at{" "}
                      <b className="num" data-el="flash-x">{effectiveBoost}×</b>. you only{" "}
                      <b data-el="flash-lose">lose fees + impact in ETH</b>.
                    </>
                  )}
                </p>
              </div>
            )}
            {!flash && (
              <p className="flash__off-hint" data-el="flash-off-hint">
                flash off — selling bag of {board.symbol} on any venue
              </p>
            )}
          </div>
        )}

        {kind === "swap" && !canFlash && (
          <p className="sheet__fine" data-el="flash-unavailable" data-component="flash-unavailable">
            no ETH pair or ETH/quote bridge for this mint — open one to enable flash swap-in/out
          </p>
        )}

        <dl className="quote" data-component="quote">
          <div className="quote__row" data-el="quote-row">
            <dt data-el="quote-k">current {board.symbol} record</dt>
            <dd className="num" data-el="quote-v">
              {record === 0 ? "none" : `${fmtAmount(record)} ${board.symbol}`}
            </dd>
          </div>
          <div className="quote__row" data-el="quote-row2">
            <dt data-el="quote-k2">your play</dt>
            <dd className={`num ${beats && comparable ? "quote__beats" : ""}`} data-el="quote-v2">
              {fmtAmount(playSize)} {playUnit}
              {flashApplies &&
                (isEthBoard || isNativeFlash
                  ? ` — ETH in → ${counterSym} → ETH out`
                  : ` — ${quoteSym} in → ${board.symbol} → ${quoteSym} out`)}
            </dd>
          </div>
          {kind === "swap" && (
            <div className="quote__row" data-el="quote-row3">
              <dt data-el="quote-k3">
                {flashApplies ? "you lose (fees + impact)" : "you lose (hook fee)"}
              </dt>
              <dd className="num" data-el="quote-v3">
                ~{fmtAmount(feeCost)} {playUnit}
                {flashApplies ? " max · rest refunds" : ""}
              </dd>
            </div>
          )}
          {kind === "donation" && stake > 0 && (
            <div className="quote__row" data-el="quote-row3d">
              <dt data-el="quote-k3d">you lose (all of it)</dt>
              <dd className="num" data-el="quote-v3d">
                {fmtAmount(playSize)} {board.symbol} → in-range LPs
              </dd>
            </div>
          )}
          <div className="quote__row" data-el="quote-row4">
            <dt data-el="quote-k4">if you win</dt>
            <dd data-el="quote-v4">
              maybe get paid: 35% of every {board.symbol} fee while you hold the crown
            </dd>
          </div>
        </dl>

        {!valid && stake > 0 && kind === "swap" && !flashApplies && (
          <p className="sheet__warn" data-el="sheet-warn" role="alert">
            below the record — raise size or turn on flash. ties don&apos;t win.
          </p>
        )}
        {flashApplies && stake > 0 && !stakeCoversFlash && (
          <p className="sheet__warn" data-el="sheet-stake-low" role="alert">
            stake {fmtAmount(stake)} ETH &lt; fees+impact for {fmtAmount(playSize)} flash (~
            {fmtAmount(feeCost)} fees alone). raise stake to ≥{fmtAmount(minFlashStake)} ETH or lower
            boost — this is not “empty pool”.
          </p>
        )}
        {overDepth && (
          <p className="sheet__warn" data-el="sheet-over-depth" role="alert">
            flash {fmtAmount(playSize)} ETH &gt; pool max ~{maxDepthEth?.toFixed(4)} — hit MAX or lower
            boost.
          </p>
        )}
        {phase === "error" && message && (
          <p className="sheet__warn" data-el="sheet-error" role="alert">
            {message}
          </p>
        )}
        {phase === "done" && (
          <p className="cp-done" data-el="sheet-done" role="status">
            played — tx <span className="num" data-el="sheet-tx">{message?.slice(0, 18)}…</span>
          </p>
        )}

        {!hasWallet() ? (
          <p className="sheet__warn" data-el="sheet-nowallet" role="alert">
            no wallet detected — install MetaMask or open in a wallet browser
          </p>
        ) : phase === "done" ? (
          <button className="cta" data-component="play-cta-done" onClick={onClose}>
            BACK TO THE BOARD
          </button>
        ) : (
          <button className="cta" data-component="play-cta" disabled={!valid || busy} onClick={submit}>
            {phase === "connecting"
              ? "CONNECTING WALLET…"
              : phase === "submitting"
                ? "CONFIRM IN WALLET…"
                : stake === 0
                  ? "ENTER AN AMOUNT"
                  : flashApplies && !stakeCoversFlash
                    ? `STAKE TOO LOW — NEED ≥${fmtAmount(minFlashStake)} ETH`
                    : overDepth
                      ? `OVER DEPTH — MAX ~${maxDepthEth?.toFixed(4)} ETH`
                      : kind === "donation"
                        ? `DONATE ${fmtAmount(playSize)} ${board.symbol}`
                        : `TAKE THE LEAD — ${fmtAmount(playSize)} ${playUnit}`}
          </button>
        )}
        <p className="sheet__fine" data-el="sheet-fine">
          {kind === "donation"
            ? "you lose the full donation to LPs · if you lead, maybe get fees back for a bit · needs in-range liquidity"
            : flashApplies
              ? "swap game: lose fees (not the flash size) for a shot at the crown stream · sim runs before send"
              : "swap game: lose the 1% hook fee for a shot at the crown stream · sim runs before send"}
        </p>
      </div>
    </div>
  );
}
