import { head } from "@vercel/blob";

/**
 * GET /api/logo?address=0x…
 * Resolves the public logo URL for a token (Blob sidecar JSON, then common image ext).
 */
export default async function handler(
  req: { method?: string; query?: { address?: string | string[] } },
  res: {
    status: (n: number) => { json: (b: unknown) => void; end: () => void };
    setHeader: (k: string, v: string) => void;
  },
) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "GET") {
    res.status(405).json({ error: "GET only" });
    return;
  }

  const raw = req.query?.address;
  const address = (Array.isArray(raw) ? raw[0] : raw || "").trim().toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(address)) {
    res.status(400).json({ error: "valid address required" });
    return;
  }

  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    res.status(503).json({ error: "blob not configured" });
    return;
  }

  // Prefer metadata sidecar written by upload-logo
  const metaPath = `token-logos/${address}.json`;
  try {
    const metaHead = await head(metaPath, { token });
    if (metaHead?.url) {
      const r = await fetch(metaHead.url);
      if (r.ok) {
        const j = (await r.json()) as { url?: string; symbol?: string };
        if (j.url) {
          res.status(200).json({ address, url: j.url, symbol: j.symbol ?? null });
          return;
        }
      }
    }
  } catch {
    // fall through to image path probe
  }

  for (const ext of ["png", "webp", "jpg", "jpeg", "gif"]) {
    try {
      const h = await head(`token-logos/${address}.${ext}`, { token });
      if (h?.url) {
        res.status(200).json({ address, url: h.url, symbol: null });
        return;
      }
    } catch {
      // try next ext
    }
  }

  res.status(404).json({ error: "no logo", address });
}
