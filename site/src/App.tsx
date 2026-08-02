import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardSnapshot, CurrencyBoard, GameKind } from "./lib/types";
import { fetchSnapshot, FACTORY, HOOK } from "./lib/chain";
import { TopBar } from "./components/TopBar";
import { BoardRow } from "./components/BoardRow";
import { PlaySheet } from "./components/PlaySheet";
import { CreatePoolSheet } from "./components/CreatePoolSheet";
import { LaunchSheet } from "./components/LaunchSheet";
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

  // Monitor ordering: soonest-expiring live round first, open games last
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

  return (
    <div className="shell" data-component="shell">
      <TopBar
        status={snap.status}
        streaming={streaming}
        onCreatePool={() => setCreating(true)}
        onLaunch={() => setLaunching(true)}
      />

      <main className="board" data-component="board" aria-label="live jackpot games">
        <p className="board__rule" data-el="board-rule">
          every currency runs two games across all its pools — <b data-el="rule-b1">biggest single swap</b> and{" "}
          <b data-el="rule-b2">biggest single donation</b> each win 35% of every fee until dethroned
        </p>

        {snap.status === "loading" && (
          <div className="board__skeletons" data-component="board-skeletons" aria-hidden="true">
            <div className="skel" data-el="skel-1" />
            <div className="skel" data-el="skel-2" />
            <div className="skel" data-el="skel-3" />
          </div>
        )}

        {snap.status === "error" && (
          <div className="board__error" data-component="board-error" role="alert">
            <p data-el="error-msg">can't reach Robinhood Chain — retrying…</p>
            <button className="board__retry" data-el="error-retry" onClick={refresh}>
              retry now
            </button>
          </div>
        )}

        {snap.status === "live" && ordered.length === 0 && (
          <div className="board__empty" data-component="board-empty">
            <h2 className="board__empty-title" data-el="empty-title">
              NO POOLS YET
            </h2>
            <p data-el="empty-body">
              the hook is live on Robinhood Chain but no one has created a pool. the first caller of{" "}
              <code className="num" data-el="empty-factory">initializePool</code> on the factory becomes that
              pool's <b data-el="empty-b">permanent creator</b> — 20% of every fee, forever.
            </p>
            <p className="board__empty-addr num" data-el="empty-addr">
              factory {FACTORY}
            </p>
            <p className="board__empty-addr num" data-el="empty-addr-hook">
              hook {HOOK}
            </p>
            <button className="cta" data-el="empty-create" onClick={() => setCreating(true)}>
              CREATE THE FIRST POOL
            </button>
          </div>
        )}

        {ordered.map((c) => (
          <BoardRow key={c.address} board={c} now={now} onPlay={(board, kind) => setPlay({ board, kind })} />
        ))}
      </main>

      {ordered.length > 0 && (
        <nav className="playbar" data-component="play-bar" aria-label="quick play">
          <button
            className="playbar__cta"
            data-el="playbar-cta"
            onClick={() => setPlay({ board: ordered[0], kind: "swap" })}
          >
            ⚡ PLAY THE HOTTEST GAME
          </button>
        </nav>
      )}

      {play && (
        <PlaySheet board={play.board} kind={play.kind} onClose={() => setPlay(null)} onPlayed={refresh} />
      )}
      {creating && <CreatePoolSheet onClose={() => setCreating(false)} onCreated={refresh} />}
      {launching && <LaunchSheet onClose={() => setLaunching(false)} onLaunched={refresh} />}
    </div>
  );
}
