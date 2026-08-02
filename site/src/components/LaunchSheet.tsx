import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { client } from "../lib/chain";
import { connect, hasWallet } from "../lib/wallet";
import { launcherReady, launchToken, PAIRS } from "../lib/launch";

type Phase = "idle" | "connecting" | "launching" | "done" | "error";

export function LaunchSheet({ onClose, onLaunched }: { onClose: () => void; onLaunched: () => void }) {
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [count, setCount] = useState(40);
  const [perPool] = useState("1000");
  const [account, setAccount] = useState<Address | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [ready, setReady] = useState<boolean | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    launcherReady().then(setReady).catch(() => setReady(false));
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pairs = useMemo(() => PAIRS.slice(0, count), [count]);
  const totalToken = count * (parseFloat(perPool) || 0);
  const valid = name.trim().length > 0 && symbol.trim().length > 0 && count > 0 && parseFloat(perPool) > 0;
  const busy = phase === "connecting" || phase === "launching";

  async function submit() {
    try {
      setMessage(null);
      let acct = account;
      if (!acct) {
        setPhase("connecting");
        acct = await connect();
        setAccount(acct);
      }
      setPhase("launching");
      const tx = await launchToken({
        account: acct,
        name: name.trim(),
        symbol: symbol.trim(),
        pairs: pairs.map((p) => p.address),
        perPool,
      });
      await client.waitForTransactionReceipt({ hash: tx });
      setPhase("done");
      setMessage(tx);
      onLaunched();
    } catch (e) {
      setPhase("error");
      const raw = e instanceof Error ? e.message : "launch failed";
      setMessage(
        raw.includes('returned no data ("0x")')
          ? "launcher not deployed yet — run DeployOneTxLauncher first"
          : raw.split("\n")[0].slice(0, 140),
      );
    }
  }

  return (
    <div className="sheetveil" data-component="launch-veil" onClick={onClose} role="presentation">
      <div
        className="sheet"
        data-component="launch-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="launch token"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet__grab" data-el="ls-grab" aria-hidden="true" />
        <header className="sheet__head" data-el="ls-head">
          <h2 className="sheet__title" data-el="ls-title">
            LAUNCH TOKEN
          </h2>
          <button className="sheet__close" data-el="ls-close" onClick={onClose} aria-label="close">
            ✕
          </button>
        </header>

        <p className="board__rule" data-el="ls-explainer">
          one transaction: deploys a 1B-supply token and opens a <b data-el="ls-b">single-sided pool against
          each trending coin</b>, all on the JACKPOT hook. you keep the leftover supply and the 20% creator
          stream on every pool.
        </p>

        <div className="ls-row" data-component="ls-name-symbol">
          <label className="field" data-el="ls-name-field">
            <span className="field__label" data-el="ls-name-label">name</span>
            <div className="amt" data-el="ls-name-wrap">
              <input
                className="amt__input cp-addr"
                data-el="ls-name-input"
                placeholder="monye"
                value={name}
                onChange={(e) => setName(e.target.value)}
                aria-label="token name"
              />
            </div>
          </label>
          <label className="field" data-el="ls-symbol-field">
            <span className="field__label" data-el="ls-symbol-label">symbol</span>
            <div className="amt" data-el="ls-symbol-wrap">
              <input
                className="amt__input cp-addr"
                data-el="ls-symbol-input"
                placeholder="monye"
                value={symbol}
                onChange={(e) => setSymbol(e.target.value.slice(0, 12))}
                aria-label="token symbol"
              />
            </div>
          </label>
        </div>

        <label className="field" data-component="ls-count-field">
          <span className="field__label" data-el="ls-count-label">
            pools — top <b className="num" data-el="ls-count-n">{count}</b> trending coins by market cap
          </span>
          <input
            type="range"
            className="flash__range"
            data-el="ls-count-range"
            min={5}
            max={80}
            value={count}
            onChange={(e) => setCount(Number(e.target.value))}
            aria-label="pool count"
            disabled={busy}
          />
          <span className="ls-pairs num" data-el="ls-pairs-preview">
            {pairs.slice(0, 8).map((p) => p.symbol).join(" · ")}
            {count > 8 ? ` · +${count - 8} more` : ""}
          </span>
        </label>

        <dl className="quote" data-component="ls-quote">
          <div className="quote__row" data-el="ls-q1">
            <dt data-el="ls-q1k">supply</dt>
            <dd className="num" data-el="ls-q1v">1,000,000,000 {symbol || "—"}</dd>
          </div>
          <div className="quote__row" data-el="ls-q2">
            <dt data-el="ls-q2k">per-pool liquidity</dt>
            <dd className="num" data-el="ls-q2v">{perPool} {symbol || "—"}</dd>
          </div>
          <div className="quote__row" data-el="ls-q3">
            <dt data-el="ls-q3k">total seeded / kept</dt>
            <dd className="num" data-el="ls-q3v">
              {totalToken.toLocaleString()} / {(1_000_000_000 - totalToken).toLocaleString()}
            </dd>
          </div>
          <div className="quote__row" data-el="ls-q4">
            <dt data-el="ls-q4k">you get</dt>
            <dd data-el="ls-q4v">creator (20% of fees) on all {count} pools, forever</dd>
          </div>
        </dl>

        {ready === false && (
          <p className="sheet__warn" data-el="ls-notready" role="alert">
            launcher contract not deployed on-chain yet — run DeployOneTxLauncher, then reload
          </p>
        )}
        {phase === "error" && message && (
          <p className="sheet__warn" data-el="ls-error" role="alert">{message}</p>
        )}
        {phase === "done" && (
          <p className="cp-done" data-el="ls-done" role="status">
            launched — tx <span className="num" data-el="ls-tx">{message?.slice(0, 18)}…</span>
          </p>
        )}

        {!hasWallet() ? (
          <p className="sheet__warn" data-el="ls-nowallet" role="alert">
            no wallet detected — install MetaMask or open in a wallet browser
          </p>
        ) : phase === "done" ? (
          <button className="cta" data-component="ls-cta-done" onClick={onClose}>SEE IT ON THE BOARD</button>
        ) : (
          <button
            className="cta"
            data-component="ls-cta"
            disabled={!valid || busy || ready === false}
            onClick={submit}
          >
            {phase === "connecting"
              ? "CONNECTING…"
              : phase === "launching"
                ? "CONFIRM IN WALLET…"
                : `LAUNCH ${symbol ? symbol.toUpperCase() : "TOKEN"} — ${count} POOLS`}
          </button>
        )}
        <p className="sheet__fine" data-el="ls-fine">
          single-sided pools earn only when traded — this is distribution across every arena, one tx
        </p>
      </div>
    </div>
  );
}
