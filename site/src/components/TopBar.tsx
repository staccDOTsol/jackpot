import type { DataStatus } from "../lib/types";

export function TopBar({
  status,
  streaming,
  onCreatePool,
  onLaunch,
  onSpray,
  onHowItWorks,
}: {
  status: DataStatus;
  streaming: number;
  onCreatePool: () => void;
  onLaunch: () => void;
  onSpray: () => void;
  /** Re-open full onboarding (eli12) from step 0. */
  onHowItWorks?: () => void;
}) {
  return (
    <header className="topbar" data-component="top-bar">
      <h1 className="topbar__brand" data-el="brand">
        <span className="topbar__brand-mark" data-el="brand-mark">
          holdsum
        </span>
        <span className="topbar__tld" data-el="brand-tld">
          .lol
        </span>
      </h1>
      <div className="topbar__right" data-el="topbar-right">
        <span className="topbar__streaming" data-el="streaming">
          <i className="dot dot--live" data-el="topbar-dot" aria-hidden="true" />
          <span className="num" data-el="streaming-num">
            {streaming.toFixed(0)}
          </span>
          <span data-el="streaming-label">&nbsp;live</span>
        </span>
        {onHowItWorks && (
          <button
            type="button"
            className="topbar__fees"
            data-el="how-btn"
            data-testid="open-onboarding"
            onClick={onHowItWorks}
            title="how it works — replay onboarding"
          >
            how
          </button>
        )}
        <button className="topbar__spray" data-el="spray-btn" data-testid="open-spray" onClick={onSpray}>
          spray
        </button>
        <button className="topbar__create" data-el="create-pool-btn" onClick={onCreatePool}>
          + pool
        </button>
        <button className="topbar__launch" data-el="launch-btn" onClick={onLaunch}>
          launch
        </button>
        <span className={`pill pill--${status}`} data-el="status-pill">
          {status}
        </span>
      </div>
    </header>
  );
}
