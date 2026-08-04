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
import type { BoardSnapshot, CurrencyBoard, MiniGame, PoolRef } from "./types";

/* ---- holdsum — anon deploy (15/10/5, setBurnToken, dead sink) ---- */
export const HOOK: Address = "0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054";
export const FACTORY: Address = "0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9";
export const BURN_ROUTER: Address = "0xd79397EAc065dc291c8d146564dA2dEa6A534587";
export const POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
/** Protocol sink mint (burnToken) — operator swaps then xfers to 0xdead. */
export const BURN_TOKEN: Address = "0x4F38B1C247AA145A146313378d1E2a79168e6A47";
export const SWAP_ROUTER: Address = "0x1EeFD34222db4d85b660c6C876526337BE293160";
export const DONATE_ROUTER: Address = "0x3658f352D2822c11EAb921A62DFdf4EFf0D94478";
export const FLASH_ROUTER: Address = "0x39718fe6340b8531b955847C4585a42ec8545B1D";
/** PoolModifyLiquidityTest — used for single-sided seeds (SeedJackpotLiquidity). */
export const LIQ_ROUTER: Address = "0xeb0C3C403A64069659D3Ee39a6fC538351a8c456";
export const ONE_TX_LAUNCHER: Address = "0x9198023D8615801ee38268f1628070E4e9806b70";
/** Multi-target spray: 1 ETH payment for flash/donate; 1 max-approve for dump. */
export const SPRAY_BATCH: Address = "0xA74013c153f2C6a606D34faed81f1FEd54B58ad2";
/** Hook CREATE2 deploy block (Blockscout creation). */
export const DEPLOY_BLOCK = 27211579n;
export const HOOK_FEE_PPM = 10_000;
export const ROUND_DURATION_S = 3600;

/** Seed pool ETH/SINK on this hook — always show even if log scan is thin. */
const SEED_POOL_ID = "0x519e3053d9902400c6111fc5268be1839ef02e9611da9a70b67bd65c8b7567ae" as const;

/** Parallel eth_getLogs workers when we must chunk. */
const LOG_CONCURRENCY = 12;
/** Start big — sparse hook events usually fit one query; only split on 10k limit. */
const LOG_BLOCK_CHUNK = 250_000n;
/** Fee volume: last ~3 days of RH blocks (~2s/block → ~130k/day). */
const FEE_LOOKBACK_BLOCKS = 400_000n;
const CACHE_KEY = "holdsum.board.v1";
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
const feeCollectedEvent = parseAbiItem(
  "event FeeCollected(address indexed currency, address indexed player, address indexed creator, uint256 amount, uint256 creatorShare, uint256 protocolShare, uint256 swapShare, uint256 donationShare)",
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
): MiniGame {
  const [round, deadline, , leader, highScore] = raw;
  return {
    kind,
    round: Number(round),
    deadline: Number(deadline) * 1000,
    leader: leader === zeroAddress ? null : leader,
    highScore: Number(highScore) / 10 ** decimals,
    incumbent: receiver === zeroAddress ? null : receiver,
    streamed: 0,
  };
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
export async function fetchSnapshot(): Promise<BoardSnapshot> {
  const cached = typeof sessionStorage !== "undefined" ? loadCache() : null;
  if (cached) {
    // refresh in background
    void fetchSnapshotFresh().then(saveCache).catch(() => {});
    return cached;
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

  // Fee volume: recent window only (not deploy→now sequential chunks)
  const feeFrom = latest > FEE_LOOKBACK_BLOCKS ? latest - FEE_LOOKBACK_BLOCKS : DEPLOY_BLOCK;
  const feeByCurrency = new Map<string, bigint>();
  try {
    const feeLogs = await getLogsSmart({
      address: HOOK,
      event: feeCollectedEvent,
      fromBlock: feeFrom,
      toBlock: latest,
    });
    for (const l of feeLogs) {
      const c = l.args?.currency as Address | undefined;
      if (!c) continue;
      const key = c.toLowerCase();
      feeByCurrency.set(key, (feeByCurrency.get(key) ?? 0n) + (l.args?.amount ?? 0n));
    }
  } catch {
    /* volume optional */
  }

  const currencies: CurrencyBoard[] = await Promise.all(
    [...byCurrency.entries()].map(async ([addr, poolRefs]) => {
      const [meta, swapRaw, donationRaw, swapRecv, donationRecv] = await Promise.all([
        tokenMeta(addr),
        client.readContract({ address: HOOK, abi: hookAbi, functionName: "swapGames", args: [addr] }),
        client.readContract({ address: HOOK, abi: hookAbi, functionName: "donationGames", args: [addr] }),
        client.readContract({ address: HOOK, abi: hookAbi, functionName: "swapReceivers", args: [addr] }),
        client.readContract({ address: HOOK, abi: hookAbi, functionName: "donationReceivers", args: [addr] }),
      ]);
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
        swap: toGame("swap", swapRaw, swapRecv, meta.decimals),
        donation: toGame("donation", donationRaw, donationRecv, meta.decimals),
        pools,
        feeVolume: Number(feeByCurrency.get(addr.toLowerCase()) ?? 0n) / 10 ** meta.decimals,
      };
    }),
  );

  return { status: "live", currencies, at: now };
}
