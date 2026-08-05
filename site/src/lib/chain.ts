import {
  createPublicClient,
  defineChain,
  http,
  parseAbi,
  parseAbiItem,
  zeroAddress,
  type AbiEvent,
  type Address,
} from "viem";
import type { BoardSnapshot, CurrencyBoard, FeeTotalsUsd, MiniGame, PoolRef } from "./types";

/* ---- holdsum — anon deploy (15/10/5, setBurnToken, protocol→IOU→0xdead) ---- */
export const HOOK: Address = "0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054";
export const FACTORY: Address = "0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9";
export const BURN_ROUTER: Address = "0xd79397EAc065dc291c8d146564dA2dEa6A534587";
export const POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
/** Protocol route mint (burnToken) — operator swaps then xfers to 0xdead. Live: IOU. */
export const BURN_TOKEN: Address = "0xf391999FACbEE613D4024191Dd31060540BF0bEd";
export const SWAP_ROUTER: Address = "0x1EeFD34222db4d85b660c6C876526337BE293160";
export const DONATE_ROUTER: Address = "0x3658f352D2822c11EAb921A62DFdf4EFf0D94478";
/** Multi-hop flash: quote→mint→quote; ETH bridge when quote ≠ native. */
export const FLASH_ROUTER: Address = "0x3d140ac51367A1dd7fAa2b1c3b552ced2D9D3E58";
/** Legacy ETH-only flash router (SprayBatch still points here). */
export const FLASH_ROUTER_LEGACY: Address = "0x39718fe6340b8531b955847C4585a42ec8545B1D";
/** PoolModifyLiquidityTest — used for single-sided seeds (SeedJackpotLiquidity). */
export const LIQ_ROUTER: Address = "0xeb0C3C403A64069659D3Ee39a6fC538351a8c456";
export const ONE_TX_LAUNCHER: Address = "0x9198023D8615801ee38268f1628070E4e9806b70";
/** Multi-target spray: ETH→quote→flash in/out→ETH. Wired to multi-hop FLASH_ROUTER. */
export const SPRAY_BATCH: Address = "0xd84a10f9ce27fa9020113bd25ac49c736bc454a4";
/** Hook CREATE2 deploy block (Blockscout creation). */
export const DEPLOY_BLOCK = 27211579n;
export const HOOK_FEE_PPM = 10_000;
export const ROUND_DURATION_S = 3600;

/** Seed pool ETH/CASHCAT on this hook — always show even if log scan is thin. */
const SEED_POOL_ID = "0x9ad575c96becf673af9f808abd07a5997794c6bfc35413cd6df350290109d4e7" as const;

/** Parallel eth_getLogs workers when we must chunk. */
const LOG_CONCURRENCY = 12;
/** Start big — sparse hook events usually fit one query; only split on 10k limit. */
const LOG_BLOCK_CHUNK = 250_000n;
/** Fee volume: last ~3 days of RH blocks (~2s/block → ~130k/day). */
const FEE_LOOKBACK_BLOCKS = 400_000n;
/** Bump when fee pricing or board shape changes so session cache cannot serve stale marks. */
const CACHE_KEY = "holdsum.board.v9";
const CACHE_TTL_MS = 60_000;

/** Alchemy RH mainnet (preferred). Override with VITE_RPC_URL at build time. */
export const RPC_URL =
  (import.meta.env.VITE_RPC_URL as string | undefined)?.trim() ||
  "https://robinhood-mainnet.g.alchemy.com/v2/alch_-mFTJApAN8X4XgA_lVN8m";

export const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
});

export const client = createPublicClient({
  chain: robinhood,
  transport: http(RPC_URL, { batch: true, retryCount: 2 }),
});

const hookAbi = parseAbi([
  "function swapGames(address) view returns (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore)",
  "function donationGames(address) view returns (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore)",
  "function swapReceivers(address) view returns (address)",
  "function donationReceivers(address) view returns (address)",
]);

const initializeEvent = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
);
// On-chain: amount, creator, protocol, dev, swap crown, donation crown
const feeCollectedEvent = parseAbiItem(
  "event FeeCollected(address indexed currency, address indexed player, address indexed creator, uint256 amount, uint256 creatorShare, uint256 protocolShare, uint256 devShare, uint256 swapShare, uint256 donationShare)",
);
const swapReceiverChangedEvent = parseAbiItem(
  "event SwapReceiverChanged(address indexed currency, uint64 indexed round, address indexed receiver, uint256 bootstrapCredit)",
);
const donationReceiverChangedEvent = parseAbiItem(
  "event DonationReceiverChanged(address indexed currency, uint64 indexed round, address indexed receiver, uint256 bootstrapCredit)",
);
const poolCreatorRegisteredEvent = parseAbiItem(
  "event PoolCreatorRegistered(bytes32 indexed poolId, address indexed creator)",
);

const erc20Abi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

interface TokenMeta {
  symbol: string;
  decimals: number;
}

const tokenCache = new Map<string, TokenMeta>();

function isLogLimitError(e: unknown): boolean {
  const msg = String(
    (e as { shortMessage?: string; message?: string })?.shortMessage
      ?? (e as { message?: string })?.message
      ?? e,
  );
  return /exceeds limit of 10000|query returned more than|log response size exceeded|range is too large/i.test(
    msg,
  );
}

async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

/**
 * Prefer a single eth_getLogs (fast). Only on 10k-limit errors: parallel block chunks.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getLogsSmart(params: {
  address: Address | Address[];
  event: AbiEvent;
  fromBlock: bigint;
  toBlock: bigint;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
}): Promise<any[]> {
  const { fromBlock, toBlock } = params;
  if (fromBlock > toBlock) return [];

  try {
    return await client.getLogs({
      address: params.address,
      event: params.event,
      args: params.args,
      fromBlock,
      toBlock,
    });
  } catch (e) {
    if (!isLogLimitError(e)) throw e;
  }

  // Build ranges then fetch in parallel batches
  const ranges: { from: bigint; to: bigint }[] = [];
  let step = LOG_BLOCK_CHUNK;
  let cursor = fromBlock;
  while (cursor <= toBlock) {
    const to = cursor + step - 1n > toBlock ? toBlock : cursor + step - 1n;
    ranges.push({ from: cursor, to });
    cursor = to + 1n;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parts = await mapPool(ranges, LOG_CONCURRENCY, async ({ from, to }) => {
    let s = to - from + 1n;
    for (;;) {
      try {
        return await client.getLogs({
          address: params.address,
          event: params.event,
          args: params.args,
          fromBlock: from,
          toBlock: from + s - 1n > to ? to : from + s - 1n,
        });
      } catch (e) {
        if (isLogLimitError(e) && s > 1_000n) {
          // split this range recursively via smaller sequential halves
          const mid = from + (to - from) / 2n;
          const [a, b] = await Promise.all([
            getLogsSmart({ ...params, fromBlock: from, toBlock: mid }),
            getLogsSmart({ ...params, fromBlock: mid + 1n, toBlock: to }),
          ]);
          return [...a, ...b];
        }
        throw e;
      }
    }
  });

  return parts.flat();
}

async function tokenMeta(addr: Address): Promise<TokenMeta> {
  if (addr === zeroAddress) return { symbol: "ETH", decimals: 18 };
  const hit = tokenCache.get(addr);
  if (hit) return hit;
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address: addr, abi: erc20Abi, functionName: "symbol" }).catch(() => addr.slice(0, 8)),
    client.readContract({ address: addr, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
  ]);
  const meta = { symbol, decimals: Number(decimals) };
  tokenCache.set(addr, meta);
  return meta;
}

function toGame(
  kind: MiniGame["kind"],
  raw: readonly [bigint, bigint, bigint, Address, bigint],
  receiver: Address,
  decimals: number,
  streamedRaw = 0n,
): MiniGame {
  const [round, deadline, , leader, highScore] = raw;
  return {
    kind,
    round: Number(round),
    deadline: Number(deadline) * 1000,
    leader: leader === zeroAddress ? null : leader,
    highScore: Number(highScore) / 10 ** decimals,
    incumbent: receiver === zeroAddress ? null : receiver,
    streamed: Number(streamedRaw) / 10 ** decimals,
  };
}

/** ETH/USD — CoinGecko simple price, 60s cache. */
let ethUsdCache: { at: number; px: number } | null = null;
async function fetchEthUsd(): Promise<number> {
  if (ethUsdCache && Date.now() - ethUsdCache.at < 60_000) return ethUsdCache.px;
  try {
    const res = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd",
      { signal: AbortSignal.timeout(4000) },
    );
    if (!res.ok) throw new Error("cg");
    const j = (await res.json()) as { ethereum?: { usd?: number } };
    const px = Number(j.ethereum?.usd);
    if (px > 0) {
      ethUsdCache = { at: Date.now(), px };
      return px;
    }
  } catch {
    /* fall through */
  }
  // last resort — better than $0 for ETH fee display
  return ethUsdCache?.px ?? 3500;
}

/**
 * Token quotes for fee accounting — mid price + executable depth.
 *
 * RH Dexscreener is full of 1:1 dust (tornadoes/MSFT, tornadoes/WETH @ priceNative≈1).
 * We only price vs ETH/WETH or USD stables with real liq, then **exit-adjust**:
 *   realized ≈ mid × L / (L + mid)
 * so $2.8k mid on a $0.81 book marks ~$0.81, not fantasy rent money.
 */
type TokenQuote = { px: number; liqUsd: number };
const tokenQuoteCache = new Map<string, { at: number; q: TokenQuote }>();
const ETH_QUOTE = /^(WETH|ETH)$/i;
const STABLE_QUOTE = /^(USDG|USDC|USDT|DAI|USDB)$/i;
/** RH wrapped ETH — price as ETH/USD, never via junk pairs. */
const WETH_RH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
/** Native / WETH treated as deep books for fee marks. */
const DEEP_LIQ = Number.POSITIVE_INFINITY;

/**
 * Constant-product style exit for a *single* claim size against book depth L:
 *   realized ≈ mid × L / (L + mid)
 * If mid << L → ≈ mid. If mid >> L → ≈ L.
 * Deep (∞) → full mid. No depth but mid exists → conservative haircut (not $0).
 */
function exitUsd(midUsd: number, liqUsd: number): number {
  if (!(midUsd > 0) || !Number.isFinite(midUsd)) return 0;
  if (!Number.isFinite(liqUsd)) return midUsd; // deep (ETH/WETH)
  if (!(liqUsd > 0)) return midUsd * 0.35; // priced but no DS depth — don't zero the board
  return (midUsd * liqUsd) / (liqUsd + midUsd);
}

/** Batch mid prices from /api/prices (Birdeye). Liq filled later via Dexscreener. */
async function hydrateMidsFromBirdeye(addrs: string[]): Promise<void> {
  const need = [
    ...new Set(
      addrs
        .map((a) => a.toLowerCase())
        .filter((a) => a !== zeroAddress && a !== WETH_RH)
        .filter((a) => {
          const hit = tokenQuoteCache.get(a);
          return !(hit && hit.q.px > 0 && Date.now() - hit.at < 45_000);
        }),
    ),
  ];
  if (need.length === 0) return;
  try {
    for (let i = 0; i < need.length; i += 40) {
      const chunk = need.slice(i, i + 40);
      const res = await fetch(`/api/prices?addresses=${chunk.join(",")}`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const j = (await res.json()) as {
        prices?: Record<string, number | { px?: number; liq?: number }>;
      };
      for (const [k, v] of Object.entries(j.prices ?? {})) {
        const key = k.toLowerCase();
        const prev = tokenQuoteCache.get(key)?.q ?? { px: 0, liqUsd: 0 };
        let px = 0;
        let liqUsd = prev.liqUsd;
        if (typeof v === "number") px = v;
        else if (v && typeof v === "object") {
          px = Number(v.px);
          if (Number(v.liq) > 0) liqUsd = Number(v.liq);
        }
        if (Number.isFinite(px) && px > 0 && px < 1e7) {
          tokenQuoteCache.set(key, { at: Date.now(), q: { px, liqUsd } });
        }
      }
    }
  } catch {
    /* DS fallback */
  }
}

/** Best numeraire pair on Dexscreener: mid + real liq (not junk stocks). */
async function fetchQuoteDexscreener(addr: Address, ethUsd: number): Promise<TokenQuote> {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addr}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error("ds");
    const j = (await res.json()) as {
      pairs?: {
        priceUsd?: string;
        priceNative?: string;
        chainId?: string;
        liquidity?: { usd?: number };
        quoteToken?: { symbol?: string; address?: string };
        baseToken?: { symbol?: string; address?: string };
      }[];
    };

    type Cand = { px: number; liq: number; score: number };
    const cands: Cand[] = [];
    for (const p of j.pairs ?? []) {
      const qSym = p.quoteToken?.symbol ?? "";
      const qAddr = (p.quoteToken?.address ?? "").toLowerCase();
      const liq = Number(p.liquidity?.usd ?? 0);
      const native = Number(p.priceNative);
      const usd = Number(p.priceUsd);
      let px = 0;

      const quoteIsEth =
        ETH_QUOTE.test(qSym) || qAddr === WETH_RH || qAddr === zeroAddress.toLowerCase();
      const quoteIsStable = STABLE_QUOTE.test(qSym);

      if (quoteIsEth) {
        // Fake 1:1 seeds (tornadoes/WETH @ priceNative≈1) — not a real quote.
        // Only skip near-parity junk; do NOT skip normal ETH prices (0.05–50 was wrong).
        if (!(liq > 0)) continue;
        if (Number.isFinite(native) && native > 0.5 && native < 2) continue;
        if (native > 0 && ethUsd > 0) px = native * ethUsd;
        else if (usd > 0 && usd < ethUsd * 50) px = usd; // allow normal USD marks
      } else if (quoteIsStable) {
        if (!(liq > 0)) continue;
        if (!(usd > 0 && usd < 1e5)) continue;
        px = usd;
      } else {
        continue;
      }
      if (!(px > 0) || !Number.isFinite(px) || px > 1e6) continue;
      const rh = /robinhood/i.test(p.chainId ?? "") ? 1.25 : 1;
      cands.push({ px, liq, score: liq * rh });
    }
    cands.sort((a, b) => b.score - a.score);
    const best = cands[0];
    return best ? { px: best.px, liqUsd: best.liq } : { px: 0, liqUsd: 0 };
  } catch {
    return { px: 0, liqUsd: 0 };
  }
}

/** Mid + depth for a fee currency. Prefer Birdeye mid, always take DS depth when available. */
async function fetchTokenQuote(addr: Address, ethUsd: number): Promise<TokenQuote> {
  const key = addr.toLowerCase();
  if (key === zeroAddress || key === WETH_RH) return { px: ethUsd, liqUsd: DEEP_LIQ };

  const hit = tokenQuoteCache.get(key);
  if (hit && Date.now() - hit.at < 120_000 && hit.q.px > 0 && hit.q.liqUsd > 0) {
    return hit.q;
  }

  if (!hit || !(hit.q.px > 0)) {
    await hydrateMidsFromBirdeye([key]);
  }

  const ds = await fetchQuoteDexscreener(addr, ethUsd);
  const be = tokenQuoteCache.get(key)?.q;
  const px = be && be.px > 0 ? be.px : ds.px;
  // Depth from real numeraire pool (DS). Birdeye liq is often nonsense ($0.02) on RH.
  const liqUsd = ds.liqUsd > 0 ? ds.liqUsd : be?.liqUsd && be.liqUsd > 0 ? be.liqUsd : 0;
  const q: TokenQuote = { px, liqUsd };
  tokenQuoteCache.set(key, { at: Date.now(), q });
  return q;
}

interface RawPool {
  counter: Address;
  poolId: string;
  currency0: Address;
  currency1: Address;
  tickSpacing: number;
}

function loadCache(): BoardSnapshot | null {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const { at, snap } = JSON.parse(raw) as { at: number; snap: BoardSnapshot };
    if (Date.now() - at > CACHE_TTL_MS) return null;
    return snap;
  } catch {
    return null;
  }
}

function saveCache(snap: BoardSnapshot) {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), snap }));
  } catch {
    /* ignore quota */
  }
}

/**
 * Fast board load:
 * 1) session cache (60s)
 * 2) one getLogs for PoolCreatorRegistered (sparse; rarely needs chunking)
 * 3) parallel Initialize-by-id (indexed)
 * 4) recent FeeCollected only (not full history)
 * 5) multicall-ish parallel game reads
 */
/**
 * @param opts.bypassCache — polls should pass true so we don't bounce
 *   cache→fresh and reshuffle the board every interval.
 */
export async function fetchSnapshot(opts?: { bypassCache?: boolean }): Promise<BoardSnapshot> {
  if (!opts?.bypassCache && typeof sessionStorage !== "undefined") {
    const cached = loadCache();
    if (cached) {
      // first paint only: warm cache in background without fighting the UI
      void fetchSnapshotFresh().then(saveCache).catch(() => {});
      return cached;
    }
  }
  const snap = await fetchSnapshotFresh();
  if (typeof sessionStorage !== "undefined") saveCache(snap);
  return snap;
}

async function fetchSnapshotFresh(): Promise<BoardSnapshot> {
  const now = Date.now();
  const latest = await client.getBlockNumber();

  const registered = await getLogsSmart({
    address: HOOK,
    event: poolCreatorRegisteredEvent,
    fromBlock: DEPLOY_BLOCK,
    toBlock: latest,
  });

  const poolIds = [
    ...new Set(
      [
        ...registered
          .map((l) => l.args?.poolId as `0x${string}` | undefined)
          .filter((id): id is `0x${string}` => typeof id === "string" && id.length === 66),
        SEED_POOL_ID,
      ],
    ),
  ];

  // Parallel resolve pool keys (id is indexed → usually 1 log, full range OK)
  const initResults = await mapPool(poolIds, LOG_CONCURRENCY, async (poolId) => {
    try {
      const logs = await client.getLogs({
        address: POOL_MANAGER,
        event: initializeEvent,
        args: { id: poolId },
        fromBlock: DEPLOY_BLOCK,
        toBlock: latest,
      });
      return logs[0] ?? null;
    } catch (e) {
      if (!isLogLimitError(e)) throw e;
      const logs = await getLogsSmart({
        address: POOL_MANAGER,
        event: initializeEvent,
        fromBlock: DEPLOY_BLOCK,
        toBlock: latest,
        args: { id: poolId },
      });
      return logs[0] ?? null;
    }
  });

  const hookPools = initResults.filter(
    (l) => !!l && l.args?.hooks?.toLowerCase() === HOOK.toLowerCase(),
  );

  // Seed fallback if logs empty but we know the pool
  if (hookPools.length === 0) {
    hookPools.push({
      args: {
        id: SEED_POOL_ID,
        currency0: zeroAddress,
        currency1: BURN_TOKEN,
        tickSpacing: 60,
        hooks: HOOK,
      },
    } as (typeof initResults)[0]);
  }

  const byCurrency = new Map<Address, RawPool[]>();
  for (const l of hookPools) {
    if (!l?.args?.currency0 || !l.args.currency1 || !l.args.id) continue;
    const c0 = l.args.currency0 as Address;
    const c1 = l.args.currency1 as Address;
    const poolId = l.args.id as string;
    const tickSpacing = Number(l.args.tickSpacing ?? 60);
    const base = { poolId, currency0: c0, currency1: c1, tickSpacing };
    byCurrency.set(c0, [...(byCurrency.get(c0) ?? []), { ...base, counter: c1 }]);
    byCurrency.set(c1, [...(byCurrency.get(c1) ?? []), { ...base, counter: c0 }]);
  }

  // Fee volume + crown attribution: recent window
  const feeFrom = latest > FEE_LOOKBACK_BLOCKS ? latest - FEE_LOOKBACK_BLOCKS : DEPLOY_BLOCK;
  const feeByCurrency = new Map<string, bigint>();
  // currency → list of {block, amount, creator, protocol+dev, swapShare, donationShare}
  type FeeRow = {
    block: bigint;
    currency: Address;
    amount: bigint;
    creator: Address;
    creatorShare: bigint;
    protocolShare: bigint;
    swapShare: bigint;
    donationShare: bigint;
  };
  const feeRows: FeeRow[] = [];
  // currency → sorted receiver timeline (block, receiver)
  const swapRecvTl = new Map<string, { block: bigint; receiver: Address }[]>();
  const donRecvTl = new Map<string, { block: bigint; receiver: Address }[]>();

  try {
    const [feeLogs, swapRecvLogs, donRecvLogs] = await Promise.all([
      getLogsSmart({
        address: HOOK,
        event: feeCollectedEvent,
        fromBlock: feeFrom,
        toBlock: latest,
      }),
      getLogsSmart({
        address: HOOK,
        event: swapReceiverChangedEvent,
        fromBlock: feeFrom,
        toBlock: latest,
      }),
      getLogsSmart({
        address: HOOK,
        event: donationReceiverChangedEvent,
        fromBlock: feeFrom,
        toBlock: latest,
      }),
    ]);

    for (const l of swapRecvLogs) {
      const c = (l.args?.currency as Address | undefined)?.toLowerCase();
      const r = l.args?.receiver as Address | undefined;
      if (!c || !r) continue;
      const arr = swapRecvTl.get(c) ?? [];
      arr.push({ block: l.blockNumber ?? 0n, receiver: r });
      swapRecvTl.set(c, arr);
    }
    for (const l of donRecvLogs) {
      const c = (l.args?.currency as Address | undefined)?.toLowerCase();
      const r = l.args?.receiver as Address | undefined;
      if (!c || !r) continue;
      const arr = donRecvTl.get(c) ?? [];
      arr.push({ block: l.blockNumber ?? 0n, receiver: r });
      donRecvTl.set(c, arr);
    }
    for (const arr of swapRecvTl.values()) arr.sort((a, b) => (a.block < b.block ? -1 : 1));
    for (const arr of donRecvTl.values()) arr.sort((a, b) => (a.block < b.block ? -1 : 1));

    for (const l of feeLogs) {
      const c = l.args?.currency as Address | undefined;
      if (!c) continue;
      const key = c.toLowerCase();
      const amount = (l.args?.amount as bigint | undefined) ?? 0n;
      feeByCurrency.set(key, (feeByCurrency.get(key) ?? 0n) + amount);
      feeRows.push({
        block: l.blockNumber ?? 0n,
        currency: c,
        amount,
        creator: (l.args?.creator as Address) ?? zeroAddress,
        creatorShare: (l.args?.creatorShare as bigint | undefined) ?? 0n,
        protocolShare:
          ((l.args?.protocolShare as bigint | undefined) ?? 0n) +
          ((l.args?.devShare as bigint | undefined) ?? 0n),
        swapShare: (l.args?.swapShare as bigint | undefined) ?? 0n,
        donationShare: (l.args?.donationShare as bigint | undefined) ?? 0n,
      });
    }
  } catch {
    /* volume optional */
  }

  function receiverAt(
    tl: Map<string, { block: bigint; receiver: Address }[]>,
    currency: string,
    block: bigint,
    fallback: Address,
  ): Address {
    const arr = tl.get(currency);
    if (!arr || arr.length === 0) return fallback;
    let rec = fallback;
    for (const e of arr) {
      if (e.block <= block) rec = e.receiver;
      else break;
    }
    return rec === zeroAddress ? fallback : rec;
  }

  // Current receivers (fallback when no Change event in window)
  const swapRecvNow = new Map<string, Address>();
  const donRecvNow = new Map<string, Address>();

  const currencies: CurrencyBoard[] = await Promise.all(
    [...byCurrency.entries()].map(async ([addr, poolRefs]) => {
      const [meta, swapRaw, donationRaw, swapRecv, donationRecv] = await Promise.all([
        tokenMeta(addr),
        client.readContract({ address: HOOK, abi: hookAbi, functionName: "swapGames", args: [addr] }),
        client.readContract({ address: HOOK, abi: hookAbi, functionName: "donationGames", args: [addr] }),
        client.readContract({ address: HOOK, abi: hookAbi, functionName: "swapReceivers", args: [addr] }),
        client.readContract({ address: HOOK, abi: hookAbi, functionName: "donationReceivers", args: [addr] }),
      ]);
      const ck = addr.toLowerCase();
      swapRecvNow.set(ck, swapRecv);
      donRecvNow.set(ck, donationRecv);

      // stream volume to current crowns in lookback (token units)
      let swapStreamed = 0n;
      let donStreamed = 0n;
      for (const row of feeRows) {
        if (row.currency.toLowerCase() !== ck) continue;
        const sr = receiverAt(swapRecvTl, ck, row.block, swapRecv);
        const dr = receiverAt(donRecvTl, ck, row.block, donationRecv);
        if (sr.toLowerCase() === swapRecv.toLowerCase() && swapRecv !== zeroAddress) {
          swapStreamed += row.swapShare;
        }
        if (dr.toLowerCase() === donationRecv.toLowerCase() && donationRecv !== zeroAddress) {
          donStreamed += row.donationShare;
        }
      }

      const pools: PoolRef[] = await Promise.all(
        poolRefs.map(async (p) => ({
          poolId: p.poolId,
          label: `${meta.symbol}/${(await tokenMeta(p.counter)).symbol}`,
          counterCurrency: p.counter,
          depth: 0,
          currency0: p.currency0,
          currency1: p.currency1,
          tickSpacing: p.tickSpacing,
        })),
      );
      return {
        address: addr,
        symbol: meta.symbol,
        decimals: meta.decimals,
        swap: toGame("swap", swapRaw, swapRecv, meta.decimals, swapStreamed),
        donation: toGame("donation", donationRaw, donationRecv, meta.decimals, donStreamed),
        pools,
        feeVolume: Number(feeByCurrency.get(ck) ?? 0n) / 10 ** meta.decimals,
      };
    }),
  );

  // Price currencies → exit-adjusted USD by unique earner
  const ethUsd = await fetchEthUsd();
  const feeCurrencies = [...new Set(feeRows.map((r) => r.currency.toLowerCase()))];
  const quoteByCur = new Map<string, TokenQuote>();
  quoteByCur.set(zeroAddress, { px: ethUsd, liqUsd: DEEP_LIQ });
  quoteByCur.set(WETH_RH, { px: ethUsd, liqUsd: DEEP_LIQ });
  await hydrateMidsFromBirdeye(feeCurrencies);
  await Promise.all(
    feeCurrencies.map(async (ck) => {
      if (ck === zeroAddress || ck === WETH_RH) return;
      quoteByCur.set(ck, await fetchTokenQuote(ck as Address, ethUsd));
    }),
  );

  function decOf(ck: string): number {
    if (ck === zeroAddress) return 18;
    return currencies.find((c) => c.address.toLowerCase() === ck)?.decimals ?? 18;
  }

  /** Mid mark (no impact). */
  function midUsd(currency: Address, raw: bigint): number {
    const ck = currency.toLowerCase();
    const px = quoteByCur.get(ck)?.px ?? 0;
    if (!(px > 0) || raw === 0n) return 0;
    return (Number(raw) / 10 ** decOf(ck)) * px;
  }

  /**
   * Exit-adjusted USD for one credit size against the full book L.
   * Do NOT share one factor across the whole currency pile (that crushed fees:
   * sum(mids) ≫ L → factor ≈ 0 for every earner).
   * Per-claim: small credits mark near mid; only oversized single claims haircut to L.
   */
  function toUsd(currency: Address, raw: bigint): number {
    const ck = currency.toLowerCase();
    const mid = midUsd(currency, raw);
    if (!(mid > 0)) return 0;
    const liq = quoteByCur.get(ck)?.liqUsd ?? 0;
    return exitUsd(mid, liq);
  }

  // unique earner → shares (exit-adjusted)
  const earnerMap = new Map<string, { crownUsd: number; creatorUsd: number }>();
  let totalUsd = 0;
  let crownUsd = 0;
  let creatorUsd = 0;
  let protocolUsd = 0;

  for (const row of feeRows) {
    const ck = row.currency.toLowerCase();
    totalUsd += toUsd(row.currency, row.amount);
    protocolUsd += toUsd(row.currency, row.protocolShare);
    const cUsd = toUsd(row.currency, row.creatorShare);
    creatorUsd += cUsd;
    if (row.creator !== zeroAddress && cUsd > 0) {
      const k = row.creator.toLowerCase();
      const e = earnerMap.get(k) ?? { crownUsd: 0, creatorUsd: 0 };
      e.creatorUsd += cUsd;
      earnerMap.set(k, e);
    }

    const swapRecv = receiverAt(
      swapRecvTl,
      ck,
      row.block,
      swapRecvNow.get(ck) ?? zeroAddress,
    );
    const donRecv = receiverAt(
      donRecvTl,
      ck,
      row.block,
      donRecvNow.get(ck) ?? zeroAddress,
    );
    const sUsd = toUsd(row.currency, row.swapShare);
    const dUsd = toUsd(row.currency, row.donationShare);
    crownUsd += sUsd + dUsd;
    if (swapRecv !== zeroAddress && sUsd > 0) {
      const k = swapRecv.toLowerCase();
      const e = earnerMap.get(k) ?? { crownUsd: 0, creatorUsd: 0 };
      e.crownUsd += sUsd;
      earnerMap.set(k, e);
    }
    if (donRecv !== zeroAddress && dUsd > 0) {
      const k = donRecv.toLowerCase();
      const e = earnerMap.get(k) ?? { crownUsd: 0, creatorUsd: 0 };
      e.crownUsd += dUsd;
      earnerMap.set(k, e);
    }
  }

  const byEarner = [...earnerMap.entries()]
    .map(([address, v]) => ({
      address,
      crownUsd: v.crownUsd,
      creatorUsd: v.creatorUsd,
      totalUsd: v.crownUsd + v.creatorUsd,
    }))
    .filter((e) => e.totalUsd > 0.0001)
    .sort((a, b) => b.totalUsd - a.totalUsd);

  const fees: FeeTotalsUsd = {
    totalUsd,
    crownUsd,
    creatorUsd,
    protocolUsd,
    ethUsd,
    events: feeRows.length,
    byEarner,
  };

  return { status: "live", currencies, at: now, fees };
}
