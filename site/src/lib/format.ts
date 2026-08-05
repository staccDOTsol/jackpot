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
