/**
 * Live quote-token marks (Dexscreener + on-chain supply) → graduation raise target.
 * Default: ~2.5% of IOU / ROBINHOODS total supply (degen-useful, not 1-unit dust).
 * ETH: USD ≈ 2.5% of the deeper of IOU/RH mcap, converted via ETH/USD.
 */
import { formatEther, parseAbi, type Address } from "viem";
import { client } from "./chain";
import {
  IOU,
  ROBINHOODS,
  WETH_RH,
  type QuoteKind,
  defaultRequiredRaise,
} from "./poolsTrade";
import { fmtQuote } from "./format";

const supplyAbi = parseAbi(["function totalSupply() view returns (uint256)"]);

/** Fraction of quote supply used as required raise (2.5%). */
export const RAISE_SUPPLY_BPS = 250n; // / 10_000

export type QuoteMarket = {
  kind: QuoteKind;
  /** USD per 1 whole token */
  priceUsd: number;
  mcapUsd: number;
  liqUsd: number;
  /** raw totalSupply wei (0 for ETH) */
  totalSupply: bigint;
  /** suggested requiredCurrencyRaised wei */
  suggestedRaise: bigint;
  /** human label e.g. "2.5% supply" */
  basis: string;
  source: string;
  updatedAt: number;
};

type DsPair = {
  chainId?: string;
  priceUsd?: string;
  liquidity?: { usd?: number };
  marketCap?: number;
  fdv?: number;
  baseToken?: { address?: string };
  quoteToken?: { address?: string; symbol?: string };
};

async function fetchEthUsd(): Promise<number> {
  try {
    const r = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd",
      { signal: AbortSignal.timeout(4000) },
    );
    if (r.ok) {
      const j = (await r.json()) as { ethereum?: { usd?: number } };
      const px = Number(j.ethereum?.usd);
      if (px > 0) return px;
    }
  } catch {
    /* */
  }
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${WETH_RH}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (r.ok) {
      const j = (await r.json()) as { pairs?: { priceUsd?: string; liquidity?: { usd?: number } }[] };
      const best = (j.pairs ?? [])
        .filter((p) => Number(p.priceUsd) > 100)
        .sort((a, b) => Number(b.liquidity?.usd ?? 0) - Number(a.liquidity?.usd ?? 0))[0];
      const px = Number(best?.priceUsd);
      if (px > 0) return px;
    }
  } catch {
    /* */
  }
  return 3500;
}

/** Best RH pair where `addr` is base, prefer highest liq with real USD mark. */
async function fetchDexMark(addr: Address): Promise<{ priceUsd: number; mcapUsd: number; liqUsd: number }> {
  const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addr}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) return { priceUsd: 0, mcapUsd: 0, liqUsd: 0 };
  const j = (await r.json()) as { pairs?: DsPair[] };
  const want = addr.toLowerCase();
  let best = { priceUsd: 0, mcapUsd: 0, liqUsd: 0, score: -1 };
  for (const p of j.pairs ?? []) {
    if ((p.chainId ?? "").toLowerCase() !== "robinhood") continue;
    const base = (p.baseToken?.address ?? "").toLowerCase();
    if (base !== want) continue;
    const liq = Number(p.liquidity?.usd ?? 0);
    const px = Number(p.priceUsd);
    const mcap = Number(p.marketCap ?? p.fdv ?? 0);
    if (!(px > 0) || !(liq > 0)) continue;
    const score = liq;
    if (score > best.score) {
      best = { priceUsd: px, mcapUsd: mcap > 0 ? mcap : 0, liqUsd: liq, score };
    }
  }
  return { priceUsd: best.priceUsd, mcapUsd: best.mcapUsd, liqUsd: best.liqUsd };
}

async function readSupply(addr: Address): Promise<bigint> {
  try {
    return BigInt(
      await client.readContract({
        address: addr,
        abi: supplyAbi,
        functionName: "totalSupply",
      }),
    );
  } catch {
    return 0n;
  }
}

function supplyPctRaise(totalSupply: bigint, bps = RAISE_SUPPLY_BPS): bigint {
  if (totalSupply <= 0n) return 0n;
  return (totalSupply * bps) / 10_000n;
}

/**
 * Live market + suggested raise for a quote kind.
 * IOU/RH: 2.5% of on-chain totalSupply (clamped to ≥10k units).
 * ETH: USD notional ≈ 2.5% of max(IOU,RH) mcap → ETH wei, clamp 0.05–2 ETH.
 */
export async function fetchQuoteMarket(kind: QuoteKind): Promise<QuoteMarket> {
  const updatedAt = Date.now();
  if (kind === "ETH") {
    const [ethUsd, iou, rh] = await Promise.all([
      fetchEthUsd(),
      fetchDexMark(IOU),
      fetchDexMark(ROBINHOODS),
    ]);
    const refMcap = Math.max(iou.mcapUsd, rh.mcapUsd, 0);
    // 2.5% of deeper quote mcap as USD raise target; floor ~$150, cap ~$7.5k
    let usdTarget = refMcap > 0 ? refMcap * 0.025 : 500;
    usdTarget = Math.min(7500, Math.max(150, usdTarget));
    // integer wei: (usd * 1e18) / ethUsd — round to 0.001 ETH for clean targets
    let suggestedRaise = 5n * 10n ** 16n; // 0.05 floor
    if (ethUsd > 0) {
      const weiFloat = (usdTarget / ethUsd) * 1e18;
      const milliEth = BigInt(Math.max(50, Math.min(2000, Math.round(weiFloat / 1e15)))); // 0.001 ETH steps
      suggestedRaise = milliEth * 10n ** 15n;
    }
    return {
      kind: "ETH",
      priceUsd: ethUsd,
      mcapUsd: 0,
      liqUsd: 0,
      totalSupply: 0n,
      suggestedRaise,
      basis: refMcap > 0 ? `~2.5% of ${iou.mcapUsd >= rh.mcapUsd ? "IOU" : "RH"} mcap` : "floor 0.05 ETH",
      source: "coingecko+dexscreener",
      updatedAt,
    };
  }

  const token = kind === "IOU" ? IOU : ROBINHOODS;
  const [supply, mark] = await Promise.all([readSupply(token), fetchDexMark(token)]);
  let suggested = supplyPctRaise(supply);
  const minUnits = 10_000n * 10n ** 18n; // never below 10k whole tokens
  if (suggested < minUnits) suggested = minUnits;
  // if supply read fails, fall back to defaultRequiredRaise then try mcap math
  if (supply <= 0n) {
    if (mark.priceUsd > 0 && mark.mcapUsd > 0) {
      const tokens = (mark.mcapUsd * 0.025) / mark.priceUsd;
      const whole = Math.max(10_000, Math.floor(tokens));
      suggested = BigInt(whole) * 10n ** 18n;
    } else {
      suggested = defaultRequiredRaise(kind);
    }
  }

  const mcapFromSupply =
    supply > 0n && mark.priceUsd > 0
      ? Number(formatEther(supply)) * mark.priceUsd
      : mark.mcapUsd;

  return {
    kind,
    priceUsd: mark.priceUsd,
    mcapUsd: mcapFromSupply || mark.mcapUsd,
    liqUsd: mark.liqUsd,
    totalSupply: supply,
    suggestedRaise: suggested,
    basis: "2.5% supply",
    source: supply > 0n ? "onchain+dexscreener" : "dexscreener",
    updatedAt,
  };
}

/** One-shot strip for all three quotes (create form). */
export async function fetchAllQuoteMarkets(): Promise<Record<QuoteKind, QuoteMarket>> {
  const [IOU_m, RH_m, ETH_m] = await Promise.all([
    fetchQuoteMarket("IOU"),
    fetchQuoteMarket("ROBINHOODS"),
    fetchQuoteMarket("ETH"),
  ]);
  return { IOU: IOU_m, ROBINHOODS: RH_m, ETH: ETH_m };
}

export function formatMarketLine(m: QuoteMarket): string {
  const px =
    m.priceUsd >= 1
      ? `$${m.priceUsd.toFixed(2)}`
      : m.priceUsd > 0
        ? `$${m.priceUsd.toPrecision(3)}`
        : "—";
  const mcap =
    m.mcapUsd >= 1_000_000
      ? `$${(m.mcapUsd / 1e6).toFixed(2)}M`
      : m.mcapUsd >= 1_000
        ? `$${(m.mcapUsd / 1e3).toFixed(1)}k`
        : m.mcapUsd > 0
          ? `$${m.mcapUsd.toFixed(0)}`
          : "—";
  const raise = fmtQuote(m.suggestedRaise);
  if (m.kind === "ETH") {
    return `ETH ${px} · raise ${raise} ETH (${m.basis})`;
  }
  const liq =
    m.liqUsd >= 1000 ? `$${(m.liqUsd / 1e3).toFixed(1)}k liq` : m.liqUsd > 0 ? `$${m.liqUsd.toFixed(0)} liq` : "";
  return `${m.kind} ${px} · mcap ${mcap}${liq ? ` · ${liq}` : ""} · raise ${raise} (${m.basis})`;
}
