import { countdown } from "../lib/format";

export function Countdown({ deadline, now }: { deadline: number; now: number }) {
  const c = countdown(deadline, now);
  return (
    <span
      className={`num countdown countdown--${c.urgency}`}
      data-component="countdown"
      data-urgency={c.urgency}
      role="timer"
      aria-label={c.urgency === "none" && deadline === 0 ? "round open" : `time left ${c.label}`}
    >
      {c.label}
    </span>
  );
}
