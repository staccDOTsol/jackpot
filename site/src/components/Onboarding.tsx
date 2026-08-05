import { useState, type ReactNode } from "react";
import { FeeSplit } from "./FeeSplit";

/** Bump when fee economics copy changes so users re-see the waterfall. */
export const ONBOARD_KEY = "holdsum.onboarded.v3";

/** Prior keys so repop clears old flags too. */
const LEGACY_KEYS = [
  "holdsum.onboarded.v3",
  "holdsum.onboarded.v2",
  "holdsum.onboarded.v1",
  "oursum.onboarded.v3",
  "oursum.onboarded.v2",
  "oursum.onboarded.v1",
];

export function needsOnboarding(): boolean {
  try {
    return localStorage.getItem(ONBOARD_KEY) !== "1";
  } catch {
    return true;
  }
}

export function markOnboarded() {
  try {
    localStorage.setItem(ONBOARD_KEY, "1");
  } catch {
    /* ignore */
  }
}

/** Clear flags so next mount shows full onboarding again. */
export function resetOnboarding() {
  try {
    for (const k of LEGACY_KEYS) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}

type Step = {
  badge: string;
  title: ReactNode;
  body: string;
  cards?: { ico: string; h: string; p: string }[];
  showFeeSplit?: boolean;
};

const STEPS: Step[] = [
  {
    badge: "eli12",
    title: (
      <>
        pay to play · <em data-el="ob-em">maybe get paid</em>
      </>
    ),
    body: "Every coin has two high-score games. You spend something now for a shot at the fee stream while you hold the lead. That's the whole loop.",
    cards: [
      {
        ico: "⚡",
        h: "Swap game",
        p: "You lose the fees (and maybe impact) to the pool — flashloan size is free capital; you still only burn the fee. Biggest swap wins the crown.",
      },
      {
        ico: "✦",
        h: "Donate game",
        p: "You lose the whole donation to LPs. Biggest gift wins that crown. All-in cost for a shot at the stream.",
      },
    ],
  },
  {
    badge: "the fee",
    title: (
      <>
        where the <em data-el="ob-em2">1%</em> goes
      </>
    ),
    body: "LP fee is zero. The hook skims 1% on every swap. That 1% is split on-chain — five fixed buckets. Crowns are how players get paid back for a bit.",
    showFeeSplit: true,
  },
  {
    badge: "the stream",
    title: (
      <>
        hold the lead · <em data-el="ob-em3">collect</em>
      </>
    ),
    body: "If you take the crown, you earn a cut of fees in real time until someone beats you or the hour ends. No free lunch — you already paid (fees or full donate) to get here.",
    cards: [
      { ico: "👑", h: "Crown = cashflow", p: "35% of every hook fee streams to the swap leader; 35% to the donate leader." },
      { ico: "⏱", h: "1-hour clock", p: "Beat the record — timer resets. Sit on the lead and farm." },
    ],
  },
  {
    badge: "the move",
    title: (
      <>
        play or <em data-el="ob-em4">build</em>
      </>
    ),
    body: "Snipe a hot game, open a book and claim the 15% creator slice forever, or launch a token into the arena. Robinhood Chain only.",
    cards: [
      { ico: "▶", h: "Play", p: "Swap / flash (lose fees) or donate (lose all) — maybe earn fees back." },
      { ico: "＋", h: "Create + seed", p: "Your wallet becomes permanent pool creator." },
    ],
  },
];

export function Onboarding({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0);
  const s = STEPS[step];
  const last = step === STEPS.length - 1;

  function finish() {
    markOnboarded();
    onDone();
  }

  function next() {
    if (last) finish();
    else setStep((n) => n + 1);
  }

  return (
    <div className="onboard" data-component="onboarding" role="dialog" aria-modal="true" aria-label="welcome to holdsum">
      <button type="button" className="onboard__skip" data-el="ob-skip" onClick={finish}>
        skip
      </button>
      <div className="onboard__inner" data-el="ob-inner">
        <div className="onboard__logo" data-el="ob-logo">
          <span data-el="ob-logo-mark">holdsum</span>.lol
        </div>

        <div className="onboard__progress" data-el="ob-progress" aria-hidden="true">
          {STEPS.map((_, i) => (
            <span
              key={i}
              className={`onboard__dot${i <= step ? " onboard__dot--on" : ""}`}
              data-el={`ob-dot-${i}`}
            />
          ))}
        </div>

        <div className="onboard__step" data-el="ob-step" key={step}>
          <span className="onboard__badge" data-el="ob-badge">
            {s.badge}
          </span>
          <h2 className="onboard__h" data-el="ob-title">
            {s.title}
          </h2>
          <p className="onboard__p" data-el="ob-body">
            {s.body}
          </p>
          {s.showFeeSplit && (
            <div className="onboard__feesplit" data-el="ob-feesplit">
              <FeeSplit variant="full" title="1% hook fee → five buckets" />
            </div>
          )}
          {s.cards && (
            <div className="onboard__cards" data-el="ob-cards">
              {s.cards.map((c) => (
                <div className="onboard__card" data-component="ob-card" key={c.h}>
                  <div className="onboard__card-ico" data-el="ob-card-ico" aria-hidden="true">
                    {c.ico}
                  </div>
                  <div data-el="ob-card-body">
                    <h3 data-el="ob-card-h">{c.h}</h3>
                    <p data-el="ob-card-p">{c.p}</p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="onboard__actions" data-el="ob-actions">
          <button type="button" className="onboard__primary" data-el="ob-next" onClick={next}>
            {last ? "enter the arena" : "continue"}
          </button>
          {step > 0 && (
            <button type="button" className="onboard__ghost" data-el="ob-back" onClick={() => setStep((n) => n - 1)}>
              back
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
