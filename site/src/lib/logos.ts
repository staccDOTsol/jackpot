const CACHE_KEY = "holdsum.logos.v1";
const mem = new Map<string, string | null>();

function loadLocal(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function saveLocal(map: Record<string, string>) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(map));
  } catch {
    /* quota */
  }
}

/** Remember a logo URL for a token (launch + board). */
export function rememberLogo(address: string, url: string) {
  const a = address.toLowerCase();
  mem.set(a, url);
  const m = loadLocal();
  m[a] = url;
  saveLocal(m);
}

/** Sync read from memory / localStorage (no network). */
export function logoFromCache(address: string): string | null {
  const a = address.toLowerCase();
  if (mem.has(a)) return mem.get(a) ?? null;
  const m = loadLocal();
  const u = m[a] ?? null;
  mem.set(a, u);
  return u;
}

/** Resolve logo: cache first, then /api/logo. */
export async function resolveLogo(address: string): Promise<string | null> {
  const a = address.toLowerCase();
  const cached = logoFromCache(a);
  if (cached) return cached;
  if (mem.has(a) && mem.get(a) === null) return null;

  try {
    const r = await fetch(`/api/logo?address=${a}`);
    if (!r.ok) {
      mem.set(a, null);
      return null;
    }
    const j = (await r.json()) as { url?: string };
    if (j.url) {
      rememberLogo(a, j.url);
      return j.url;
    }
  } catch {
    /* offline */
  }
  mem.set(a, null);
  return null;
}

/** Upload logo for a launched token. */
export async function uploadTokenLogo(args: {
  file: File;
  address: `0x${string}` | string;
  symbol?: string;
}): Promise<string> {
  if (args.file.size > 2_000_000) throw new Error("logo must be under 2MB");
  if (!args.file.type.startsWith("image/")) throw new Error("image file required");

  const body = new FormData();
  body.append("file", args.file);
  body.append("address", args.address);
  if (args.symbol) body.append("symbol", args.symbol);

  const r = await fetch("/api/upload-logo", { method: "POST", body });
  const j = (await r.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!r.ok || !j.url) throw new Error(j.error || `upload failed (${r.status})`);
  rememberLogo(args.address, j.url);
  return j.url;
}
