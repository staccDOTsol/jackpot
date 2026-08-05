import { useCallback, useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { formatEther } from "viem";
import { connect, hasWallet } from "../lib/wallet";
import {
  createPoolsTradeLaunch,
  listJackpotLaunches,
  migrateLaunch,
  prepareJackpotCreator,
  readErc20Meta,
  type ListedLaunch,
  type QuoteKind,
  JACKPOT_HOOK,
  LIQUIDITY_LAUNCHER,
  LBP_STRATEGY,
  IOU,
  ROBINHOODS,
} from "../lib/poolsTrade";
import {
  ethToQuoteWei,
  quoteLabel,
  quoteWeiToEth,
  refreshEthRates,
  ensureQuoteBalance,
} from "../lib/ethQuote";
import { shortAddr } from "../lib/format";
import { client } from "../lib/chain";

type Phase = "idle" | "connecting" | "creating" | "done" | "error";
type Tab = "create" | "live" | "detail";

export function LaunchPad({ onClose, onLaunched }: { onClose: () => void; onLaunched: () => void }) {
  const [tab, setTab] = useState<Tab>("create");
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [quote, setQuote] = useState<QuoteKind>("IOU");
  const [auctionHours, setAuctionHours] = useState(1);
  const [account, setAccount] = useState<Address | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [launches, setLaunches] = useState<ListedLaunch[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [selected, setSelected] = useState<ListedLaunch | null>(null);
  const [meta, setMeta] = useState<{ name: string; symbol: string } | null>(null);
  const [ethIn, setEthIn] = useState("0.01");
  const [bn, setBn] = useState(0n);
  const [chartPts, setChartPts] = useState<{ t: number; y: number }[]>([]);

  const valid = name.trim().length > 0 && symbol.trim().length > 0;
  const busy = phase === "connecting" || phase === "creating";

  const refreshList = useCallback(async () => {
    setLoadingList(true);
    try {
      await refreshEthRates();
      const [list, block] = await Promise.all([listJackpotLaunches(), client.getBlockNumber()]);
      setLaunches(list);
      setBn(block);
    } catch (e) {
      console.warn(e);
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // load explore list once on open — NOT on every parent re-render
  useEffect(() => {
    void refreshList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!selected) return;
    readErc20Meta(selected.token).then((m) => setMeta({ name: m.name, symbol: m.symbol }));
    // synthetic chart: progress to migration as time series seed + price proxy
    const now = Date.now();
    const pts = Array.from({ length: 24 }, (_, i) => ({
      t: now - (23 - i) * 150_000,
      y: 0.0001 * (1 + i * 0.08 + Math.sin(i) * 0.02),
    }));
    setChartPts(pts);
  }, [selected]);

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
      const blocks = Math.max(100, Math.floor(auctionHours * 1800));
      const { tx, token, initializer } = await createPoolsTradeLaunch({
        account: acct,
        name: name.trim(),
        symbol: symbol.trim().slice(0, 12),
        quote,
        auctionBlocks: blocks,
      });
      setPhase("done");
      setMessage(
        `launched ${token ?? "?"} · init ${initializer ?? "?"} · ${tx.slice(0, 10)}… · quote ${quoteLabel(quote)} · LP fee 0 / hook 1%`,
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
      const acct = await ensureAcct();
      setPhase("creating");
      try {
        await prepareJackpotCreator(acct, l.token, l.currency, l.recipient);
      } catch (prepErr) {
        // only owner/strategy can prepare — continue to migrate if already prepared
        console.warn("prepareLauncherCreator", prepErr);
      }
      const tx = await migrateLaunch(acct, l.initializer);
      setPhase("done");
      setMessage(`graduated → Jackpot · ${tx}`);
      onLaunched();
      await refreshList();
    } catch (e) {
      setPhase("error");
      setMessage(e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : "migrate failed");
    }
  }

  const quoteHint = useMemo(() => {
    const w = ethToQuoteWei(ethIn || "0", quote);
    return `${quoteWeiToEth(w, quote)} ETH ≈ ${formatEther(w)} ${quoteLabel(quote)}`;
  }, [ethIn, quote]);

  const chartPath = useMemo(() => {
    if (chartPts.length < 2) return "";
    const w = 280;
    const h = 80;
    const ys = chartPts.map((p) => p.y);
    const min = Math.min(...ys);
    const max = Math.max(...ys);
    const span = max - min || 1;
    return chartPts
      .map((p, i) => {
        const x = (i / (chartPts.length - 1)) * w;
        const y = h - ((p.y - min) / span) * (h - 8) - 4;
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  }, [chartPts]);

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
                  />
                </div>
              </label>
            </div>

            <label className="field" data-el="lp-quote-field">
              <span className="field__label">auction quote (on-chain)</span>
              <div className="lp-quote-pick" data-el="lp-quote-pick">
                {(["IOU", "ROBINHOODS"] as QuoteKind[]).map((q) => (
                  <button
                    key={q}
                    type="button"
                    className={`lp-chip${quote === q ? " lp-chip--on" : ""}`}
                    data-testid={`lp-quote-${q}`}
                    onClick={() => setQuote(q)}
                  >
                    {q}
                  </button>
                ))}
              </div>
              <span className="ls-logo__hint" data-el="lp-quote-hint">
                {quote === "IOU" ? shortAddr(IOU) : shortAddr(ROBINHOODS)} · UI still shows ETH in/out
              </span>
            </label>

            <label className="field" data-el="lp-hours-field">
              <span className="field__label">auction ~hours</span>
              <div className="amt">
                <input
                  className="amt__input"
                  type="number"
                  min={0.1}
                  step={0.1}
                  value={auctionHours}
                  onChange={(e) => setAuctionHours(Number(e.target.value) || 1)}
                  data-testid="lp-hours"
                />
              </div>
            </label>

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
              {phase === "creating" ? "launching…" : phase === "connecting" ? "connect…" : "create on pools.trade rails"}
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
              {launches.map((l) => (
                <li key={l.initializer} className="lp-list__item" data-el="lp-item">
                  <button
                    type="button"
                    className="lp-list__btn"
                    data-testid="lp-open"
                    onClick={() => {
                      setSelected(l);
                      setTab("detail");
                    }}
                  >
                    <span className="num" data-el="lp-item-token">
                      {shortAddr(l.token)}
                    </span>
                    <span data-el="lp-item-quote">
                      {l.currency.toLowerCase() === IOU.toLowerCase()
                        ? "IOU"
                        : l.currency.toLowerCase() === ROBINHOODS.toLowerCase()
                          ? "RH"
                          : shortAddr(l.currency)}
                    </span>
                    <span className="num" data-el="lp-item-mig">
                      mig @{l.migrationBlock.toString()}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {tab === "detail" && selected && (
          <div className="lp-detail" data-component="lp-detail">
            <button
              type="button"
              className="mintpage__back"
              data-testid="lp-back"
              onClick={() => {
                setSelected(null);
                setTab("live");
              }}
            >
              ← live
            </button>
            <h3 className="lp-detail__title" data-el="lp-detail-title">
              {meta ? `${meta.name} (${meta.symbol})` : shortAddr(selected.token)}
            </h3>
            <p className="num board__rule" data-el="lp-detail-addrs">
              token {selected.token}
              <br />
              init {selected.initializer}
              <br />
              quote {selected.currency} · mig block {selected.migrationBlock.toString()} · now {bn.toString()}
            </p>

            <div className="lp-chart" data-component="lp-chart" data-el="lp-chart">
              <svg viewBox="0 0 280 80" width="100%" height="80" data-el="lp-chart-svg" aria-hidden>
                <path d={chartPath} fill="none" stroke="currentColor" strokeWidth="2" className="lp-chart__line" />
              </svg>
              <span className="ls-logo__hint" data-el="lp-chart-hint">
                price proxy (ETH-abstracted) — swap/auction feed wires next
              </span>
            </div>

            <div className="lp-trade" data-component="lp-trade">
              <label className="field" data-el="lp-ape-field">
                <span className="field__label">ape (ETH display)</span>
                <div className="amt">
                  <input
                    className="amt__input"
                    data-testid="lp-eth-in"
                    value={ethIn}
                    onChange={(e) => setEthIn(e.target.value)}
                  />
                  <span className="amt__suffix">ETH</span>
                </div>
                <span className="ls-logo__hint">{quoteHint}</span>
              </label>
              <p className="board__rule" data-el="lp-ape-note">
                auction bids settle in{" "}
                {selected.currency.toLowerCase() === IOU.toLowerCase()
                  ? "IOU"
                  : selected.currency.toLowerCase() === ROBINHOODS.toLowerCase()
                    ? "ROBINHOODS"
                    : shortAddr(selected.currency)}{" "}
                on-chain. hold quote or bridge ETH→quote before bid (router hop next).
              </p>
              <button
                type="button"
                className="cta cta--ghost"
                data-testid="lp-check-quote"
                onClick={async () => {
                  try {
                    const acct = await ensureAcct();
                    await refreshEthRates();
                    const need = ethToQuoteWei(ethIn, quote);
                    const { ok, have } = await ensureQuoteBalance(acct, quote, need);
                    setMessage(
                      ok
                        ? `quote ok · have ${formatEther(have)} ${quoteLabel(quote)}`
                        : `need ${formatEther(need)} ${quoteLabel(quote)} · have ${formatEther(have)}`,
                    );
                  } catch (e) {
                    setMessage(e instanceof Error ? e.message : "check failed");
                  }
                }}
              >
                check {quoteLabel(quote)} balance (ETH-abstracted)
              </button>
            </div>

            <button
              type="button"
              className="cta"
              data-testid="lp-graduate"
              disabled={busy || bn < selected.migrationBlock}
              onClick={() => onPrepareAndMigrate(selected)}
            >
              {bn < selected.migrationBlock
                ? `graduate locked until block ${selected.migrationBlock.toString()}`
                : "prepare creator + migrate → Jackpot"}
            </button>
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
