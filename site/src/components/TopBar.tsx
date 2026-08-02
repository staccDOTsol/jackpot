import type { DataStatus } from "../lib/types";

export function TopBar({
  status,
  streaming,
  onCreatePool,
  onLaunch,
}: {
  status: DataStatus;
  streaming: number;
  onCreatePool: () => void;
  onLaunch: () => void;
}) {
  return (
    <header className="topbar" data-component="top-bar">
      <h1 className="topbar__brand" data-el="brand">
        JACKPOT<span className="topbar__tld" data-el="brand-tld">.army</span>
      </h1>
      <div className="topbar__right" data-el="topbar-right">
        <span className="topbar__streaming" data-el="streaming">
          <i className="dot dot--live" data-el="topbar-dot" aria-hidden="true" />
          <span className="num" data-el="streaming-num">{streaming.toFixed(0)}</span>
          <span data-el="streaming-label">&nbsp;streams live</span>
        </span>
        <button className="topbar__create" data-el="create-pool-btn" onClick={onCreatePool}>
          + POOL
        </button>
        <button className="topbar__launch" data-el="launch-btn" onClick={onLaunch}>
          ⚡ LAUNCH
        </button>
        <span className={`pill pill--${status}`} data-el="status-pill">
          {status}
        </span>
      </div>
    </header>
  );
}
