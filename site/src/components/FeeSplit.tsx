/** Canonical JackpotHook fee waterfall — match on-chain CREATOR/PROTOCOL/DEV + crowns. */

export const HOOK_FEE_PCT = 1; // hookFee 10_000 / 1_000_000

/** 15 creator + 10 protocol + 5 dev = 30 fixed; 35 swap + 35 donate crowns. */
export const FEE_SLICES = [
  {
    id: "creator",
    label: "pool creator",
    ofFee: 15,
    ofSwap: 0.15,
    who: "wallet that initialized that pool — permanent 15% of the hook fee on swaps through it",
    tone: "creator" as const,
  },
  {
    id: "protocol",
    label: "protocol",
    ofFee: 10,
    ofSwap: 0.1,
    who: "accrues on the hook; operator routes it and sends to 0xdead — not a crown, not a player payout",
    tone: "burn" as const,
  },
  {
    id: "dev",
    label: "dev",
    ofFee: 5,
    ofSwap: 0.05,
    who: "immutable deployer address set at hook deploy — permanent 5% of every hook fee",
    tone: "dev" as const,
  },
  {
    id: "swap",
    label: "swap crown",
    ofFee: 35,
    ofSwap: 0.35,
    who: "biggest single swap of that currency (while incumbent) — real-time stream",
    tone: "swap" as const,
  },
  {
    id: "donate",
    label: "donate crown",
    ofFee: 35,
    ofSwap: 0.35,
    who: "biggest single donation of that currency (while incumbent) — real-time stream",
    tone: "donate" as const,
  },
] as const;

type Variant = "full" | "compact" | "bar";

export function FeeSplit({
  variant = "full",
  title = "fee split — every swap",
}: {
  variant?: Variant;
  title?: string;
}) {
  if (variant === "bar") {
    return (
      <div className="feesplit feesplit--bar" data-component="fee-split" data-variant="bar">
        <div
          className="feesplit__bar"
          data-el="fs-bar"
          role="img"
          aria-label="fee split: 15% creator, 10% protocol sink, 5% dev, 35% swap crown, 35% donate crown"
        >
          {FEE_SLICES.map((s) => (
            <span
              key={s.id}
              className={`feesplit__seg feesplit__seg--${s.tone}`}
              data-el={`fs-seg-${s.id}`}
              style={{ flex: s.ofFee }}
              title={`${s.label} ${s.ofFee}% of hook fee`}
            />
          ))}
        </div>
        <ul className="feesplit__legend" data-el="fs-legend">
          {FEE_SLICES.map((s) => (
            <li key={s.id} className={`feesplit__leg feesplit__leg--${s.tone}`} data-el={`fs-leg-${s.id}`}>
              <i data-el={`fs-leg-dot-${s.id}`} aria-hidden="true" />
              <b className="num" data-el={`fs-leg-pct-${s.id}`}>
                {s.ofFee}%
              </b>{" "}
              <span data-el={`fs-leg-lab-${s.id}`}>{s.label}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div
      className={`feesplit feesplit--${variant}`}
      data-component="fee-split"
      data-variant={variant}
      aria-label="hook fee waterfall"
    >
      <header className="feesplit__head" data-el="fs-head">
        <h3 className="feesplit__title" data-el="fs-title">
          {title}
        </h3>
        <p className="feesplit__lede" data-el="fs-lede">
          LP fee is <b data-el="fs-lp">0%</b>. Hook takes <b className="num" data-el="fs-hook">{HOOK_FEE_PCT}%</b> of the
          unspecified side on every swap. That {HOOK_FEE_PCT}% is the whole pot — five fixed buckets:
        </p>
      </header>

      <div
        className="feesplit__bar"
        data-el="fs-bar"
        role="img"
        aria-label="15% creator, 10% protocol sink, 5% dev, 35% swap, 35% donate"
      >
        {FEE_SLICES.map((s) => (
          <span
            key={s.id}
            className={`feesplit__seg feesplit__seg--${s.tone}`}
            data-el={`fs-seg-${s.id}`}
            style={{ flex: s.ofFee }}
          >
            {variant === "full" && (
              <span className="feesplit__seg-lab num" data-el={`fs-seg-lab-${s.id}`}>
                {s.ofFee}%
              </span>
            )}
          </span>
        ))}
      </div>

      <ul className="feesplit__rows" data-el="fs-rows">
        {FEE_SLICES.map((s) => (
          <li
            key={s.id}
            className={`feesplit__row feesplit__row--${s.tone}${s.id === "protocol" ? " feesplit__row--highlight" : ""}`}
            data-el={`fs-row-${s.id}`}
          >
            <span className="feesplit__row-mark" data-el={`fs-row-mark-${s.id}`} aria-hidden="true" />
            <div className="feesplit__row-main" data-el={`fs-row-main-${s.id}`}>
              <div className="feesplit__row-top" data-el={`fs-row-top-${s.id}`}>
                <b data-el={`fs-row-lab-${s.id}`}>{s.label}</b>
                <span className="feesplit__row-nums num" data-el={`fs-row-nums-${s.id}`}>
                  <span data-el={`fs-row-of-fee-${s.id}`}>{s.ofFee}% of fee</span>
                  <span className="feesplit__row-dot" data-el={`fs-row-sep-${s.id}`} aria-hidden="true">
                    ·
                  </span>
                  <span data-el={`fs-row-of-swap-${s.id}`}>≈{s.ofSwap}% of swap</span>
                </span>
              </div>
              {(variant === "full" || s.id === "protocol" || s.id === "dev") && (
                <p className="feesplit__row-who" data-el={`fs-row-who-${s.id}`}>
                  {s.who}
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>

      {(variant === "full" || variant === "compact") && (
        <aside className="feesplit__burncard" data-component="fee-protocol-card" data-el="fs-protocol-card">
          <div className="feesplit__burncard-head" data-el="fs-proto-head">
            <span className="feesplit__burncard-kicker" data-el="fs-proto-kicker">
              protocol 10% · swap → 0xdead
            </span>
            <span className="feesplit__burncard-sym num" data-el="fs-proto-badge">
              sink
            </span>
          </div>
          <p className="feesplit__burncard-body" data-el="fs-proto-body">
            This slice is <b data-el="fs-proto-b1">not</b> a crown. It accrues on the hook; the operator routes it and{" "}
            <em data-el="fs-proto-em">sends to 0xdead</em>. Not a player payout. No majored flagship mint.
          </p>
        </aside>
      )}

      {variant === "full" && (
        <p className="feesplit__foot" data-el="fs-foot">
          <b data-el="fs-foot-b">creator = pool initializer</b>. Dev = immutable deployer. Crowns pay the{" "}
          <em data-el="fs-foot-em">incumbent</em> until someone posts a bigger single swap/donate. Protocol 10% is
          routed off the board (→ 0xdead).
        </p>
      )}
    </div>
  );
}


