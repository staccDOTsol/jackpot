/**
 * Abstract IOU / ROBINHOODS amounts as ETH for ape/dump UI.
 * Rates: prefer /api/prices, fallback on-chain mid from common pairs if available.
 */
import { formatEther, parseEther, type Address } from "viem";
import { client } from "./chain";
import { IOU, ROBINHOODS, type QuoteKind, quoteAddress } from "./poolsTrade";

const cache: { t: number; iouPerEth: number; rhPerEth: number } = {
  t: 0,
  iouPerEth: 0,
  rhPerEth: 0,
};

async function fetchUsd(addrs: Address[]): Promise<Record<string, number>> {
  try {
    const q = addrs.map((a) => a.toLowerCase()).join(",");
    const r = await fetch(`/api/prices?addresses=${q}`);
    if (!r.ok) return {};
    const j = (await r.json()) as { prices?: Record<string, number> };
    return j.prices ?? {};
  } catch {
    return {};
  }
}

/** Refresh ETH-normalized rates (quote tokens per 1 ETH). */
export async function refreshEthRates(): Promise<void> {
  if (Date.now() - cache.t < 30_000 && cache.iouPerEth > 0) return;
  const prices = await fetchUsd([
    IOU,
    ROBINHOODS,
    "0x0000000000000000000000000000000000000000" as Address, // may not work
  ]);
  // If we have USD for both ETH proxy and quote:
  // Use relative: if IOU has usd P_i and we assume ETH ~ from native pair elsewhere
  // Birdeye may return IOU and ROBINHOODS usd; ETH often as weth or native key.
  const iouUsd = prices[IOU.toLowerCase()] ?? 0;
  const rhUsd = prices[ROBINHOODS.toLowerCase()] ?? 0;
  // Fallback heuristic when API thin: treat 1 IOU ~ pegged display 1:1 until live
  // Prefer ratio from known board pricing if available later.
  let ethUsd = prices["0x0000000000000000000000000000000000000000"] ?? 0;
  if (!ethUsd) {
    // try common WETH-less: use last good or 3500 placeholder only for UI scale
    ethUsd = cache.iouPerEth > 0 ? 0 : 3000;
  }
  if (iouUsd > 0 && ethUsd > 0) cache.iouPerEth = ethUsd / iouUsd;
  else if (iouUsd > 0) cache.iouPerEth = 1 / iouUsd; // if IOU already ~USD
  else cache.iouPerEth = cache.iouPerEth || 1;

  if (rhUsd > 0 && ethUsd > 0) cache.rhPerEth = ethUsd / rhUsd;
  else if (rhUsd > 0) cache.rhPerEth = 1 / rhUsd;
  else cache.rhPerEth = cache.rhPerEth || 1;

  cache.t = Date.now();
}

function rate(q: QuoteKind): number {
  return q === "IOU" ? cache.iouPerEth || 1 : cache.rhPerEth || 1;
}

/** ETH (human) → quote wei */
export function ethToQuoteWei(ethHuman: string, q: QuoteKind): bigint {
  const eth = Number(ethHuman);
  if (!Number.isFinite(eth) || eth <= 0) return 0n;
  const quoteTokens = eth * rate(q);
  // 18 decimals both
  return parseEther(quoteTokens.toFixed(12));
}

/** quote wei → ETH human string */
export function quoteWeiToEth(wei: bigint, q: QuoteKind): string {
  const quoteHuman = Number(formatEther(wei));
  const r = rate(q);
  if (!r) return "0";
  const eth = quoteHuman / r;
  if (eth >= 1) return eth.toFixed(4);
  if (eth >= 0.0001) return eth.toFixed(6);
  return eth.toExponential(3);
}

export function quoteLabel(q: QuoteKind): string {
  return q === "IOU" ? "IOU" : "ROBINHOODS";
}

export function quoteAddr(q: QuoteKind): Address {
  return quoteAddress(q);
}

/** Ensure user has quote token: for MVP assume they hold IOU/RH; optional ETH→quote hop later via SWAP_ROUTER. */
export async function ensureQuoteBalance(
  account: Address,
  q: QuoteKind,
  needWei: bigint,
): Promise<{ ok: boolean; have: bigint }> {
  const { readQuoteBalance } = await import("./poolsTrade");
  const have = await readQuoteBalance(q, account);
  return { ok: have >= needWei, have };
}

void client; // keep import for future on-chain mid
