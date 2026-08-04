import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardSnapshot, CurrencyBoard, GameKind } from "./lib/types";
import { fetchSnapshot, FACTORY, HOOK } from "./lib/chain";
import { TopBar } from "./components/TopBar";
import { BoardRow } from "./components/BoardRow";
import { PlaySheet } from "./components/PlaySheet";
import { CreatePoolSheet } from "./components/CreatePoolSheet";
import { LaunchSheet } from "./components/LaunchSheet";
import { SpraySheet } from "./components/SpraySheet";
import { Onboarding, needsOnboarding } from "./components/Onboarding";
import { FeeSplit } from "./components/FeeSplit";
import "./app.css";

const POLL_MS = 12_000;

interface PlayTarget {
  board: CurrencyBoard;
  kind: GameKind;
}

export default function App() {
  const [snap, setSnap] = useState<BoardSnapshot>({ status: "loading", currencies: [], at: 0 });
  const [now, setNow] = useState(() => Date.now());
  const [play, setPlay] = useState<PlayTarget | null>(null);
  const [creating, setCreating] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [spraying, setSpraying] = useState(false);
  const [showOnboard, setShowOnboard] = useState(() => needsOnboarding());
  const inflight = useRef(false);

  const refresh = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      setSnap(await fetchSnapshot());
    } catch {
      setSnap((s) => ({ ...s, status: "error" }));
    } finally {
      inflight.current = false;
    }
  }, []);

  useEffect(() => {
    refresh();
    const poll = setInterval(refresh, POLL_MS);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [refresh]);

  // No major pins — Uniswap form is for non-major books; board is hotness only.
  const ordered = useMemo(() => {
    const soonest = (c: CurrencyBoard) => {
      const ds = [c.swap.deadline, c.donation.deadline].filter((d) => d > 0);
      return ds.length ? Math.min(...ds) : Infinity;
    };
    return [...snap.currencies].sort((a, b) => soonest(a) - soonest(b));
  }, [snap]);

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

  return (
    <div className="shell" data-component="shell">
      {showOnboard && <Onboarding onDone={() => setShowOnboard(false)} />}

      <TopBar
        status={snap.status}
        streaming={streaming}
        onCreatePool={() => setCreating(true)}
        onLaunch={() => setLaunching(true)}
        onSpray={() => setSpraying(true)}
        onHowFees={() => {
          try {
            localStorage.removeItem("holdsum.onboarded.v1");
            localStorage.removeItem("oursum.onboarded.v3");
            localStorage.removeItem("oursum.onboarded.v2");
          } catch {
            /* ignore */
          }
          setShowOnboard(true);
        }}
      />

      <section className="arena" data-component="arena" aria-label="arena intro">
        <span className="arena__kicker" data-el="arena-kicker">
          <i className="dot dot--live" data-el="arena-dot" aria-hidden="true" />
          live on robinhood chain
        </span>
        <h2 className="arena__title" data-el="arena-title">
          win the <em data-el="arena-em">sum</em>
        </h2>
        <p className="arena__sub" data-el="arena-sub">
          every swap: <b className="num" data-el="arena-b0">1%</b> hook fee (LP fee is{" "}
          <b className="num" data-el="arena-b0b">0%</b>). that 1% is the whole pot — fixed on-chain:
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
              streams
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
        </div>
      </section>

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

        {ordered.length > 0 && (
          <div className="board__rest" data-component="board-live">
            <div className="board__section" data-el="board-section">
              <h3 className="board__section-title" data-el="board-section-title">
                live games
              </h3>
            </div>
            {ordered.map((c) => (
              <BoardRow key={c.address} board={c} now={now} onPlay={(board, kind) => setPlay({ board, kind })} />
            ))}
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
        <PlaySheet board={play.board} kind={play.kind} onClose={() => setPlay(null)} onPlayed={refresh} />
      )}
      {creating && <CreatePoolSheet onClose={() => setCreating(false)} onCreated={refresh} />}
      {launching && <LaunchSheet onClose={() => setLaunching(false)} onLaunched={refresh} />}
      {spraying && (
        <SpraySheet boards={ordered} onClose={() => setSpraying(false)} onDone={refresh} />
      )}
    </div>
  );
}
