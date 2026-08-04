import { useState, type ReactNode } from "react";
import { FeeSplit } from "./FeeSplit";

/** Bump when fee economics copy changes so users re-see the waterfall. */
const KEY = "holdsum.onboarded.v1";

export function needsOnboarding(): boolean {
  try {
    return localStorage.getItem(KEY) !== "1";
  } catch {
    return true;
  }
}

export function markOnboarded() {
  try {
    localStorage.setItem(KEY, "1");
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
    badge: "the pot",
    title: (
      <>
        win the <em data-el="ob-em">sum</em>
      </>
    ),
    body: "Every mint on the hook runs two live games. Hold the record — take a cut of every fee until someone dethrones you.",
    cards: [
      { ico: "⚡", h: "Biggest swap", p: "One trade. Largest size wins the crown." },
      { ico: "✦", h: "Biggest donate", p: "Feed the pool. Lead the donation game." },
    ],
  },
  {
    badge: "the fee",
    title: (
      <>
        where the <em data-el="ob-em2">1%</em> goes
      </>
    ),
    body: "LP fee is zero. The hook skims 1% on every swap. That 1% is split on-chain — five fixed buckets, no sixth.",
    showFeeSplit: true,
  },
  {
    badge: "the stream",
    title: (
      <>
        earn while you <em data-el="ob-em3">hold</em>
      </>
    ),
    body: "Crowns pay in real time. Creator is permanent for that pool. Protocol 10% sinks via swap → 0xdead. Dev 5% is the immutable deployer.",
    cards: [
      { ico: "👑", h: "Crown = cashflow", p: "Incumbents collect every swap until dethroned." },
      { ico: "⏱", h: "1-hour clock", p: "Beat the record — the timer resets. Sit on the lead." },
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
      { ico: "▶", h: "Play", p: "Tap any cell — swap, donate, or flash-boost." },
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
