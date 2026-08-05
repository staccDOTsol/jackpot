import { BURN_TOKEN } from "../lib/chain";

/** Canonical JackpotHook fee waterfall — match on-chain CREATOR/PROTOCOL/DEV + crowns. */

export const HOOK_FEE_PCT = 1; // hookFee 10_000 / 1_000_000

/** Live protocol route mint (setBurnToken) = IOU. */
export const PROTOCOL_TOKEN_SYMBOL = "IOU";
export const PROTOCOL_TOKEN_CA = BURN_TOKEN;
const SHORT_CA = `${PROTOCOL_TOKEN_CA.slice(0, 6)}…${PROTOCOL_TOKEN_CA.slice(-4)}`;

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
    label: "protocol · IOU",
    ofFee: 10,
    ofSwap: 0.1,
    who: "accrues on the hook → swap to IOU → transfer to 0xdead (not a crown, not a team wallet)",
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
    who: "biggest swap wins — you already paid the fee; this stream is the maybe-get-paid-back part",
    tone: "swap" as const,
  },
  {
    id: "donate",
    label: "donate crown",
    ofFee: 35,
    ofSwap: 0.35,
    who: "biggest donation wins — you gave it all away; this stream is the maybe-get-paid-back part",
    tone: "donate" as const,
  },
] as const;

type Variant = "full" | "compact" | "bar";

async function copyIouCa() {
  try {
    await navigator.clipboard.writeText(PROTOCOL_TOKEN_CA);
  } catch {
    /* ignore */
  }
}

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
          aria-label="fee split: 15% creator, 10% protocol IOU, 5% dev, 35% swap crown, 35% donate crown"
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
        aria-label="15% creator, 10% protocol IOU, 5% dev, 35% swap, 35% donate"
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
              protocol 10% · IOU → 0xdead
            </span>
            <span className="feesplit__burncard-sym num" data-el="fs-proto-badge">
              {PROTOCOL_TOKEN_SYMBOL}
            </span>
          </div>
          <p className="feesplit__burncard-body" data-el="fs-proto-body">
            Not a crown. Accrues on the hook; operator routes into <b data-el="fs-proto-b1">IOU</b> then{" "}
            <em data-el="fs-proto-em">transfers to 0xdead</em>. Crowns/creator stream as ERC-6909 — no claim().
          </p>
          <div className="feesplit__burncard-ca" data-el="fs-proto-ca-row" data-component="iou-ca-row">
            <span className="feesplit__burncard-ca-label" data-el="fs-proto-ca-lab">
              IOU CA
            </span>
            <code className="feesplit__burncard-ca-val num" data-el="fs-proto-ca" title={PROTOCOL_TOKEN_CA}>
              {variant === "full" ? PROTOCOL_TOKEN_CA : SHORT_CA}
            </code>
            <button
              type="button"
              className="feesplit__burncard-copy"
              data-el="fs-proto-copy"
              data-testid="copy-iou-ca"
              onClick={() => void copyIouCa()}
              aria-label="copy IOU contract address"
            >
              copy
            </button>
          </div>
        </aside>
      )}

      {variant === "full" && (
        <p className="feesplit__foot" data-el="fs-foot">
          <b data-el="fs-foot-b">creator = pool initializer</b>. Dev = immutable deployer. Crowns{" "}
          <em data-el="fs-foot-em">stream live</em> (ERC-6909). Protocol 10% → <b data-el="fs-foot-iou">IOU</b> →
          0xdead.
        </p>
      )}
    </div>
  );
}


