import { useEffect, useRef, useState } from "react";
import { formatUnits, isAddress, parseAbi, type Address } from "viem";
import { client, HOOK } from "../lib/chain";
import {
  connect,
  createAndSeed,
  hasWallet,
  suggestTokensPerEth,
} from "../lib/wallet";
import { FeeSplit } from "./FeeSplit";

const erc20Abi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
]);

type Phase = "idle" | "connecting" | "submitting" | "done" | "error";

export function CreatePoolSheet({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [token, setToken] = useState("");
  const [symbol, setSymbol] = useState<string | null>(null);
  const [decimals, setDecimals] = useState(18);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [price, setPrice] = useState("");
  const [seed, setSeed] = useState("");
  const [priceHint, setPriceHint] = useState<string | null>(null);
  const [account, setAccount] = useState<Address | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // resolve token meta + suggested price
  useEffect(() => {
    setSymbol(null);
    setDecimals(18);
    setBalance(null);
    setPriceHint(null);
    if (!isAddress(token)) return;
    let stale = false;
    const addr = token as Address;

    client
      .readContract({ address: addr, abi: erc20Abi, functionName: "symbol" })
      .then((s) => !stale && setSymbol(s))
      .catch(() => !stale && setSymbol("?"));

    client
      .readContract({ address: addr, abi: erc20Abi, functionName: "decimals" })
      .then((d) => !stale && setDecimals(Number(d)))
      .catch(() => !stale && setDecimals(18));

    suggestTokensPerEth(addr).then((suggested) => {
      if (stale || !suggested) return;
      setPriceHint(suggested);
      setPrice((prev) => (prev.trim() === "" ? suggested : prev));
    });

    return () => {
      stale = true;
    };
  }, [token]);

  // balance for seed max (needs wallet)
  useEffect(() => {
    setBalance(null);
    if (!isAddress(token) || !account) return;
    let stale = false;
    client
      .readContract({
        address: token as Address,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account],
      })
      .then((b) => !stale && setBalance(b))
      .catch(() => !stale && setBalance(null));
    return () => {
      stale = true;
    };
  }, [token, account]);

  const valid = isAddress(token) && parseFloat(price) > 0;
  const seedOk = !seed.trim() || parseFloat(seed) > 0;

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
      const result = await createAndSeed({
        account: acct,
        token: token as Address,
        hooks: HOOK,
        tokensPerEth: price,
        seedAmount: seed,
        decimals,
      });
      setPhase("done");
      setMessage(result.seedTx ? `${result.initTx} · seed ${result.seedTx}` : result.initTx);
      onCreated();
    } catch (e) {
      setPhase("error");
      setMessage(e instanceof Error ? e.message.split("\n")[0] : "transaction failed");
    }
  }

  function useMaxSeed() {
    if (balance === null || balance === 0n) return;
    // leave tiny dust for rounding
    const usable = balance > 1000n ? balance - 1000n : balance;
    setSeed(formatUnits(usable, decimals));
  }

  const balLabel =
    balance !== null
      ? `${Number(formatUnits(balance, decimals)).toLocaleString(undefined, { maximumFractionDigits: 4 })} ${symbol && symbol !== "?" ? symbol : ""}`
      : null;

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
            CREATE + SEED
          </h2>

          <button className="sheet__close" data-el="cp-close" onClick={onClose} aria-label="close">
            ✕
          </button>
        </header>

        <p className="board__rule" data-el="cp-explainer">
          open an ETH pair on the holdsum hook and (optionally) single-side seed your bag as buy inventory.
          the wallet that sends <b data-el="cp-b">create</b> is the permanent <b data-el="cp-b2">15% of hook fee</b>{" "}
          creator on <em data-el="cp-em">this pool</em> forever.
        </p>
        <div className="sheet__feesplit" data-el="cp-feesplit">
          <FeeSplit variant="compact" title="hook fee on this pool" />
        </div>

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
            {priceHint && (
              <button
                type="button"
                className="cp-hint"
                data-el="cp-price-hint"
                onClick={() => setPrice(priceHint)}
              >
                use market ~{Number(priceHint).toLocaleString()}
              </button>
            )}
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

        <label className="field" data-component="cp-seed-field">
          <span className="field__label" data-el="cp-seed-label">
            seed amount (optional){" "}
            {balLabel && (
              <button type="button" className="cp-hint" data-el="cp-seed-max" onClick={useMaxSeed}>
                max {balLabel}
              </button>
            )}
          </span>
          <div className="amt" data-el="cp-seed-wrap">
            <input
              className="amt__input num"
              data-el="cp-seed-input"
              inputMode="decimal"
              placeholder="0 = create only"
              value={seed}
              onChange={(e) => setSeed(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="seed amount"
            />
          </div>
          <span className="sheet__fine" data-el="cp-seed-note">
            single-sided below price — buyers pay ETH and walk into your inventory. connect wallet to see max.
          </span>
        </label>

        <dl className="quote" data-component="cp-quote">
          <div className="quote__row" data-el="cp-q1">
            <dt data-el="cp-q1k">pair</dt>
            <dd data-el="cp-q1v">ETH / {symbol && symbol !== "?" ? symbol : "your token"}</dd>
          </div>
          <div className="quote__row" data-el="cp-q2">
            <dt data-el="cp-q2k">LP fee</dt>
            <dd data-el="cp-q2v">0% (hook takes 1% per swap)</dd>
          </div>
          <div className="quote__row" data-el="cp-q3">
            <dt data-el="cp-q3k">you earn</dt>
            <dd data-el="cp-q3v">15% of the 1% hook fee (≈0.15% of volume) on this pool, forever</dd>
          </div>
          <div className="quote__row" data-el="cp-q4">
            <dt data-el="cp-q4k">txs</dt>
            <dd data-el="cp-q4v">
              {seed.trim() && parseFloat(seed) > 0 ? "create → approve → seed (2–3)" : "create only (1)"}
            </dd>
          </div>
        </dl>

        {phase === "error" && message && (
          <p className="sheet__warn" data-el="cp-error" role="alert">
            {message}
          </p>
        )}
        {phase === "done" && (
          <p className="cp-done" data-el="cp-done" role="status">
            live — {message?.slice(0, 42)}…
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
            disabled={!valid || !seedOk || phase === "connecting" || phase === "submitting"}
            onClick={submit}
          >
            {phase === "connecting"
              ? "CONNECTING WALLET…"
              : phase === "submitting"
                ? "CONFIRM IN WALLET…"
                : account
                  ? seed.trim() && parseFloat(seed) > 0
                    ? "CREATE + SEED"
                    : "CREATE POOL"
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
