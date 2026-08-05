export function shortAddr(addr: string | null): string {
  if (!addr) return "—";
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function fmtAmount(n: number): string {
  if (n === 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1) return n.toFixed(2);
  return n.toPrecision(3);
}

/** Compact wei→decimal for launchpad (avoids 18-digit ether strings). */
export function fmtQuote(wei: bigint, maxFrac = 2): string {
  if (wei === 0n) return "0";
  const neg = wei < 0n;
  const v = neg ? -wei : wei;
  const whole = v / 10n ** 18n;
  const frac = v % 10n ** 18n;
  const n = Number(whole) + Number(frac) / 1e18;
  if (!Number.isFinite(n)) {
    // overflow Number — fall back to integer ether
    return `${neg ? "-" : ""}${whole.toString()}`;
  }
  const abs = Math.abs(n);
  let s: string;
  if (abs >= 1_000_000) s = `${(abs / 1_000_000).toFixed(2)}M`;
  else if (abs >= 10_000) s = `${(abs / 1_000).toFixed(1)}K`;
  else if (abs >= 1_000) s = `${(abs / 1_000).toFixed(2)}K`;
  else if (abs >= 1) s = abs.toFixed(Math.min(maxFrac, 2));
  else if (abs >= 0.01) s = abs.toFixed(Math.min(maxFrac, 3));
  else if (abs > 0) s = abs.toPrecision(2);
  else s = "0";
  return neg ? `-${s}` : s;
}

/** Compact USD for fee/stream stats. */
export function fmtUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "$0";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  if (n >= 100) return `$${n.toFixed(0)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return `$${n.toPrecision(2)}`;
}

export interface CountdownParts {
  label: string;
  /** seconds remaining; negative = expired */
  secs: number;
  urgency: "none" | "low" | "high" | "expired";
}

export function countdown(deadlineMs: number, nowMs: number): CountdownParts {
  if (deadlineMs === 0) return { label: "open", secs: Infinity, urgency: "none" };
  const secs = Math.floor((deadlineMs - nowMs) / 1000);
  if (secs <= 0) return { label: "settling", secs, urgency: "expired" };
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const label =
    h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
      : `${m}:${String(s).padStart(2, "0")}`;
  return { label, secs, urgency: secs < 300 ? "high" : secs < 1200 ? "low" : "none" };
}
