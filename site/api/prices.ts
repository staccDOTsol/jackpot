/**
 * GET /api/prices?addresses=0x…,0x…
 * Server-side Birdeye multi_price for Robinhood Chain + short CDN cache.
 * Keeps BIRDEYE_API_KEY off the client. Falls back empty map if key missing.
 */
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_ADDRS = 80;

export default async function handler(
  req: { method?: string; query?: { addresses?: string | string[] } },
  res: {
    status: (n: number) => { json: (b: unknown) => void; end: () => void };
    setHeader: (k: string, v: string) => void;
  },
) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Cache-Control", "public, s-maxage=45, stale-while-revalidate=120");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "GET") {
    res.status(405).json({ error: "GET only" });
    return;
  }

  const raw = req.query?.addresses;
  const list = (Array.isArray(raw) ? raw[0] : raw || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((a) => /^0x[a-f0-9]{40}$/.test(a) && a !== ZERO);

  const uniq = [...new Set(list)].slice(0, MAX_ADDRS);
  if (uniq.length === 0) {
    res.status(400).json({ error: "addresses required", prices: {} });
    return;
  }

  const key = process.env.BIRDEYE_API_KEY?.trim();
  if (!key) {
    res.status(503).json({ error: "BIRDEYE_API_KEY not set", prices: {} });
    return;
  }

  const prices: Record<string, number> = {};
  try {
    // Birdeye multi_price — chunk to stay under URL length
    for (let i = 0; i < uniq.length; i += 40) {
      const chunk = uniq.slice(i, i + 40);
      const url = `https://public-api.birdeye.so/defi/multi_price?list_address=${chunk.join(",")}`;
      const r = await fetch(url, {
        headers: {
          "X-API-KEY": key,
          "x-chain": "robinhood",
          accept: "application/json",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) continue;
      const j = (await r.json()) as {
        data?: Record<string, { value?: number } | null>;
        success?: boolean;
      };
      for (const [addr, row] of Object.entries(j.data ?? {})) {
        const v = Number(row?.value);
        if (Number.isFinite(v) && v > 0 && v < 1e7) {
          prices[addr.toLowerCase()] = v;
        }
      }
    }
  } catch {
    /* return whatever we have */
  }

  res.status(200).json({ prices, source: "birdeye", chain: "robinhood" });
}
