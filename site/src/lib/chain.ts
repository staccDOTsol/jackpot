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

/* ---- deployed system (verified on-chain 2026-07-14) ---- */
export const HOOK: Address = "0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054";
export const FACTORY: Address = "0x78D9FC172b5937b5236519Fc08A544a0552Ed711";
export const BURN_ROUTER: Address = "0x70589a03af838D33ED26e87A14D85Be6DF1a3fD0";
export const POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
export const BURN_TOKEN: Address = "0x7211e60E1496B6b35df0C1F00327cB153862Cafe";
/* play routers — CREATE2 salt(0), deterministic (script/DeployPlayRouters.s.sol) */
export const SWAP_ROUTER: Address = "0x1EeFD34222db4d85b660c6C876526337BE293160";
export const DONATE_ROUTER: Address = "0x3658f352D2822c11EAb921A62DFdf4EFf0D94478";
export const FLASH_ROUTER: Address = "0x39718fe6340b8531b955847C4585a42ec8545B1D";
/* one-tx launchpad — CREATE2 salt(0), deterministic (script/DeployOneTxLauncher.s.sol).
   Address is fixed before broadcast; UI works once the contract is deployed there. */
export const ONE_TX_LAUNCHER: Address = "0xa4e1B1Cee2a80F13c2745280ceFE3605a5AC0Ec3";
export const DEPLOY_BLOCK = 10055312n;
export const HOOK_FEE_PPM = 10_000; // read from hookFee(): 1%
export const ROUND_DURATION_S = 3600;

/** RH public RPC rejects eth_getLogs when a single query matches >10k logs. */
const LOG_BLOCK_CHUNK = 4_000n;

export const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com/"] } },
});

export const client = createPublicClient({ chain: robinhood, transport: http() });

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
  const msg = String((e as { shortMessage?: string; message?: string })?.shortMessage
    ?? (e as { message?: string })?.message
    ?? e);
  return /exceeds limit of 10000|query returned more than|log response size exceeded|range is too large/i.test(msg);
}

/**
 * eth_getLogs in block chunks so RH RPC never returns >10k matches in one call.
 * Shrinks the window on limit errors.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getLogsChunked(params: {
  address: Address | Address[];
  event: AbiEvent;
  fromBlock: bigint;
  toBlock?: bigint;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
}): Promise<any[]> {
  const latest = params.toBlock ?? (await client.getBlockNumber());
  let from = params.fromBlock;
  if (from > latest) return [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out: any[] = [];
  let step = LOG_BLOCK_CHUNK;

  while (from <= latest) {
    const to = from + step - 1n > latest ? latest : from + step - 1n;
    try {
      const chunk = await client.getLogs({
        address: params.address,
        event: params.event,
        args: params.args,
        fromBlock: from,
        toBlock: to,
      });
      out.push(...chunk);
      from = to + 1n;
      if (step < LOG_BLOCK_CHUNK) step = step * 2n > LOG_BLOCK_CHUNK ? LOG_BLOCK_CHUNK : step * 2n;
    } catch (e) {
      if (isLogLimitError(e) && step > 64n) {
        step = step / 2n;
        if (step < 64n) step = 64n;
        continue;
      }
      throw e;
    }
  }
  return out;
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

/**
 * Discover JACKPOT pools via hook PoolCreatorRegistered (narrow), then resolve
 * each poolId with a filtered PoolManager Initialize (1 log each). Avoids scanning
 * every Initialize on RH (hits 10k log limit).
 */
export async function fetchSnapshot(): Promise<BoardSnapshot> {
  const now = Date.now();
  const latest = await client.getBlockNumber();

  const registered = await getLogsChunked({
    address: HOOK,
    event: poolCreatorRegisteredEvent,
    fromBlock: DEPLOY_BLOCK,
    toBlock: latest,
  });

  const poolIds = [
    ...new Set(
      registered
        .map((l) => l.args?.poolId as `0x${string}` | undefined)
        .filter((id): id is `0x${string}` => typeof id === "string" && id.length === 66),
    ),
  ];

  // Resolve pool keys — id is indexed so each query is tiny even over full range
  const initResults = await Promise.all(
    poolIds.map(async (poolId) => {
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
        const logs = await getLogsChunked({
          address: POOL_MANAGER,
          event: initializeEvent,
          fromBlock: DEPLOY_BLOCK,
          toBlock: latest,
          args: { id: poolId },
        });
        return logs[0] ?? null;
      }
    }),
  );

  const hookPools = initResults.filter(
    (l) => !!l && l.args?.hooks?.toLowerCase() === HOOK.toLowerCase(),
  );

  // currency -> pools it appears in
  interface RawPool {
    counter: Address;
    poolId: string;
    currency0: Address;
    currency1: Address;
    tickSpacing: number;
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

  // fee volume — chunked (FeeCollected can also exceed 10k over full history)
  const feeLogs = await getLogsChunked({
    address: HOOK,
    event: feeCollectedEvent,
    fromBlock: DEPLOY_BLOCK,
    toBlock: latest,
  });
  const feeByCurrency = new Map<string, bigint>();
  for (const l of feeLogs) {
    const c = l.args?.currency as Address | undefined;
    if (!c) continue;
    const key = c.toLowerCase();
    feeByCurrency.set(key, (feeByCurrency.get(key) ?? 0n) + (l.args?.amount ?? 0n));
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
          depth: 0, // unranked until a liquidity view is wired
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
