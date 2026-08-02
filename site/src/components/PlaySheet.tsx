import { useEffect, useMemo, useRef, useState } from "react";
import { parseUnits, zeroAddress, type Address } from "viem";
import type { CurrencyBoard, GameKind } from "../lib/types";
import { fmtAmount } from "../lib/format";
import { HOOK, HOOK_FEE_PPM } from "../lib/chain";
import { connect, hasWallet, maxFillableFlash, playDonate, playFlash, playSwap } from "../lib/wallet";
import { formatEther } from "viem";

const HOOK_FEE = HOOK_FEE_PPM / 1_000_000; // verified on-chain: 1%

type Phase = "idle" | "connecting" | "submitting" | "done" | "error";

export function PlaySheet({
  board,
  kind: initialKind,
  onClose,
  onPlayed,
}: {
  board: CurrencyBoard;
  kind: GameKind;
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
  const bestPool = useMemo(
    () => [...board.pools].sort((a, b) => b.depth - a.depth)[0],
    [board.pools],
  );
  const [poolId, setPoolId] = useState(bestPool.poolId); // multi-pool-by-default: best preselected
  const pool = board.pools.find((p) => p.poolId === poolId) ?? bestPool;
  const sheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    sheetRef.current?.querySelector<HTMLElement>("input")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const stake = parseFloat(amount) || 0;
  const poolHasNative = pool.currency0.toLowerCase() === zeroAddress;
  const flashApplies = flash && kind === "swap" && poolHasNative; // flash rides ETH-paired pools
  const playSize = flashApplies ? stake * boost : stake;
  const playUnit = flashApplies ? "ETH" : board.symbol;
  const record = kind === "swap" ? board.swap.highScore : board.donation.highScore;
  // record comparison is only apples-to-apples when the play unit matches the board currency
  const comparable = playUnit === board.symbol;
  const beats = comparable ? playSize > record : true;
  const feeCost = kind === "swap" ? playSize * HOOK_FEE * (flashApplies ? 2 : 1) : 0;
  const busy = phase === "connecting" || phase === "submitting";
  const valid = stake > 0 && (kind === "donation" || !comparable || beats || record === 0);

  async function submit() {
    try {
      setMessage(null);
      let acct = account;
      if (!acct) {
        setPhase("connecting");
        acct = await connect();
        setAccount(acct);
      }
      setPhase("submitting");
      const decimals = flashApplies ? 18 : board.decimals;
      const wei = parseUnits(amount, decimals);
      let tx: `0x${string}`;
      if (kind === "donation") {
        tx = await playDonate(acct, pool, HOOK, board.address as Address, wei, acct);
      } else if (flashApplies) {
        tx = await playFlash(acct, pool, HOOK, wei * BigInt(boost), wei, acct);
      } else {
        tx = await playSwap(acct, pool, HOOK, board.address as Address, wei, acct);
      }
      setPhase("done");
      setMessage(tx);
      onPlayed();
    } catch (e) {
      setPhase("error");
      const raw = e instanceof Error ? e.message : "transaction failed";
      if (raw.includes('returned no data ("0x")')) {
        setMessage("play routers not deployed on-chain yet — run DeployPlayRouters first");
      } else if (raw.includes("4001") || raw.toLowerCase().includes("denied")) {
        setMessage("you rejected the wallet signature");
      } else if (flashApplies && (raw.includes("PartialFill") || raw.includes("reverted"))) {
        // pool can't fill this boosted size — find the real ceiling and tell them
        setMessage("pool too thin for that size — checking max…");
        try {
          const acct = account;
          if (acct) {
            const max = await maxFillableFlash(acct, pool, HOOK, acct, parseUnits("1", 18));
            setMessage(
              max > 0n
                ? `pool depth caps flash at ~${Number(formatEther(max)).toFixed(4)} ETH boosted — lower size or boost`
                : "pool has no fillable depth — add liquidity first",
            );
          } else {
            setMessage("pool too thin for that boosted size — lower size or boost");
          }
        } catch {
          setMessage("pool too thin for that boosted size — lower size or boost");
        }
      } else {
        setMessage(raw.split("\n")[0].slice(0, 140));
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

        {/* multi-pool: any venue of the currency, deepest preselected */}
        <label className="field" data-component="pool-field">
          <span className="field__label" data-el="pool-label">
            venue — same game across every pool
          </span>
          <div className="poolpick" data-el="pool-pick" role="radiogroup" aria-label="pool">
            {board.pools.map((p) => (
              <button
                key={p.poolId}
                role="radio"
                aria-checked={poolId === p.poolId}
                className={`poolpick__opt ${poolId === p.poolId ? "poolpick__opt--on" : ""}`}
                data-el="pool-opt"
                data-pool={p.label}
                onClick={() => setPoolId(p.poolId)}
                disabled={busy}
              >
                <span data-el="pool-opt-label">{p.label}</span>
                {p.depth > 0 && (
                  <span className="poolpick__depth num" data-el="pool-opt-depth">
                    depth {p.depth}
                  </span>
                )}
              </button>
            ))}
          </div>
        </label>

        <label className="field" data-component="amount-field">
          <span className="field__label" data-el="amount-label">
            {kind === "swap"
              ? flashApplies
                ? "your stake in ETH (covers fees + impact)"
                : `swap size — sells ${board.symbol}`
              : "donation (goes to in-range LPs)"}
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
        </label>

        {kind === "swap" && poolHasNative && (
          <div className={`flash ${flash ? "flash--on" : ""}`} data-component="flash-panel">
            <button
              className="flash__toggle"
              data-el="flash-toggle"
              role="switch"
              aria-checked={flash}
              onClick={() => setFlash(!flash)}
              disabled={busy}
            >
              <span className="flash__knobtrack" data-el="flash-track" aria-hidden="true">
                <span className="flash__knob" data-el="flash-knob" />
              </span>
              <span data-el="flash-toggle-label">FLASHLOAN BOOST</span>
            </button>
            {flash && (
              <div className="flash__body" data-el="flash-body">
                <input
                  type="range"
                  className="flash__range"
                  data-el="flash-range"
                  min={2}
                  max={100}
                  value={boost}
                  onChange={(e) => setBoost(Number(e.target.value))}
                  aria-label="flash multiplier"
                  disabled={busy}
                />
                <p className="flash__note" data-el="flash-note">
                  round-trips <b className="num" data-el="flash-size">{fmtAmount(playSize)}</b> ETH borrowed
                  in-tx at <b className="num" data-el="flash-x">{boost}×</b> — both legs score, unused stake
                  refunds
                </p>
              </div>
            )}
          </div>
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
              {flashApplies && ` — scores both sides`}
            </dd>
          </div>
          {kind === "swap" && (
            <div className="quote__row" data-el="quote-row3">
              <dt data-el="quote-k3">hook fee{flashApplies ? " (2 legs)" : " (1%)"}</dt>
              <dd className="num" data-el="quote-v3">
                ~{fmtAmount(feeCost)} {playUnit}
              </dd>
            </div>
          )}
          <div className="quote__row" data-el="quote-row4">
            <dt data-el="quote-k4">if you win</dt>
            <dd data-el="quote-v4">35% of every {board.symbol} fee, all pools, until dethroned</dd>
          </div>
        </dl>

        {!valid && stake > 0 && kind === "swap" && (
          <p className="sheet__warn" data-el="sheet-warn" role="alert">
            below the record — raise size or boost. ties don't win.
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
                  : kind === "donation"
                    ? `DONATE ${fmtAmount(playSize)} ${board.symbol}`
                    : `TAKE THE LEAD — ${fmtAmount(playSize)} ${playUnit}`}
          </button>
        )}
        <p className="sheet__fine" data-el="sheet-fine">
          {kind === "donation"
            ? "donations revert unless the pool has liquidity in range at the current price"
            : "plays simulate before sending — hook rejections surface here, not as failed txs"}
        </p>
      </div>
    </div>
  );
}
