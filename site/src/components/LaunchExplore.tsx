import { useCallback, useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import {
  listJackpotLaunches,
  readErc20Meta,
  type ListedLaunch,
  type QuoteKind,
  IOU,
  ROBINHOODS,
} from "../lib/poolsTrade";
import { logoFromCache, resolveLogo } from "../lib/logos";
import { shortAddr } from "../lib/format";
import { client } from "../lib/chain";

const PAGE = 8;

type SortKey = "newest" | "oldest" | "migrate";
type QuoteFilter = "ALL" | QuoteKind;

type Row = ListedLaunch & {
  name?: string;
  symbol?: string;
  logo?: string | null;
};

function quoteKind(currency: Address): QuoteKind | "OTHER" {
  const c = currency.toLowerCase();
  if (c === IOU.toLowerCase()) return "IOU";
  if (c === ROBINHOODS.toLowerCase()) return "ROBINHOODS";
  if (c === "0x0000000000000000000000000000000000000000") return "ETH";
  return "OTHER";
}

export function LaunchExplore({
  onLaunch,
  onOpenToken,
}: {
  onLaunch: () => void;
  /** Open token launch detail (deeplink + LaunchPad). */
  onOpenToken: (token: Address) => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [bn, setBn] = useState(0n);
  const [q, setQ] = useState("");
  const [quote, setQuote] = useState<QuoteFilter>("ALL");
  const [sort, setSort] = useState<SortKey>("newest");
  const [page, setPage] = useState(0);

  const refresh = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const [list, block] = await Promise.all([listJackpotLaunches(), client.getBlockNumber()]);
      setBn(block);
      const enriched: Row[] = await Promise.all(
        list.map(async (l) => {
          const logo = logoFromCache(l.token);
          let name: string | undefined;
          let symbol: string | undefined;
          try {
            const m = await readErc20Meta(l.token);
            name = m.name;
            symbol = m.symbol;
          } catch {
            /* */
          }
          void resolveLogo(l.token).then((url) => {
            if (!url) return;
            setRows((prev) =>
              prev.map((r) => (r.token.toLowerCase() === l.token.toLowerCase() ? { ...r, logo: url } : r)),
            );
          });
          return { ...l, name, symbol, logo };
        }),
      );
      setRows(enriched);
    } catch (e) {
      setErr(e instanceof Error ? e.message.slice(0, 120) : "failed to load launches");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    setPage(0);
  }, [q, quote, sort]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let list = rows.filter((r) => {
      if (quote !== "ALL" && quoteKind(r.currency) !== quote) return false;
      if (!needle) return true;
      const hay = [
        r.token,
        r.initializer,
        r.recipient,
        r.txHash,
        r.name ?? "",
        r.symbol ?? "",
        quoteKind(r.currency),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
    list = [...list].sort((a, b) => {
      if (sort === "oldest") return Number(a.blockNumber - b.blockNumber);
      if (sort === "migrate") return Number(a.migrationBlock - b.migrationBlock);
      return Number(b.blockNumber - a.blockNumber); // newest
    });
    return list;
  }, [rows, q, quote, sort]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const pageSafe = Math.min(page, pages - 1);
  const slice = filtered.slice(pageSafe * PAGE, pageSafe * PAGE + PAGE);

  return (
    <section className="lex" data-component="launch-explore" aria-label="explore launches">
      <header className="lex__head" data-el="lex-head">
        <div className="lex__titles" data-el="lex-titles">
          <h3 className="lex__title" data-el="lex-title">
            explore launches
          </h3>
          <span className="lex__sub num" data-el="lex-sub">
            {loading ? "loading…" : `${filtered.length} / ${rows.length} jackpot LBP`}
            {bn > 0n ? ` · bn ${bn.toString()}` : ""}
          </span>
        </div>
        <div className="lex__actions" data-el="lex-actions">
          <button type="button" className="lp-chip" data-testid="lex-refresh" data-el="lex-refresh" onClick={refresh}>
            refresh
          </button>
          <button type="button" className="cta cta--sm" data-testid="lex-create" data-el="lex-create" onClick={onLaunch}>
            launch
          </button>
        </div>
      </header>

      <div className="lex__controls" data-el="lex-controls">
        <label className="lex__search" data-el="lex-search-wrap">
          <span className="visually-hidden">search launches</span>
          <input
            className="lex__input"
            data-testid="lex-search"
            data-el="lex-search"
            placeholder="search name / symbol / 0x…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
        <div className="lex__filters" data-el="lex-filters">
          {(["ALL", "IOU", "ROBINHOODS", "ETH"] as QuoteFilter[]).map((f) => (
            <button
              key={f}
              type="button"
              className={`lp-chip${quote === f ? " lp-chip--on" : ""}`}
              data-testid={`lex-quote-${f}`}
              data-el={`lex-quote-${f}`}
              onClick={() => setQuote(f)}
            >
              {f === "ALL" ? "all quotes" : f === "ETH" ? "ETH" : f}
            </button>
          ))}
        </div>
        <label className="lex__sort" data-el="lex-sort-wrap">
          <span className="lex__sort-label" data-el="lex-sort-label">
            order
          </span>
          <select
            className="lex__select"
            data-testid="lex-sort"
            data-el="lex-sort"
            value={sort}
            onChange={(e) => setSort(e.target.value as SortKey)}
          >
            <option value="newest">newest</option>
            <option value="oldest">oldest</option>
            <option value="migrate">migrate block</option>
          </select>
        </label>
      </div>

      {err && (
        <p className="lex__err" data-el="lex-err" role="alert">
          {err}
        </p>
      )}

      {!loading && filtered.length === 0 && (
        <p className="lex__empty" data-el="lex-empty">
          no launches match — launch one or clear filters.
        </p>
      )}

      <ul className="lex__list" data-el="lex-list">
        {slice.map((r) => {
          const qk = quoteKind(r.currency);
          const left = r.migrationBlock > bn ? r.migrationBlock - bn : 0n;
          const status = left > 0n ? `migrate in ~${left.toString()}b` : "migratable";
          const label = r.symbol ? `${r.symbol} ${r.name ?? ""}` : shortAddr(r.token);
          return (
            <li key={r.initializer} className="lex__item" data-el="lex-item" data-token={r.token}>
              <button
                type="button"
                className="lex__row"
                data-el="lex-row"
                data-testid="lex-row"
                onClick={() => onOpenToken(r.token)}
                aria-label={`open launch ${label.trim()}`}
              >
                <div className="lex__logo" data-el="lex-logo" aria-hidden="true">
                  {r.logo ? (
                    <img src={r.logo} alt="" data-el="lex-logo-img" />
                  ) : (
                    <span data-el="lex-logo-ph">{(r.symbol ?? "?").slice(0, 1)}</span>
                  )}
                </div>
                <div className="lex__body" data-el="lex-body">
                  <div className="lex__row1" data-el="lex-row1">
                    <strong className="lex__sym" data-el="lex-sym">
                      {r.symbol ?? "…"}
                    </strong>
                    <span className="lex__name" data-el="lex-name">
                      {r.name ?? shortAddr(r.token)}
                    </span>
                    <span className={`lex__quote lex__quote--${qk.toLowerCase()}`} data-el="lex-quote">
                      {qk}
                    </span>
                  </div>
                  <div className="lex__row2 num" data-el="lex-row2">
                    <span title={r.token} data-el="lex-token">
                      {shortAddr(r.token)}
                    </span>
                    <span data-el="lex-status">{status}</span>
                    <span data-el="lex-block">blk {r.blockNumber.toString()}</span>
                  </div>
                </div>
              </button>
              <a
                className="lp-chip lex__tx"
                data-el="lex-tx"
                data-testid="lex-tx"
                href={`https://explorer.robinhood.com/tx/${r.txHash}`}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                tx
              </a>
            </li>
          );
        })}
      </ul>

      {filtered.length > PAGE && (
        <nav className="lex__pager" data-el="lex-pager" aria-label="launch pages">
          <button
            type="button"
            className="lp-chip"
            data-testid="lex-prev"
            data-el="lex-prev"
            disabled={pageSafe <= 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            prev
          </button>
          <span className="lex__page num" data-el="lex-page">
            {pageSafe + 1} / {pages}
          </span>
          <button
            type="button"
            className="lp-chip"
            data-testid="lex-next"
            data-el="lex-next"
            disabled={pageSafe >= pages - 1}
            onClick={() => setPage((p) => Math.min(pages - 1, p + 1))}
          >
            next
          </button>
        </nav>
      )}
    </section>
  );
}
