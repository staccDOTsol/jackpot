import { useEffect, useRef, useState } from "react";
import { isAddress, parseAbi, type Address } from "viem";
import { client, HOOK } from "../lib/chain";
import { connect, createPool, hasWallet } from "../lib/wallet";

const erc20Abi = parseAbi(["function symbol() view returns (string)"]);

type Phase = "idle" | "connecting" | "submitting" | "done" | "error";

export function CreatePoolSheet({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [token, setToken] = useState("");
  const [symbol, setSymbol] = useState<string | null>(null);
  const [price, setPrice] = useState("");
  const [account, setAccount] = useState<Address | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // resolve token symbol as the address is typed
  useEffect(() => {
    setSymbol(null);
    if (!isAddress(token)) return;
    let stale = false;
    client
      .readContract({ address: token, abi: erc20Abi, functionName: "symbol" })
      .then((s) => !stale && setSymbol(s))
      .catch(() => !stale && setSymbol("?"));
    return () => {
      stale = true;
    };
  }, [token]);

  const valid = isAddress(token) && parseFloat(price) > 0;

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
      const tx = await createPool({
        account: acct,
        token: token as Address,
        hooks: HOOK,
        tokensPerEth: price,
      });
      await client.waitForTransactionReceipt({ hash: tx });
      setPhase("done");
      setMessage(tx);
      onCreated();
    } catch (e) {
      setPhase("error");
      setMessage(e instanceof Error ? e.message.split("\n")[0] : "transaction failed");
    }
  }

  return (
    <div className="sheetveil" data-component="create-pool-veil" onClick={onClose} role="presentation">
      <div
        className="sheet"
        data-component="create-pool-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="create pool"
        ref={sheetRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet__grab" data-el="cp-grab" aria-hidden="true" />

        <header className="sheet__head" data-el="cp-head">
          <h2 className="sheet__title" data-el="cp-title">
            CREATE POOL
          </h2>
          <button className="sheet__close" data-el="cp-close" onClick={onClose} aria-label="close">
            ✕
          </button>
        </header>

        <p className="board__rule" data-el="cp-explainer">
          pairs your token against native ETH with zero LP fee and the JACKPOT hook. the wallet that sends
          this transaction is the pool's <b data-el="cp-b">permanent creator</b> — 20% of every fee on it,
          forever.
        </p>

        <label className="field" data-component="cp-token-field">
          <span className="field__label" data-el="cp-token-label">
            token address {symbol && <b data-el="cp-symbol">— {symbol}</b>}
          </span>
          <div className="amt" data-el="cp-token-wrap">
            <input
              className="amt__input num cp-addr"
              data-el="cp-token-input"
              placeholder="0x…"
              value={token}
              onChange={(e) => setToken(e.target.value.trim())}
              aria-label="token address"
              spellCheck={false}
            />
          </div>
        </label>

        <label className="field" data-component="cp-price-field">
          <span className="field__label" data-el="cp-price-label">
            starting price — {symbol && symbol !== "?" ? symbol : "tokens"} per ETH
          </span>
          <div className="amt" data-el="cp-price-wrap">
            <input
              className="amt__input num"
              data-el="cp-price-input"
              inputMode="decimal"
              placeholder="1000000"
              value={price}
              onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="starting price"
            />
          </div>
        </label>

        <dl className="quote" data-component="cp-quote">
          <div className="quote__row" data-el="cp-q1">
            <dt data-el="cp-q1k">pair</dt>
            <dd data-el="cp-q1v">ETH / {symbol && symbol !== "?" ? symbol : "your token"}</dd>
          </div>
          <div className="quote__row" data-el="cp-q2">
            <dt data-el="cp-q2k">LP fee</dt>
            <dd data-el="cp-q2v">0% (hook mandate — hook takes 1% per swap)</dd>
          </div>
          <div className="quote__row" data-el="cp-q3">
            <dt data-el="cp-q3k">tick spacing</dt>
            <dd className="num" data-el="cp-q3v">60</dd>
          </div>
          <div className="quote__row" data-el="cp-q4">
            <dt data-el="cp-q4k">assumes</dt>
            <dd data-el="cp-q4v">18-decimal token</dd>
          </div>
        </dl>

        {phase === "error" && message && (
          <p className="sheet__warn" data-el="cp-error" role="alert">
            {message}
          </p>
        )}
        {phase === "done" && (
          <p className="cp-done" data-el="cp-done" role="status">
            pool created — tx <span className="num" data-el="cp-tx">{message?.slice(0, 18)}…</span>
          </p>
        )}

        {!hasWallet() ? (
          <p className="sheet__warn" data-el="cp-nowallet" role="alert">
            no wallet detected — install MetaMask or open in a wallet browser
          </p>
        ) : phase === "done" ? (
          <button className="cta" data-component="cp-cta-done" onClick={onClose}>
            SEE IT ON THE BOARD
          </button>
        ) : (
          <button
            className="cta"
            data-component="cp-cta"
            disabled={!valid || phase === "connecting" || phase === "submitting"}
            onClick={submit}
          >
            {phase === "connecting"
              ? "CONNECTING WALLET…"
              : phase === "submitting"
                ? "CONFIRM IN WALLET…"
                : account
                  ? "CREATE POOL"
                  : "CONNECT & CREATE"}
          </button>
        )}
        <p className="sheet__fine" data-el="cp-fine">
          first transaction wins the creator slot — don't broadcast a valuable key pair publicly before you're ready
        </p>
      </div>
    </div>
  );
}
