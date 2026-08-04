import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { connect, hasWallet } from "../lib/wallet";
import { launcherReady, launchToken, PAIRS } from "../lib/launch";
import { uploadTokenLogo } from "../lib/logos";
import { FeeSplit } from "./FeeSplit";

type Phase = "idle" | "connecting" | "launching" | "uploading" | "done" | "error";

/** Fixed on-chain supply from BillionToken / OneTxLauncher. */
const TOTAL_SUPPLY = 1_000_000_000;

export function LaunchSheet({ onClose, onLaunched }: { onClose: () => void; onLaunched: () => void }) {
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [count, setCount] = useState(40);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreview, setLogoPreview] = useState<string | null>(null);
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

  useEffect(() => {
    if (!logoFile) {
      setLogoPreview(null);
      return;
    }
    const url = URL.createObjectURL(logoFile);
    setLogoPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [logoFile]);

  const pairs = useMemo(() => PAIRS.slice(0, count), [count]);
  /** Split full 1B supply evenly — no founder bag. Integer dust only if supply % count ≠ 0. */
  const perPoolUnits = useMemo(() => Math.floor(TOTAL_SUPPLY / Math.max(1, count)), [count]);
  const perPool = String(perPoolUnits);
  const totalSeeded = perPoolUnits * count;
  const dustKept = TOTAL_SUPPLY - totalSeeded; // 0 for most counts; tiny remainder only
  const valid = name.trim().length > 0 && symbol.trim().length > 0 && count > 0 && perPoolUnits > 0;
  const busy = phase === "connecting" || phase === "launching" || phase === "uploading";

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
      const { tx, token } = await launchToken({
        account: acct,
        name: name.trim(),
        symbol: symbol.trim(),
        pairs: pairs.map((p) => p.address),
        perPool,
      });

      if (logoFile && token) {
        setPhase("uploading");
        try {
          await uploadTokenLogo({
            file: logoFile,
            address: token,
            symbol: symbol.trim(),
          });
        } catch (logoErr) {
          // Launch succeeded — logo is best-effort.
          console.warn("logo upload failed", logoErr);
          setMessage(
            `${tx} · logo skipped: ${logoErr instanceof Error ? logoErr.message.slice(0, 60) : "upload failed"}`,
          );
          setPhase("done");
          onLaunched();
          return;
        }
      }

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
          one transaction: deploys a 1B-supply token and pools{" "}
          <b data-el="ls-b">100% of supply</b> single-sided across trending coins on the holdsum hook. no
          founder bag — you keep the <b data-el="ls-b2">15% of hook fee</b> creator stream on every pool,
          forever.
        </p>
        <div className="sheet__feesplit" data-el="ls-feesplit">
          <FeeSplit variant="compact" title="hook fee on each launched pool" />
        </div>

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

        <label className="field ls-logo" data-component="ls-logo">
          <span className="field__label" data-el="ls-logo-label">logo (optional)</span>
          <div className="ls-logo__row" data-el="ls-logo-row">
            <div
              className={`ls-logo__preview${logoPreview ? " ls-logo__preview--set" : ""}`}
              data-el="ls-logo-preview"
              aria-hidden={!logoPreview}
            >
              {logoPreview ? (
                <img src={logoPreview} alt="" data-el="ls-logo-img" />
              ) : (
                <span data-el="ls-logo-ph">?</span>
              )}
            </div>
            <div className="ls-logo__controls" data-el="ls-logo-controls">
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="ls-logo__input"
                data-el="ls-logo-input"
                data-testid="launch-logo-input"
                disabled={busy}
                onChange={(e) => onLogoPick(e.target.files?.[0] ?? null)}
                aria-label="token logo"
              />
              {logoFile && (
                <button
                  type="button"
                  className="ls-logo__clear"
                  data-el="ls-logo-clear"
                  disabled={busy}
                  onClick={() => onLogoPick(null)}
                >
                  clear
                </button>
              )}
              <span className="ls-logo__hint" data-el="ls-logo-hint">
                png/jpeg/webp · max 2MB · stored on Vercel Blob after launch
              </span>
            </div>
          </div>
        </label>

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
            <dd className="num" data-el="ls-q1v">
              {TOTAL_SUPPLY.toLocaleString()} {symbol || "—"}
            </dd>
          </div>
          <div className="quote__row" data-el="ls-q2">
            <dt data-el="ls-q2k">per-pool liquidity</dt>
            <dd className="num" data-el="ls-q2v">
              {perPoolUnits.toLocaleString()} {symbol || "—"}
            </dd>
          </div>
          <div className="quote__row" data-el="ls-q3">
            <dt data-el="ls-q3k">pooled</dt>
            <dd className="num" data-el="ls-q3v">
              {totalSeeded.toLocaleString()} ({((totalSeeded / TOTAL_SUPPLY) * 100).toFixed(4)}%)
              {dustKept > 0 ? ` · dust ${dustKept}` : " · full mint"}
            </dd>
          </div>
          <div className="quote__row" data-el="ls-q4">
            <dt data-el="ls-q4k">you keep</dt>
            <dd data-el="ls-q4v">
              0 bag — creator 15% of the 1% hook fee on all {count} pools (≈0.15% vol each), forever
            </dd>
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
                : phase === "uploading"
                  ? "UPLOADING LOGO…"
                  : `LAUNCH ${symbol ? symbol.toUpperCase() : "TOKEN"} — ${count} POOLS`}
          </button>
        )}
        <p className="sheet__fine" data-el="ls-fine">
          entire supply is single-sided LP across the selected pairs (one tx). if a pair already exists
          and skips, that slice is refunded to you as dust only.
        </p>
      </div>
    </div>
  );
}
