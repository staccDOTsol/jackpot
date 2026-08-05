import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardSnapshot, CurrencyBoard, FeeEarnerUsd, GameKind } from "./lib/types";
import { fetchSnapshot, FACTORY, HOOK, ROUND_DURATION_S } from "./lib/chain";
import { fmtUsd, shortAddr } from "./lib/format";
import { TopBar } from "./components/TopBar";
import { BoardRow } from "./components/BoardRow";
import { PlaySheet } from "./components/PlaySheet";
import { CreatePoolSheet } from "./components/CreatePoolSheet";
import { LaunchPad } from "./components/LaunchPad";
import { LaunchExplore } from "./components/LaunchExplore";
import { SpraySheet } from "./components/SpraySheet";
import { Onboarding, needsOnboarding, resetOnboarding } from "./components/Onboarding";
import { FeeSplit } from "./components/FeeSplit";
import "./app.css";

/** Board data poll — not every second (that was thrashing the list). */
const POLL_MS = 20_000;
/** Keep a mint near top this long after leader / score / crown flips. */
const WINNER_HEAT_MS = 12 * 60_000;
/** Round just opened with a new provisional winner (post-settle). */
const FRESH_ROUND_MS = 10 * 60_000;
/** Always show this many earners; below that, pin connected wallet ±1. */
const EARNER_TOP_N = 8;

type EarnerRow = FeeEarnerUsd & {
  rank: number | null;
  isYou: boolean;
  gapBefore?: boolean;
};

/** Top N + if viewer ranks below N, a gap then viewer ±1 neighbors. */
function buildEarnerRows(all: FeeEarnerUsd[], viewer: string | null): EarnerRow[] {
  const top = all.slice(0, EARNER_TOP_N).map((e, i) => ({
    ...e,
    rank: i + 1,
    isYou: !!viewer && e.address.toLowerCase() === viewer,
  }));
  if (!viewer) return top;

  const meIdx = all.findIndex((e) => e.address.toLowerCase() === viewer);
  // already in the top slice — just highlight
  if (meIdx >= 0 && meIdx < EARNER_TOP_N) return top;

  const extra: EarnerRow[] = [];
  if (meIdx >= EARNER_TOP_N) {
    // rank ≥ 9: show prev, me, next (skip any already in top N)
    const idxs = [meIdx - 1, meIdx, meIdx + 1].filter((i) => i >= EARNER_TOP_N && i < all.length);
    for (let j = 0; j < idxs.length; j++) {
      const i = idxs[j];
      extra.push({
        ...all[i],
        rank: i + 1,
        isYou: i === meIdx,
        gapBefore: j === 0,
      });
    }
  } else {
    // connected but no fee credit in window
    extra.push({
      address: viewer,
      crownUsd: 0,
      creatorUsd: 0,
      totalUsd: 0,
      rank: null,
      isYou: true,
      gapBefore: top.length > 0,
    });
  }
  return [...top, ...extra];
}

/** Stable signature so identical boards don't force a full list remount. */
function boardSig(s: BoardSnapshot): string {
  const rows = s.currencies
    .map(
      (c) =>
        `${c.address.toLowerCase()}:${c.swap.leader ?? ""}:${c.swap.highScore}:${c.swap.deadline}:${c.swap.incumbent ?? ""}:${c.donation.leader ?? ""}:${c.donation.highScore}:${c.donation.deadline}:${c.donation.incumbent ?? ""}`,
    )
    .sort()
    .join("|");
  return `${s.status}|${s.fees?.totalUsd ?? 0}|${s.fees?.events ?? 0}|${rows}`;
}

interface PlayTarget {
  board: CurrencyBoard;
  kind: GameKind;
}

function mintFromHash(): string | null {
  const h = window.location.hash.replace(/^#\/?/, "");
  const m = h.match(/^mint\/(0x[a-fA-F0-9]{40})$/i);
  return m ? m[1].toLowerCase() : null;
}

function launchFromHash(): string | null {
  const h = window.location.hash.replace(/^#\/?/, "");
  const m = h.match(/^launch\/(0x[a-fA-F0-9]{40})$/i);
  return m ? m[1].toLowerCase() : null;
}

export default function App() {
  const [snap, setSnap] = useState<BoardSnapshot>({ status: "loading", currencies: [], at: 0 });
  const [now, setNow] = useState(() => Date.now());
  const [play, setPlay] = useState<PlayTarget | null>(null);
  const [creating, setCreating] = useState(false);
  const [launchFocus, setLaunchFocus] = useState<string | null>(() =>
    typeof window !== "undefined" ? launchFromHash() : null,
  );
  const [launching, setLaunching] = useState(
    () => typeof window !== "undefined" && !!launchFromHash(),
  );
  const [spraying, setSpraying] = useState(false);
  const [showOnboard, setShowOnboard] = useState(() => needsOnboarding());
  /** Bump to remount onboarding from step 0 on each “how” press. */
  const [onboardNonce, setOnboardNonce] = useState(0);
  const [mintFocus, setMintFocus] = useState<string | null>(() =>
    typeof window !== "undefined" ? mintFromHash() : null,
  );
  /** Connected wallet (passive eth_accounts — no connect prompt). */
  const [viewer, setViewer] = useState<string | null>(null);
  const inflight = useRef(false);
  const firstLoad = useRef(true);
  /** address → last time leader / highScore / crown (incumbent) changed */
  const winnerHeat = useRef(new Map<string, number>());
  const prevGames = useRef(
    new Map<string, { sl: string; ss: number; si: string; dl: string; ds: number; di: string }>(),
  );
  const lastSig = useRef("");

  const refresh = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      // first paint may use session cache; later polls always fetch fresh (no cache bounce)
      const bypass = !firstLoad.current;
      firstLoad.current = false;
      const next = await fetchSnapshot({ bypassCache: bypass });
      const sig = boardSig(next);
      if (sig === lastSig.current) return; // no visual change — don't reshuffle list
      lastSig.current = sig;
      setSnap(next);
    } catch {
      setSnap((s) => ({ ...s, status: "error" }));
    } finally {
      inflight.current = false;
    }
  }, []);

  const closeLaunch = useCallback(() => {
    setLaunching(false);
    setLaunchFocus(null);
    if (window.location.hash.toLowerCase().startsWith("#/launch/")) {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }, []);
  const openLaunchToken = useCallback((token: string) => {
    const addr = token.toLowerCase();
    window.location.hash = `launch/${addr}`;
    setLaunchFocus(addr);
    setLaunching(true);
  }, []);
  const onLaunchDone = useCallback(() => {
    setLaunching(false);
    setLaunchFocus(null);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    void refresh();
    const poll = setInterval(() => void refresh(), POLL_MS);
    // clocks only — must NOT drive board order (was re-sorting every 1s)
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [refresh]);

  // passive wallet identity for "you" on earner board (no permission prompt)
  useEffect(() => {
    const eth = typeof window !== "undefined" ? window.ethereum : undefined;
    if (!eth?.request) return;
    let dead = false;
    const sync = async () => {
      try {
        const accs = (await eth.request({ method: "eth_accounts" })) as string[];
        if (!dead) setViewer(accs[0]?.toLowerCase() ?? null);
      } catch {
        if (!dead) setViewer(null);
      }
    };
    void sync();
    const onAcc = (accs: unknown) => {
      const a = Array.isArray(accs) ? (accs[0] as string | undefined) : undefined;
      setViewer(a?.toLowerCase() ?? null);
    };
    // ethereum provider events are not fully typed
    const anyEth = eth as { on?: (e: string, cb: (a: unknown) => void) => void; removeListener?: (e: string, cb: (a: unknown) => void) => void };
    anyEth.on?.("accountsChanged", onAcc);
    return () => {
      dead = true;
      anyEth.removeListener?.("accountsChanged", onAcc);
    };
  }, []);

  useEffect(() => {
    const onHash = () => {
      setMintFocus(mintFromHash());
      const launch = launchFromHash();
      setLaunchFocus(launch);
      if (launch) setLaunching(true);
    };
    // open launch pad if landed on #/launch/0x…
    if (launchFromHash()) setLaunching(true);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const openMint = useCallback((c: CurrencyBoard) => {
    const addr = c.address.toLowerCase();
    window.location.hash = `mint/${addr}`;
    setMintFocus(addr);
  }, []);

  const closeMint = useCallback(() => {
    window.location.hash = "";
    setMintFocus(null);
  }, []);

  /**
   * Board order — computed only when `snap` changes, NOT every clock tick.
   * (Depending on `now` re-sorted the whole list every second → thrash.)
   */
  const ordered = useMemo(() => {
    const t = snap.at || Date.now();
    const roundMs = ROUND_DURATION_S * 1000;

    for (const c of snap.currencies) {
      const k = c.address.toLowerCase();
      const cur = {
        sl: (c.swap.leader ?? "").toLowerCase(),
        ss: c.swap.highScore,
        si: (c.swap.incumbent ?? "").toLowerCase(),
        dl: (c.donation.leader ?? "").toLowerCase(),
        ds: c.donation.highScore,
        di: (c.donation.incumbent ?? "").toLowerCase(),
      };
      const prev = prevGames.current.get(k);
      if (
        prev &&
        (prev.sl !== cur.sl ||
          prev.ss !== cur.ss ||
          prev.si !== cur.si ||
          prev.dl !== cur.dl ||
          prev.ds !== cur.ds ||
          prev.di !== cur.di)
      ) {
        winnerHeat.current.set(k, t);
      }
      prevGames.current.set(k, cur);
    }

    const heatOf = (c: CurrencyBoard): number => {
      const k = c.address.toLowerCase();
      const at = winnerHeat.current.get(k) ?? 0;
      if (at > 0 && t - at < WINNER_HEAT_MS) return at;
      let best = 0;
      for (const g of [c.swap, c.donation]) {
        if (!(g.deadline > 0) || !g.leader) continue;
        const elapsed = roundMs - (g.deadline - t);
        if (elapsed >= 0 && elapsed < FRESH_ROUND_MS) {
          // bucket by minute so order is stable within a poll window
          best = Math.max(best, Math.floor((t - elapsed) / 60_000));
        }
      }
      return best;
    };

    const soonest = (c: CurrencyBoard) => {
      const ds = [c.swap.deadline, c.donation.deadline].filter((d) => d > 0);
      return ds.length ? Math.min(...ds) : Infinity;
    };

    const settleRank = (c: CurrencyBoard) => {
      const ds = [c.swap.deadline, c.donation.deadline].filter((d) => d > 0);
      if (ds.some((d) => d > 0 && d <= t)) return 0;
      return 1;
    };

    return [...snap.currencies].sort((a, b) => {
      const ha = heatOf(a);
      const hb = heatOf(b);
      if (ha !== hb) return hb - ha;
      const sa = settleRank(a);
      const sb = settleRank(b);
      if (sa !== sb) return sa - sb;
      const da = soonest(a);
      const db = soonest(b);
      if (da !== db) return da - db;
      // stable tie-break — never random shuffle
      return a.address.toLowerCase().localeCompare(b.address.toLowerCase());
    });
  }, [snap]);

  const focusedBoard = useMemo(() => {
    if (!mintFocus) return null;
    return ordered.find((c) => c.address.toLowerCase() === mintFocus) ?? null;
  }, [ordered, mintFocus]);

  const streaming = useMemo(
    () =>
      snap.currencies.reduce(
        (n, c) => n + (c.swap.incumbent ? 1 : 0) + (c.donation.incumbent ? 1 : 0),
        0,
      ),
    [snap],
  );

  const openGames = useMemo(
    () =>
      snap.currencies.reduce(
        (n, c) => n + (c.swap.deadline === 0 ? 1 : 0) + (c.donation.deadline === 0 ? 1 : 0),
        0,
      ),
    [snap],
  );

  const fees = snap.fees;
  const earnerRows = useMemo(
    () => buildEarnerRows(fees?.byEarner ?? [], viewer),
    [fees, viewer],
  );

  return (
    <div className="shell" data-component="shell">
      {showOnboard && (
        <Onboarding
          key={onboardNonce}
          onDone={() => {
            setShowOnboard(false);
          }}
        />
      )}

      <TopBar
        status={snap.status}
        streaming={streaming}
        onCreatePool={() => setCreating(true)}
        onLaunch={() => setLaunching(true)}
        onSpray={() => setSpraying(true)}
        onHowItWorks={() => {
          resetOnboarding();
          setOnboardNonce((n) => n + 1);
          setShowOnboard(true);
        }}
      />

      <section className="arena" data-component="arena" aria-label="arena intro">
        <span className="arena__kicker" data-el="arena-kicker">
          <i className="dot dot--live" data-el="arena-dot" aria-hidden="true" />
          live on robinhood chain
        </span>
        <h2 className="arena__title" data-el="arena-title">
          biggest trade <em data-el="arena-em">gets paid</em>
        </h2>
        <p className="arena__sub" data-el="arena-sub">
          hold the high score for ~1h → earn fees until someone dethrones you. every swap:{" "}
          <b className="num" data-el="arena-b0">1%</b> hook fee (LP{" "}
          <b className="num" data-el="arena-b0b">0%</b>) — that 1% is the whole pot:
        </p>
        <div className="arena__fees" data-component="arena-fees">
          <FeeSplit variant="full" title="where the 1% goes" />
        </div>
        <div className="arena__stats" data-component="arena-stats">
          <div className="stat" data-el="stat-mints">
            <span className="stat__val num" data-el="stat-mints-val">
              {snap.currencies.length}
            </span>
            <span className="stat__label" data-el="stat-mints-label">
              mints
            </span>
          </div>
          <div className="stat" data-el="stat-streams">
            <span className="stat__val num stat__val--live" data-el="stat-streams-val">
              {streaming}
            </span>
            <span className="stat__label" data-el="stat-streams-label">
              crowns live
            </span>
          </div>
          <div className="stat" data-el="stat-open">
            <span className="stat__val num stat__val--heat" data-el="stat-open-val">
              {openGames}
            </span>
            <span className="stat__label" data-el="stat-open-label">
              open
            </span>
          </div>
          <div
            className="stat"
            data-el="stat-fees-total"
            title={
              fees
                ? `~${fees.events} fee events · ETH $${fees.ethUsd.toFixed(0)} · per-claim exit mid×L/(L+mid) (not pile-crushed)`
                : "loading fees"
            }
          >
            <span className="stat__val num" data-el="stat-fees-total-val">
              {fees ? fmtUsd(fees.totalUsd) : "—"}
            </span>
            <span className="stat__label" data-el="stat-fees-total-label">
              fees (exit)
            </span>
          </div>
          <div
            className="stat"
            data-el="stat-fees-crown"
            title="swap + donate crown streams, exit-adjusted (by unique earner)"
          >
            <span className="stat__val num stat__val--live" data-el="stat-fees-crown-val">
              {fees ? fmtUsd(fees.crownUsd) : "—"}
            </span>
            <span className="stat__label" data-el="stat-fees-crown-label">
              crowns (exit)
            </span>
          </div>
        </div>

        {earnerRows.length > 0 && (
          <div className="fee-leaders" data-component="fee-leaders" data-el="fee-leaders">
            <div className="fee-leaders__head" data-el="fee-leaders-head">
              <span className="fee-leaders__title" data-el="fee-leaders-title">
                earners · unique wallets
              </span>
              <span className="fee-leaders__sub num" data-el="fee-leaders-sub">
                {fees
                  ? `${fees.byEarner.length} wallets · crowns ${fmtUsd(fees.crownUsd)} · creators ${fmtUsd(fees.creatorUsd)} · exit-adj`
                  : ""}
              </span>
            </div>
            <ol className="fee-leaders__list" data-el="fee-leaders-list">
              {earnerRows.map((e) => (
                <li
                  key={`${e.rank ?? "x"}-${e.address}`}
                  className={
                    "fee-leaders__row" +
                    (e.isYou ? " fee-leaders__row--you" : "") +
                    (e.gapBefore ? " fee-leaders__row--gap" : "")
                  }
                  data-el="fee-leader-row"
                  data-rank={e.rank ?? undefined}
                  data-you={e.isYou ? "1" : undefined}
                  title={`${e.address}\ncrown ${fmtUsd(e.crownUsd)} · creator ${fmtUsd(e.creatorUsd)}`}
                >
                  <span className="fee-leaders__rank num" data-el="fee-leader-rank">
                    {e.rank ?? "—"}
                  </span>
                  <span className="fee-leaders__addr num" data-el="fee-leader-addr">
                    {shortAddr(e.address)}
                    {e.isYou && (
                      <span className="fee-leaders__you" data-el="fee-leader-you">
                        {" "}
                        you
                      </span>
                    )}
                  </span>
                  <span className="fee-leaders__split" data-el="fee-leader-split">
                    {e.crownUsd > 0 && (
                      <span className="fee-leaders__tag fee-leaders__tag--crown" data-el="fee-tag-crown">
                        crown
                      </span>
                    )}
                    {e.creatorUsd > 0 && (
                      <span className="fee-leaders__tag fee-leaders__tag--creator" data-el="fee-tag-creator">
                        creator
                      </span>
                    )}
                  </span>
                  <span className="fee-leaders__usd num" data-el="fee-leader-usd">
                    {fmtUsd(e.totalUsd)}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        )}
      </section>

      <div className="shell__explore" data-component="shell-explore">
        <LaunchExplore
          onLaunch={() => {
            setLaunchFocus(null);
            setLaunching(true);
          }}
          onOpenToken={(token) => openLaunchToken(token)}
        />
      </div>

      <main className="board" data-component="board" aria-label="live holdsum games">
        {snap.status === "loading" && (
          <div className="board__skeletons" data-component="board-skeletons" aria-hidden="true">
            <div className="skel" data-el="skel-1" />
            <div className="skel" data-el="skel-2" />
            <div className="skel" data-el="skel-3" />
          </div>
        )}

        {snap.status === "error" && (
          <div className="board__error" data-component="board-error" role="alert">
            <p data-el="error-msg">can&apos;t reach Robinhood Chain — retrying…</p>
            <button className="board__retry" data-el="error-retry" onClick={refresh}>
              retry now
            </button>
          </div>
        )}

        {snap.status === "live" && ordered.length === 0 && (
          <div className="board__empty" data-component="board-empty">
            <h2 className="board__empty-title" data-el="empty-title">
              the sum is empty
            </h2>
            <p data-el="empty-body">
              open the first ETH pair on the hook. the wallet that creates is the permanent{" "}
              <b data-el="empty-b">15% creator</b> — forever.
            </p>
            <p className="board__empty-addr num" data-el="empty-addr">
              factory {FACTORY}
            </p>
            <p className="board__empty-addr num" data-el="empty-addr-hook">
              hook {HOOK}
            </p>
            <button className="cta" data-el="empty-create" onClick={() => setCreating(true)}>
              open first pool
            </button>
          </div>
        )}

        {mintFocus && focusedBoard && (
          <div className="mintpage" data-component="mint-page" data-mint={focusedBoard.address}>
            <button type="button" className="mintpage__back" data-el="mint-back" data-testid="mint-back" onClick={closeMint}>
              ← all games
            </button>
            <BoardRow
              board={focusedBoard}
              now={now}
              featured
              onPlay={(board, kind) => setPlay({ board, kind })}
              onOpenMint={openMint}
            />
            <p className="mintpage__link num" data-el="mint-deeplink">
              deeplink{" "}
              <code data-el="mint-deeplink-url">{`${typeof window !== "undefined" ? window.location.origin : ""}/#/mint/${focusedBoard.address.toLowerCase()}`}</code>
            </p>
          </div>
        )}

        {ordered.length > 0 && !mintFocus && (
          <div className="board__rest" data-component="board-live">
            <div className="board__section" data-el="board-section">
              <h3 className="board__section-title" data-el="board-section-title">
                live games
              </h3>
            </div>
            {ordered.map((c) => (
              <BoardRow
                key={c.address}
                board={c}
                now={now}
                onPlay={(board, kind) => setPlay({ board, kind })}
                onOpenMint={openMint}
              />
            ))}
          </div>
        )}

        {mintFocus && !focusedBoard && snap.status === "live" && (
          <div className="board__empty" data-component="mint-missing">
            <p data-el="mint-missing-msg">mint not on this hook (yet)</p>
            <code className="num" data-el="mint-missing-ca">
              {mintFocus}
            </code>
            <button type="button" className="cta" data-el="mint-missing-back" onClick={closeMint}>
              back
            </button>
          </div>
        )}
      </main>

      {ordered.length > 0 && (
        <nav className="playbar" data-component="play-bar" aria-label="quick play">
          <button
            className="playbar__cta playbar__cta--ghost"
            data-el="playbar-spray"
            data-testid="playbar-spray"
            onClick={() => setSpraying(true)}
          >
            spray
          </button>
          <button
            className="playbar__cta"
            data-el="playbar-cta"
            onClick={() => setPlay({ board: ordered[0], kind: "swap" })}
          >
            play hottest
          </button>
        </nav>
      )}

      {play && (
        <PlaySheet
          board={play.board}
          kind={play.kind}
          allPools={ordered.flatMap((b) => b.pools)}
          onClose={() => setPlay(null)}
          onPlayed={refresh}
        />
      )}
      {creating && <CreatePoolSheet onClose={() => setCreating(false)} onCreated={refresh} />}
      {launching && (
        <LaunchPad
          key={launchFocus ?? "create"}
          onClose={closeLaunch}
          onLaunched={onLaunchDone}
          focusToken={launchFocus}
        />
      )}
      {spraying && (
        <SpraySheet boards={ordered} onClose={() => setSpraying(false)} onDone={refresh} />
      )}
    </div>
  );
}
