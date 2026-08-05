import {
  createWalletClient,
  custom,
  formatEther,
  parseAbi,
  parseEther,
  parseUnits,
  zeroAddress,
  type Address,
} from "viem";
import {
  client,
  DONATE_ROUTER,
  FACTORY,
  FLASH_ROUTER,
  HOOK,
  LIQ_ROUTER,
  robinhood,
  SPRAY_BATCH,
  SWAP_ROUTER,
} from "./chain";
import type { PoolRef } from "./types";
import { singleSidedToken1Range } from "./tickMath";

declare global {
  interface Window {
    ethereum?: {
      request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
    };
  }
}

export function hasWallet(): boolean {
  return typeof window !== "undefined" && !!window.ethereum;
}

/** Probe account for read-only sims with stateOverride (no real wallet needed). */
const PROBE: Address = "0x00000000000000000000000000000000000000B0";

export async function connect(): Promise<Address> {
  if (!window.ethereum) throw new Error("no wallet installed");
  const wallet = createWalletClient({ chain: robinhood, transport: custom(window.ethereum) });
  const [account] = await wallet.requestAddresses();
  try {
    await wallet.switchChain({ id: robinhood.id });
  } catch {
    await wallet.addChain({ chain: robinhood });
    await wallet.switchChain({ id: robinhood.id });
  }
  return account;
}

const factoryAbi = parseAbi([
  "function initializePool((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24 tick)",
]);

function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("negative");
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** sqrtPriceX96 for `tokensPerEth` (currency1 per currency0), both 18 decimals. */
export function sqrtPriceX96FromTokensPerEth(tokensPerEth: string): bigint {
  const priceWad = parseUnits(tokensPerEth, 18); // price * 1e18
  if (priceWad <= 0n) throw new Error("price must be positive");
  // sqrtPriceX96 = sqrt(price) * 2^96 = isqrt(priceWad * 2^192 / 1e18)
  return isqrt((priceWad * (1n << 192n)) / 10n ** 18n);
}

export interface CreatePoolParams {
  account: Address;
  token: Address; // paired against native ETH (currency0 = address(0))
  hooks: Address;
  tokensPerEth: string;
  tickSpacing?: number;
}

function ethTokenKey(token: Address, hooks: Address, tickSpacing = 60) {
  return {
    currency0: zeroAddress as Address,
    currency1: token,
    fee: 0,
    tickSpacing,
    hooks,
  };
}

/** Initialize an ETH/<token> JACKPOT pool via the creator factory. Caller becomes permanent creator. */
export async function createPool(p: CreatePoolParams): Promise<`0x${string}`> {
  if (!window.ethereum) throw new Error("no wallet installed");
  if (p.token.toLowerCase() === zeroAddress) throw new Error("token must be an ERC-20");
  const key = ethTokenKey(p.token, p.hooks, p.tickSpacing ?? 60);
  const sqrtPriceX96 = sqrtPriceX96FromTokensPerEth(p.tokensPerEth);
  const { request } = await client.simulateContract({
    account: p.account,
    address: FACTORY,
    abi: factoryAbi,
    functionName: "initializePool",
    args: [key, sqrtPriceX96],
  });
  return writeContractRh(request as Record<string, unknown>);
}

const liqRouterAbi = parseAbi([
  "function modifyLiquidity((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt) params, bytes hookData) payable returns (bytes)",
]);

export interface SeedParams {
  account: Address;
  token: Address;
  hooks: Address;
  /** Human units of the token to place single-sided below price. */
  tokenAmount: string;
  /** Same price used at init (tokens per ETH). Needed to place the band. */
  tokensPerEth: string;
  tickSpacing?: number;
  decimals?: number;
}

/**
 * Single-sided token seed below the current price (buy inventory).
 * Requires the pool already initialized. Uses the on-chain PoolModifyLiquidityTest.
 */
export async function seedSingleSided(p: SeedParams): Promise<`0x${string}`> {
  if (!window.ethereum) throw new Error("no wallet installed");
  const spacing = p.tickSpacing ?? 60;
  const decimals = p.decimals ?? 18;
  const amount = parseUnits(p.tokenAmount, decimals);
  if (amount <= 0n) throw new Error("seed amount must be positive");

  const sqrtPriceX96 = sqrtPriceX96FromTokensPerEth(p.tokensPerEth);
  const { tickLower, tickUpper, liquidity: liqFn } = singleSidedToken1Range(sqrtPriceX96, spacing);
  const liquidity = liqFn(amount);
  if (liquidity <= 0n) throw new Error("seed produced zero liquidity — check price/amount");

  await ensureAllowance(p.account, p.token, LIQ_ROUTER, amount);

  const key = ethTokenKey(p.token, p.hooks, spacing);
  const { request } = await client.simulateContract({
    account: p.account,
    address: LIQ_ROUTER,
    abi: liqRouterAbi,
    functionName: "modifyLiquidity",
    args: [
      key,
      {
        tickLower,
        tickUpper,
        liquidityDelta: liquidity,
        salt: "0x0000000000000000000000000000000000000000000000000000000000000000",
      },
      "0x",
    ],
  });
  const tx = await writeContractRh(request as Record<string, unknown>);
  await client.waitForTransactionReceipt({ hash: tx });
  return tx;
}

export interface CreateAndSeedParams extends CreatePoolParams {
  /** Human token units to seed. Empty/zero = init only. */
  seedAmount?: string;
  decimals?: number;
}

export interface CreateAndSeedResult {
  initTx: `0x${string}`;
  seedTx?: `0x${string}`;
}

/** Init pool (claim creator) then optionally single-side seed. */
export async function createAndSeed(p: CreateAndSeedParams): Promise<CreateAndSeedResult> {
  const initTx = await createPool(p);
  await client.waitForTransactionReceipt({ hash: initTx });

  const seedRaw = (p.seedAmount ?? "").trim();
  if (!seedRaw || parseFloat(seedRaw) <= 0) return { initTx };

  const seedTx = await seedSingleSided({
    account: p.account,
    token: p.token,
    hooks: p.hooks,
    tokenAmount: seedRaw,
    tokensPerEth: p.tokensPerEth,
    tickSpacing: p.tickSpacing,
    decimals: p.decimals,
  });
  return { initTx, seedTx };
}

/** Dexscreener mid → tokens per 1 ETH for an 18-dec token (best-effort). */
export async function suggestTokensPerEth(token: Address): Promise<string | null> {
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${token}`);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      pairs?: { priceNative?: string; liquidity?: { usd?: number }; quoteToken?: { symbol?: string } }[];
    };
    const pairs = (data.pairs ?? [])
      .filter((p) => {
        const q = (p.quoteToken?.symbol ?? "").toUpperCase();
        return q === "WETH" || q === "ETH";
      })
      .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
    const priceNative = pairs[0]?.priceNative; // ETH per 1 token
    if (!priceNative) return null;
    const ethPerToken = parseFloat(priceNative);
    if (!(ethPerToken > 0)) return null;
    const tokensPerEth = 1 / ethPerToken;
    // integer-ish for the price field; keep ~0 decimals for huge mids
    if (tokensPerEth >= 1e6) return Math.round(tokensPerEth).toString();
    if (tokensPerEth >= 1) return tokensPerEth.toFixed(2);
    return tokensPerEth.toPrecision(6);
  } catch {
    return null;
  }
}

/* ============ play transactions ============ */

const MIN_SQRT_PRICE_LIMIT = 4295128740n; // TickMath.MIN_SQRT_PRICE + 1
const MAX_SQRT_PRICE_LIMIT = 1461446703485210103287273052203988822378723970341n; // MAX - 1

const keyTuple = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
const swapRouterAbi = parseAbi([
  `function swap(${keyTuple} key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)`,
]);
const donateRouterAbi = parseAbi([
  `function donate(${keyTuple} key, uint256 amount0, uint256 amount1, bytes hookData) payable returns (int256)`,
]);
const flashRouterAbi = parseAbi([
  `function flashPlay(${keyTuple} key, uint256 boostedSize, bytes hookData) payable returns (uint256)`,
  `function flashPlayQuoted(${keyTuple} key, bool quoteIsCurrency0, uint256 boostedSize, ${keyTuple} bridgeKey, bytes hookData) payable returns (uint256)`,
]);
const erc20Abi = parseAbi([
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
]);

/** ETH/quote bridge: currency0 = native, currency1 = quote. */
export function findEthBridge(quote: Address, pools: PoolRef[]): PoolRef | null {
  const q = quote.toLowerCase();
  if (q === zeroAddress) return null;
  return (
    pools.find(
      (p) =>
        p.currency0.toLowerCase() === zeroAddress && p.currency1.toLowerCase() === q,
    ) ?? null
  );
}

/** Quote (funding) side of a mint pool — the non-mint currency. */
export function quoteSide(
  pool: PoolRef,
  mint: Address,
): { quote: Address; quoteIsCurrency0: boolean } {
  const m = mint.toLowerCase();
  if (pool.currency0.toLowerCase() === m) {
    return { quote: pool.currency1 as Address, quoteIsCurrency0: false };
  }
  return { quote: pool.currency0 as Address, quoteIsCurrency0: true };
}

function toKey(pool: PoolRef, hooks: Address) {
  return {
    currency0: pool.currency0 as Address,
    currency1: pool.currency1 as Address,
    fee: 0,
    tickSpacing: pool.tickSpacing,
    hooks,
  };
}

function walletClient() {
  if (!window.ethereum) throw new Error("no wallet installed");
  return createWalletClient({ chain: robinhood, transport: custom(window.ethereum) });
}

/**
 * RH base fee moves every block; MetaMask often estimates maxFee slightly BELOW
 * current base ("max fee per gas less than block base fee"). Always pad hard —
 * RH gas is cheap so overpaying is fine.
 */
export async function rhGasFees(): Promise<{
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}> {
  let base = 25_000_000n; // ~0.025 gwei fallback (RH is cheap)
  try {
    const block = await client.getBlock({ blockTag: "latest" });
    if (block.baseFeePerGas && block.baseFeePerGas > 0n) base = block.baseFeePerGas;
  } catch {
    try {
      const gp = await client.getGasPrice();
      if (gp > 0n) base = gp;
    } catch {
      /* keep fallback */
    }
  }
  // 8× base + 5m wei tip — survives multi-block baseFee climb while MM is open
  const maxPriorityFeePerGas = 5_000_000n;
  const maxFeePerGas = base * 8n + maxPriorityFeePerGas;
  return { maxFeePerGas, maxPriorityFeePerGas };
}

function isGasFeeTooLow(e: unknown): boolean {
  const t = formatTxError(e, "gas");
  return /max fee per gas less than block base fee|maxFeePerGas|base fee/i.test(t);
}

function isUserReject(e: unknown): boolean {
  const t = formatTxError(e, "tx");
  return /user rejected|user denied|rejected the request|ACTION_REJECTED|4001/i.test(t);
}

/**
 * writeContract with RH fee headroom; retries if base fee moved mid-sign.
 * Use for every RH write — MM estimates go stale vs block base fee.
 */
export async function writeContractRh(
  request: Record<string, unknown> & {
    address?: Address;
    abi?: unknown;
    functionName?: string;
    args?: unknown;
    value?: bigint;
    account?: Address;
    gas?: bigint;
  },
): Promise<`0x${string}`> {
  const wallet = walletClient();
  // strip any stale gasPrice / maxFee from simulate request — MM estimates go stale
  const {
    gasPrice: _gp,
    maxFeePerGas: _mf,
    maxPriorityFeePerGas: _mp,
    ...rest
  } = request as Record<string, unknown>;
  void _gp;
  void _mf;
  void _mp;

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const fees = await rhGasFees();
    try {
      return await wallet.writeContract({
        ...rest,
        chain: robinhood,
        ...fees,
      } as unknown as Parameters<typeof wallet.writeContract>[0]);
    } catch (e) {
      lastErr = e;
      if (isUserReject(e)) throw e;
      if (!isGasFeeTooLow(e) || attempt === 2) throw e;
      // base fee climbed while popup was open — re-pad and re-prompt
    }
  }
  throw lastErr;
}

/** Parse a decimal ETH string to wei without float dust (e.g. "0.001" → 10^15). */
export function parseEthInput(s: string): bigint {
  const t = (s || "").trim();
  if (!t || !/^\d+(\.\d+)?$/.test(t)) return 0n;
  try {
    return parseEther(t as `${number}`);
  } catch {
    return 0n;
  }
}

/** Format wei → short decimal string safe to re-parse (no float). */
export function formatEthInput(wei: bigint, maxDec = 6): string {
  if (wei <= 0n) return "0";
  const full = formatEther(wei);
  const [i, d = ""] = full.split(".");
  if (!d || maxDec <= 0) return i;
  const trimmed = d.slice(0, maxDec).replace(/0+$/, "");
  return trimmed ? `${i}.${trimmed}` : i;
}

async function ensureAllowance(account: Address, token: Address, spender: Address, amount: bigint) {
  if (token === zeroAddress) return;
  const current = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account, spender],
  });
  if (current >= amount) return;
  const tx = await writeContractRh({
    account,
    address: token,
    abi: erc20Abi,
    functionName: "approve",
    args: [spender, amount],
  });
  await client.waitForTransactionReceipt({ hash: tx });
}

/** Exact-input sell of `currency` through the pool. Beneficiary is scored via hookData. */
export async function playSwap(
  account: Address,
  pool: PoolRef,
  hooks: Address,
  currency: Address,
  amountIn: bigint,
  beneficiary: Address,
): Promise<`0x${string}`> {
  const zeroForOne = currency.toLowerCase() === pool.currency0.toLowerCase();
  await ensureAllowance(account, currency, SWAP_ROUTER, amountIn);
  const { request } = await client.simulateContract({
    account,
    address: SWAP_ROUTER,
    abi: swapRouterAbi,
    functionName: "swap",
    args: [
      toKey(pool, hooks),
      {
        zeroForOne,
        amountSpecified: -amountIn,
        sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_LIMIT : MAX_SQRT_PRICE_LIMIT,
      },
      { takeClaims: false, settleUsingBurn: false },
      beneficiary,
    ],
    value: currency === zeroAddress ? amountIn : 0n,
  });
  const tx = await writeContractRh(request as Record<string, unknown>);
  await client.waitForTransactionReceipt({ hash: tx });
  return tx;
}

/** Native v4 donation of `amount` of `currency` to the pool's in-range LPs. */
export async function playDonate(
  account: Address,
  pool: PoolRef,
  hooks: Address,
  currency: Address,
  amount: bigint,
  beneficiary: Address,
): Promise<`0x${string}`> {
  const isC0 = currency.toLowerCase() === pool.currency0.toLowerCase();
  await ensureAllowance(account, currency, DONATE_ROUTER, amount);
  const { request } = await client.simulateContract({
    account,
    address: DONATE_ROUTER,
    abi: donateRouterAbi,
    functionName: "donate",
    args: [toKey(pool, hooks), isC0 ? amount : 0n, isC0 ? 0n : amount, beneficiary],
    value: currency === zeroAddress ? amount : 0n,
  });
  const tx = await writeContractRh(request as Record<string, unknown>);
  await client.waitForTransactionReceipt({ hash: tx });
  return tx;
}

/** Dry-run a flash play; returns the ETH cost if it would fill, or null if it reverts (e.g. pool too thin). */
export async function simulateFlash(
  account: Address,
  pool: PoolRef,
  hooks: Address,
  boostedSize: bigint,
  stake: bigint,
  beneficiary: Address,
  mint?: Address,
  bridge?: PoolRef | null,
): Promise<bigint | null> {
  if (boostedSize === 0n) return null;
  try {
    const stateOverride = [{ address: account, balance: parseEther("100000") }];
    // native ETH quote path
    if (pool.currency0.toLowerCase() === zeroAddress && (!mint || mint.toLowerCase() === pool.currency1.toLowerCase())) {
      const { result } = await client.simulateContract({
        account,
        address: FLASH_ROUTER,
        abi: flashRouterAbi,
        functionName: "flashPlay",
        args: [toKey(pool, hooks), boostedSize, beneficiary],
        value: stake,
        stateOverride,
      });
      return result as bigint;
    }
    if (!mint || !bridge) return null;
    const { quoteIsCurrency0 } = quoteSide(pool, mint);
    const { result } = await client.simulateContract({
      account,
      address: FLASH_ROUTER,
      abi: flashRouterAbi,
      functionName: "flashPlayQuoted",
      args: [toKey(pool, hooks), quoteIsCurrency0, boostedSize, toKey(bridge, hooks), beneficiary],
      value: stake,
      stateOverride,
    });
    return result as bigint;
  } catch {
    return null;
  }
}

/** Binary-search the largest boosted size the pool can fill, given a generous stake. */
export async function maxFillableFlash(
  account: Address,
  pool: PoolRef,
  hooks: Address,
  beneficiary: Address,
  ceiling: bigint,
  mint?: Address,
  bridge?: PoolRef | null,
): Promise<bigint> {
  const stake = ceiling; // cap can't bind; we only care about PartialFill
  let lo = 0n;
  let hi = ceiling;
  // confirm the smallest probe fills at all
  if (
    (await simulateFlash(account, pool, hooks, ceiling / 1000n || 1n, stake, beneficiary, mint, bridge)) ===
    null
  )
    return 0n;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2n;
    if (mid === lo) break;
    const ok =
      (await simulateFlash(account, pool, hooks, mid, stake, beneficiary, mint, bridge)) !== null;
    if (ok) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Map viem/RPC flash reverts to short actionable errors. */
function flashErr(e: unknown): Error {
  const any = e as { shortMessage?: string; message?: string; data?: { errorName?: string }; cause?: { data?: { errorName?: string } } };
  const name =
    any?.data?.errorName ||
    any?.cause?.data?.errorName ||
    "";
  const raw = `${name} ${any?.shortMessage || ""} ${any?.message || ""}`;
  if (raw.includes("CostExceedsStake") || raw.includes("8adab574")) {
    return new Error(
      "CostExceedsStake: ETH stake is lower than fees+impact for that flash size — raise stake or lower boost",
    );
  }
  if (raw.includes("PartialFill") || raw.includes("d964f528")) {
    return new Error("PartialFill: pool too thin for that flash size — lower boost or pick a deeper venue");
  }
  if (raw.includes("InvalidBridge") || raw.includes("5b43e1a7")) {
    return new Error("InvalidBridge: no ETH/quote bridge for this venue");
  }
  return new Error(any?.shortMessage || any?.message || "flash failed");
}

/**
 * Flash-boosted record: swap into quote/base → swap out.
 * - ETH-paired: `flashPlay` (boostedSize in ETH)
 * - Other venues: `flashPlayQuoted` via ETH/quote bridge (boostedSize in quote units; stake is max ETH cost)
 */
export async function playFlash(
  account: Address,
  pool: PoolRef,
  hooks: Address,
  boostedSize: bigint,
  stake: bigint,
  beneficiary: Address,
  mint?: Address,
  bridge?: PoolRef | null,
): Promise<`0x${string}`> {
  const isNativeEthPair =
    pool.currency0.toLowerCase() === zeroAddress &&
    (!mint || mint.toLowerCase() === pool.currency1.toLowerCase());

  try {
    if (isNativeEthPair) {
      const { request } = await client.simulateContract({
        account,
        address: FLASH_ROUTER,
        abi: flashRouterAbi,
        functionName: "flashPlay",
        args: [toKey(pool, hooks), boostedSize, beneficiary],
        value: stake,
      });
      const tx = await writeContractRh(request as Record<string, unknown>);
      await client.waitForTransactionReceipt({ hash: tx });
      return tx;
    }

    if (!mint || !bridge) {
      throw new Error("flash on this venue needs an ETH/quote bridge pool");
    }
    const { quoteIsCurrency0 } = quoteSide(pool, mint);
    const { request } = await client.simulateContract({
      account,
      address: FLASH_ROUTER,
      abi: flashRouterAbi,
      functionName: "flashPlayQuoted",
      args: [toKey(pool, hooks), quoteIsCurrency0, boostedSize, toKey(bridge, hooks), beneficiary],
      value: stake,
    });
    const tx = await writeContractRh(request as Record<string, unknown>);
    await client.waitForTransactionReceipt({ hash: tx });
    return tx;
  } catch (e) {
    throw flashErr(e);
  }
}

/* ============ batch spray (1 eth payment / 1 max-approve for dump) ============ */

const sprayBatchAbi = parseAbi([
  "function sprayFlashEqual((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, uint256 boostX, address beneficiary) payable returns (uint256 ethSpent, uint256 ethRefunded)",
  "function sprayFlash((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, uint256[] stakes, uint256[] boostedSizes, address beneficiary) payable returns (uint256 ethSpent, uint256 ethRefunded)",
  "function sprayFlashRouted((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, bool[] quoteIsC0, (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] bridges, uint256[] stakes, uint256[] boostedSizes, address beneficiary) payable returns (uint256 ethSpent, uint256 ethRefunded)",
  "function sprayDonate((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, uint256[] stakes, uint16 donateBps, address beneficiary) payable returns (uint256 ethSpent, uint256 ethRefunded)",
  "function sprayDump((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, uint256[] amounts, address beneficiary)",
  "error LengthMismatch()",
  "error EmptySpray()",
  "error NativePoolRequired()",
  "error BadBoost()",
  "error BadStake()",
  "error TransferFailed()",
  "error InsufficientValue()",
]);

/** A spray flash route: ETH in → (bridge) → flash quote↔mint → ETH out. */
export type FlashRoute = {
  pool: PoolRef;
  quoteIsC0: boolean;
  /** null when quote is native ETH (no bridge hop). */
  bridge: PoolRef | null;
  label: string;
};

/**
 * Best flash route for a mint board (sync, jackpot pools only).
 * 1) Prefer ETH/mint (pure flashPlay).
 * 2) Else any pair where quote has an ETH/quote bridge on the hook.
 */
export function bestFlashRoute(
  board: { address: string; symbol: string; pools: PoolRef[] },
  allPools: PoolRef[],
): FlashRoute | null {
  const mint = board.address as Address;
  const eth = bestEthPool(board.pools);
  if (eth) {
    return {
      pool: eth,
      quoteIsC0: true,
      bridge: null,
      label: `${board.symbol}/ETH`,
    };
  }
  const ranked = [...board.pools].sort((a, b) => b.depth - a.depth);
  for (const p of ranked) {
    const { quote, quoteIsCurrency0 } = quoteSide(p, mint);
    if (quote.toLowerCase() === zeroAddress) continue;
    const bridge = findEthBridge(quote, allPools);
    if (!bridge) continue;
    return {
      pool: p,
      quoteIsC0: quoteIsCurrency0,
      bridge,
      label: `${p.label} via ETH/${short(quote)}`,
    };
  }
  return null;
}

function short(a: string) {
  return `${a.slice(0, 6)}…`;
}

function bestEthPool(pools: PoolRef[]): PoolRef | null {
  const ranked = [...pools]
    .filter((p) => p.currency0.toLowerCase() === zeroAddress && !/sink/i.test(p.label))
    .sort((a, b) => b.depth - a.depth);
  return ranked[0] ?? null;
}

/** Common vanilla v4 ETH/token keys on RH (hooks=0). */
const VANILLA_ETH_CANDIDATES: { fee: number; tickSpacing: number }[] = [
  { fee: 10_000, tickSpacing: 200 },
  { fee: 3_000, tickSpacing: 60 },
  { fee: 500, tickSpacing: 10 },
  { fee: 100, tickSpacing: 1 },
  { fee: 10_000, tickSpacing: 60 },
  { fee: 3_000, tickSpacing: 200 },
];

const bridgeCache = new Map<string, PoolRef | null>();

/**
 * Find ETH/quote pool: jackpot first, then vanilla (hooks=0) candidates that actually exist.
 * Enables multi-hop for mints only paired with a hub that has a normal ETH book.
 */
export async function discoverEthBridge(quote: Address, allPools: PoolRef[]): Promise<PoolRef | null> {
  const q = quote.toLowerCase();
  if (q === zeroAddress) return null;
  const cached = bridgeCache.get(q);
  if (cached !== undefined) return cached;

  const onHook = findEthBridge(quote, allPools);
  if (onHook) {
    bridgeCache.set(q, onHook);
    return onHook;
  }

  for (const c of VANILLA_ETH_CANDIDATES) {
    const bridge: PoolRef = {
      poolId: `bridge-${q}-${c.fee}-${c.tickSpacing}`,
      label: `ETH/${short(quote)}`,
      counterCurrency: quote,
      depth: 1,
      currency0: zeroAddress,
      currency1: quote,
      tickSpacing: c.tickSpacing,
      fee: c.fee,
      hooks: zeroAddress,
    };
    // Probe: tiny flashPlay on a dummy is wrong. Use swap sim via flash router path:
    // flashPlayQuoted needs a target pool too. Instead swap-test with PoolSwapTest is heavy.
    // Lightweight: eth_call pool manager extSload is painful — try flashPlayQuoted against
    // a 1-wei round-trip requires a real jackpot target. Existence: call getSlot0 if available.
    const ok = await ethPoolInitialized(bridge);
    if (ok) {
      bridgeCache.set(q, bridge);
      return bridge;
    }
  }
  bridgeCache.set(q, null);
  return null;
}

/** True if an ETH/token v4 pool key has been initialized (any depth). */
async function ethPoolInitialized(bridge: PoolRef): Promise<boolean> {
  try {
    // Uniswap v4 PoolManager: pools are keyed; we probe via a no-op by reading liquidity
    // through a swap sim with 0 amount that still checks PoolNotInitialized.
    // Use the official StateView pattern — try swap with dust on SWAP_ROUTER.
    const key = {
      currency0: zeroAddress as Address,
      currency1: bridge.currency1 as Address,
      fee: bridge.fee ?? 0,
      tickSpacing: bridge.tickSpacing,
      hooks: (bridge.hooks as Address) || zeroAddress,
    };
    // amountSpecified = -1 (1 wei exact in) — reverts PartialFill/min out or succeeds
    await client.simulateContract({
      account: PROBE,
      address: SWAP_ROUTER,
      abi: parseAbi([
        "function swap((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)",
      ]),
      functionName: "swap",
      args: [
        key,
        {
          zeroForOne: true,
          amountSpecified: -1n,
          sqrtPriceLimitX96: 4295128740n,
        },
        { takeClaims: false, settleUsingBurn: false },
        "0x",
      ],
      value: 1n,
      stateOverride: [{ address: PROBE, balance: parseEther("1") }],
    });
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // PoolNotInitialized / not exist
    if (/PoolNotInitialized|0x486aa307|not initialized/i.test(msg)) return false;
    // Any other revert usually means the pool exists (price limit, partial fill, hook, etc.)
    return true;
  }
}

/**
 * Async best route: ETH direct, jackpot bridge, or vanilla ETH/quote multi-hop.
 * This is what makes spray list ~all mints that share a quote with an ETH book.
 */
export async function resolveFlashRoute(
  board: { address: string; symbol: string; pools: PoolRef[] },
  allPools: PoolRef[],
): Promise<FlashRoute | null> {
  const sync = bestFlashRoute(board, allPools);
  if (sync) return sync;

  const mint = board.address as Address;
  const ranked = [...board.pools].sort((a, b) => b.depth - a.depth);
  for (const p of ranked) {
    const { quote, quoteIsCurrency0 } = quoteSide(p, mint);
    if (quote.toLowerCase() === zeroAddress) continue;
    const bridge = await discoverEthBridge(quote as Address, allPools);
    if (!bridge) continue;
    return {
      pool: p,
      quoteIsC0: quoteIsCurrency0,
      bridge,
      label: `${p.label} via multi-hop ETH→${short(quote)}`,
    };
  }
  return null;
}

/**
 * Canonical pool key for batch/spray.
 * Native ETH is always currency0 when present. Otherwise preserve both legs —
 * never collapse currency1 → currency0 (that made multi-hop keys token/token
 * and InvalidBridge / PoolNotInitialized on every non-ETH spray leg).
 */
function toBatchKey(pool: PoolRef) {
  let c0 = (pool.currency0 as Address) || zeroAddress;
  let c1 = (pool.currency1 as Address) || zeroAddress;
  if (c0.toLowerCase() === zeroAddress) c0 = zeroAddress;
  if (c1.toLowerCase() === zeroAddress) c1 = zeroAddress;
  // Uniswap v4: if one side is native, it must be currency0
  if (c1 === zeroAddress && c0 !== zeroAddress) {
    const t = c0;
    c0 = zeroAddress;
    c1 = t;
  }
  return {
    currency0: c0,
    currency1: c1,
    fee: pool.fee ?? 0,
    tickSpacing: Number.isFinite(pool.tickSpacing) && pool.tickSpacing !== 0 ? pool.tickSpacing : 60,
    hooks: (pool.hooks as Address) || HOOK,
  };
}

/** Walk viem/MetaMask error trees and surface every scrap of revert data. */
export function formatTxError(e: unknown, label = "tx"): string {
  const lines: string[] = [];
  const seen = new Set<unknown>();

  const push = (s: string | undefined | null) => {
    const t = (s || "").trim();
    if (!t || seen.has(t)) return;
    // skip pure empty "reason:" tails — we want the bits around them
    seen.add(t);
    lines.push(t);
  };

  const walk = (err: unknown, depth: number) => {
    if (err == null || depth > 8) return;
    if (typeof err === "string") {
      push(err);
      return;
    }
    if (typeof err !== "object") {
      push(String(err));
      return;
    }
    if (seen.has(err)) return;
    seen.add(err);

    const o = err as Record<string, unknown>;

    // viem ContractFunctionRevertedError
    if (typeof o.shortMessage === "string") push(o.shortMessage);
    if (typeof o.message === "string") push(o.message);
    if (typeof o.details === "string") push(o.details);
    if (Array.isArray(o.metaMessages)) {
      for (const m of o.metaMessages) if (typeof m === "string") push(m);
    }
    if (typeof o.docsPath === "string") push(`docs: ${o.docsPath}`);

    // decoded custom error
    const data = o.data as Record<string, unknown> | string | undefined;
    if (data && typeof data === "object") {
      if (typeof data.errorName === "string") {
        const args = data.args != null ? JSON.stringify(data.args) : "";
        push(`error ${data.errorName}${args ? `(${args})` : ""}`);
      }
      if (typeof data.message === "string") push(data.message);
    } else if (typeof data === "string" && data.startsWith("0x")) {
      push(`revertData ${data.slice(0, 66)}${data.length > 66 ? "…" : ""}`);
      // common 4byte selectors
      const sel = data.slice(0, 10).toLowerCase();
      const known: Record<string, string> = {
        "0x08c379a0": "Error(string)",
        "0x4e487b71": "Panic(uint256)",
        "0xd964f528": "PartialFill()",
        "0x8adab574": "CostExceedsStake()",
        "0x07b83d6e": "BadBoost()",
        "0x1bf15b6f": "BadStake()",
        "0x9442b78d": "EmptySpray()",
        "0x11011294": "InsufficientValue()",
        "0x90b8ec18": "TransferFailed()",
        "0x8e0b1f57": "NativeCurrencyRequired()",
        "0xaf0df10d": "InvalidBoostSize()",
      };
      if (known[sel]) push(`selector ${sel} = ${known[sel]}`);
      // decode Error(string) if present
      if (sel === "0x08c379a0" && data.length >= 138) {
        try {
          // skip selector + offset + length, then utf8
          const len = parseInt(data.slice(74, 138), 16);
          const hex = data.slice(138, 138 + len * 2);
          const str = hex
            .match(/.{1,2}/g)
            ?.map((b) => String.fromCharCode(parseInt(b, 16)))
            .join("")
            .replace(/[^\x20-\x7E]/g, "");
          if (str) push(`Error("${str}")`);
        } catch {
          /* ignore */
        }
      }
    }

    // nested
    if (o.cause) walk(o.cause, depth + 1);
    if (o.error) walk(o.error, depth + 1);
    if (typeof o.walk === "function") {
      try {
        (o.walk as (fn: (x: unknown) => void) => void)((x) => walk(x, depth + 1));
      } catch {
        /* ignore */
      }
    }
  };

  walk(e, 0);

  // last resort: JSON dump of useful keys
  if (lines.length === 0 || lines.every((l) => /reverted with the following reason:\s*$/i.test(l))) {
    try {
      const o = e as Record<string, unknown>;
      push(
        `raw keys: ${Object.keys(o || {})
          .slice(0, 20)
          .join(",")}`,
      );
      push(JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 400));
    } catch {
      push(String(e));
    }
  }

  let text = lines.join(" · ");
  // friendly maps still applied on the full blob
  if (/BadBoost|07b83d6e/i.test(text)) text = `BadBoost: boost must be 1–100 · ${text}`;
  if (/BadStake|1bf15b6f/i.test(text)) text = `BadStake: budget too small for N targets · ${text}`;
  if (/EmptySpray|9442b78d/i.test(text)) text = `EmptySpray: no targets · ${text}`;
  if (/InsufficientValue|11011294/i.test(text)) text = `InsufficientValue: send more ETH · ${text}`;
  if (/TransferFailed|90b8ec18/i.test(text)) text = `TransferFailed: ETH refund failed · ${text}`;
  if (/PartialFill|d964f528/i.test(text)) text = `PartialFill: pool too thin for that size · ${text}`;
  if (/CostExceedsStake|8adab574/i.test(text)) {
    text = `CostExceedsStake: stake < fees+impact · raise stake or lower boost · ${text}`;
  }
  if (/exceeds the balance|insufficient funds/i.test(text)) {
    text = `insufficient RH ETH for value+gas · ${text}`;
  }
  if (/out of gas|OOG|intrinsic gas/i.test(text)) text = `out of gas · ${text}`;
  if (/max fee per gas less than block base fee|maxFeePerGas|base fee/i.test(text)) {
    text =
      `gas fee too low (base fee moved mid-sign) — auto-retry with 8× pad; if still fails, confirm again · ${text}`;
  }

  return `${label}: ${text}`.slice(0, 500);
}

function sprayErr(e: unknown): Error {
  return new Error(formatTxError(e, "spray"));
}

/** Dry-run flash; returns cost wei or null. Uses fat balance so depth is the only constraint. */
async function simFlashCost(
  account: Address,
  pool: PoolRef,
  boosted: bigint,
  stake: bigint,
  beneficiary: Address,
): Promise<bigint | null> {
  if (boosted === 0n || stake === 0n) return null;
  if (pool.currency0.toLowerCase() !== zeroAddress) return null;
  try {
    const { result } = await client.simulateContract({
      account,
      address: FLASH_ROUTER,
      abi: flashRouterAbi,
      functionName: "flashPlay",
      args: [toKey(pool, HOOK), boosted, beneficiary],
      value: stake,
      gas: 1_500_000n,
      stateOverride: [{ address: account, balance: parseEther("100000") }],
    });
    return result as bigint;
  } catch {
    return null;
  }
}

/**
 * Largest exact-in ETH flash this pool can fill (PartialFill ceiling).
 * Single-sided token seed still has a finite ETH→token depth — not infinite.
 * Works without a connected wallet (stateOverride fat balance on probe addr).
 */
export async function maxFlashNotional(
  account: Address | undefined,
  pool: PoolRef,
  beneficiary: Address | undefined,
  ceiling: bigint = parseEther("0.25"),
): Promise<bigint> {
  const acct = account ?? PROBE;
  const ben = beneficiary ?? acct;
  const stake = ceiling; // generous — only PartialFill binds
  if ((await simFlashCost(acct, pool, ceiling / 1000n || 1n, stake, ben)) === null) {
    if ((await simFlashCost(acct, pool, 1_000_000_000_000n, stake, ben)) === null) return 0n;
  }
  let lo = 0n;
  let hi = ceiling;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2n;
    if (mid === lo) break;
    const ok = (await simFlashCost(acct, pool, mid, stake, ben)) !== null;
    if (ok) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * True if a flash sim fills at a tiny size (pool has active two-way depth for flash).
 * Multi-hop books that only have quote-side LP above/below price return false until
 * mint-side seed or a mint→quote kickstart trade moves price into range.
 */
export async function isFlashFillable(
  account: Address | undefined,
  route: FlashRoute,
  mint: Address,
  beneficiary?: Address,
): Promise<boolean> {
  const acct = account ?? PROBE;
  const ben = beneficiary ?? acct;
  const stake = parseEther("0.05");
  // include tiny sizes — freshly kickstarted books often only fill << 1e15 quote wei
  for (const size of [1000n, 10n ** 6n, 10n ** 9n, 10n ** 12n, 10n ** 15n, parseEther("0.001")]) {
    const cost = route.bridge
      ? await simulateFlash(acct, route.pool, HOOK, size, stake, ben, mint, route.bridge)
      : await simulateFlash(acct, route.pool, HOOK, size, stake, ben, mint, null);
    if (cost !== null) return true;
  }
  return false;
}

/**
 * Max flash notional for a route, in ETH-equivalent wei.
 * - Direct ETH pair: PartialFill ceiling on flashPlay.
 * - Multi-hop (bridge): max quote fill via flashPlayQuoted, then ETH cost of that fill
 *   scaled to a notional so stake ≈ 4% covers full-depth fees.
 * Returns 0 when the book is dead (no fillable flash) — common for virgin mint/quote hubs.
 */
export async function maxFlashNotionalForRoute(
  account: Address | undefined,
  route: FlashRoute,
  mint: Address,
  beneficiary?: Address,
  ceiling: bigint = parseEther("0.25"),
): Promise<bigint> {
  const acct = account ?? PROBE;
  const ben = beneficiary ?? acct;

  if (!route.bridge) {
    // native ETH quote
    if (route.pool.currency0.toLowerCase() === zeroAddress) {
      return maxFlashNotional(acct, route.pool, ben, ceiling);
    }
    return 0n;
  }

  // multi-hop: binary-search max quote size, then ETH cost → notional
  const maxQuote = await maxFillableFlash(acct, route.pool, HOOK, ben, ceiling, mint, route.bridge);
  if (maxQuote === 0n) return 0n;

  const cost = await simulateFlash(acct, route.pool, HOOK, maxQuote, ceiling, ben, mint, route.bridge);
  if (cost != null && cost > 0n) {
    // notional such that ~4% stake covers full-depth cost (matches multi-hop fee headroom)
    const notional = (cost * 1000n) / 40n;
    return notional > 0n ? notional : maxQuote;
  }
  // sim failed to return cost but fill exists — treat quote size as proxy notional
  return maxQuote;
}

/** Stake that covers ~3.5% fees+impact for a given flash notional. */
export function stakeForFlashNotional(notionalEth: number): number {
  if (!(notionalEth > 0)) return 0;
  return Math.max(notionalEth * 0.035, 1e-6);
}

/** Wei stake covering ~3.5% fees for a notional (no float). */
export function stakeForFlashNotionalWei(notionalWei: bigint): bigint {
  if (notionalWei <= 0n) return 0n;
  const s = (notionalWei * 35n) / 1000n;
  return s > 0n ? s : 1n;
}

/** Soft ceiling under typical RH block gas — leave headroom for base fee / other txs. */
const SPRAY_GAS_CEILING = 28_000_000n;
/** Fallback per-leg gas when estimateGas fails (multi-hop ~450k from live txs). */
const SPRAY_GAS_ETH_LEG = 380_000n;
const SPRAY_GAS_MULTI_LEG = 480_000n;
const SPRAY_GAS_BASE = 200_000n;

type SprayLeg = {
  route: FlashRoute;
  stake: bigint;
  boosted: bigint;
  mint?: Address;
  /** Max flash notional this pool can fill (depth ceiling). */
  maxNotional?: bigint;
};

function feeBpsOf(leg: Pick<SprayLeg, "route" | "mint">): bigint {
  return leg.route.bridge && leg.mint ? 40n : 35n;
}

/** Max flash notional a stake can pay for (~3.5–4% fees+impact). */
function maxNotionalForStake(stake: bigint, feeBps: bigint): bigint {
  if (stake === 0n || feeBps === 0n) return 0n;
  return (stake * 1000n) / feeBps;
}

/**
 * Put the whole fee budget on these legs so expected spend ≈ totalEth.
 * Scales flash notional up with stake (unlike old reStake which only shrunk).
 * `wantX` 1–28 scales aggression; 28 = full fee-budget utilization.
 */
function reStakeSpendBudget(legs: SprayLeg[], totalEth: bigint, wantX: number): SprayLeg[] {
  if (legs.length === 0) return [];
  const n = BigInt(legs.length);
  const stakeEach = totalEth / n;
  const wx = BigInt(Math.max(1, Math.min(wantX, 28)));
  return legs.map((l) => {
    const feeBps = feeBpsOf(l);
    const maxByStake = maxNotionalForStake(stakeEach, feeBps);
    // full utilization at wantX=28
    let boosted = (maxByStake * wx) / 28n;
    if (boosted === 0n && stakeEach > 0n) boosted = stakeEach;
    if (l.maxNotional != null && l.maxNotional > 0n && boosted > l.maxNotional) {
      boosted = l.maxNotional;
    }
    if (maxByStake > 0n && boosted > maxByStake) boosted = maxByStake;
    return { ...l, stake: stakeEach, boosted };
  });
}

function packArgs(legs: SprayLeg[], beneficiary: Address) {
  const keys = legs.map((l) => toBatchKey(l.route.pool));
  const quoteIsC0 = legs.map((l) => l.route.quoteIsC0);
  const bridges = legs.map((l) =>
    l.route.bridge ? toBatchKey(l.route.bridge) : toBatchKey(l.route.pool),
  );
  const stakes = legs.map((l) => l.stake);
  const boosts = legs.map((l) => l.boosted);
  const valueIn = stakes.reduce((a, b) => a + b, 0n);
  return {
    keys,
    quoteIsC0,
    bridges,
    stakes,
    boosts,
    valueIn,
    args: [keys, quoteIsC0, bridges, stakes, boosts, beneficiary] as const,
  };
}

function heuristicGas(legs: SprayLeg[]): bigint {
  let g = SPRAY_GAS_BASE;
  for (const l of legs) {
    g += l.route.bridge ? SPRAY_GAS_MULTI_LEG : SPRAY_GAS_ETH_LEG;
  }
  return g;
}

async function estimateSprayGas(
  account: Address,
  legs: SprayLeg[],
  beneficiary: Address,
): Promise<bigint | null> {
  if (legs.length === 0) return null;
  const packed = packArgs(legs, beneficiary);
  try {
    const gas = await client.estimateContractGas({
      account,
      address: SPRAY_BATCH,
      abi: sprayBatchAbi,
      functionName: "sprayFlashRouted",
      args: [...packed.args],
      value: packed.valueIn,
    });
    // 20% pad
    return (gas * 120n) / 100n;
  } catch {
    return null;
  }
}

/**
 * Fit as many prefix legs as possible under SPRAY_GAS_CEILING.
 * Re-allocates the FULL fee budget onto the fitted set (spend what user specified).
 */
async function fitLegsByGas(
  account: Address,
  legs: SprayLeg[],
  totalEth: bigint,
  beneficiary: Address,
  wantX: number,
  onProgress?: SprayProgressFn,
): Promise<{ legs: SprayLeg[]; gasLimit: bigint }> {
  if (legs.length === 0) return { legs: [], gasLimit: SPRAY_GAS_BASE };

  let n = legs.length;
  while (n > 1 && heuristicGas(reStakeSpendBudget(legs.slice(0, n), totalEth, wantX)) > SPRAY_GAS_CEILING) {
    n--;
  }
  onProgress?.({
    step: "gas-pack",
    current: n,
    total: legs.length,
    detail: `heuristic fit ${n}/${legs.length} · budget on ${n}`,
  });

  const fitted = reStakeSpendBudget(legs.slice(0, n), totalEth, wantX);
  let gasLimit = heuristicGas(fitted);
  gasLimit = (gasLimit * 115n) / 100n;

  if (n <= 10) {
    onProgress?.({ step: "gas-pack", current: n, total: legs.length, detail: "estimateGas…" });
    const est = await estimateSprayGas(account, fitted, beneficiary);
    if (est !== null) gasLimit = est;
  }

  if (gasLimit > SPRAY_GAS_CEILING) gasLimit = SPRAY_GAS_CEILING;
  if (gasLimit < 500_000n) gasLimit = 500_000n;
  return { legs: fitted, gasLimit };
}

export type SprayProgress = {
  step: string;
  current?: number;
  total?: number;
  detail?: string;
};
export type SprayProgressFn = (p: SprayProgress) => void;

/** ÷1.4 per step — pool-by-pool recurse until sim clears. */
function boostDown14(x: bigint): bigint {
  // floor(x / 1.4) = floor(x * 5 / 7)
  const y = (x * 5n) / 7n;
  return y > 0n && y < x ? y : x > 1n ? x - 1n : 0n;
}

/**
 * One wallet confirm: multi flash with multi-hop routes.
 *
 * `totalEth` = max total on-chain cost (fees+impact) — **we try to spend this**.
 * Dead/dust books are dropped; the full budget is re-allocated onto fillable legs
 * (deepest first) so flash notional scales up until fees approach the budget.
 *
 * Flash principal is loaned; only net cost is spent; unused stake refunds.
 */
export async function batchSprayFlashEqual(
  account: Address,
  routes: FlashRoute[],
  totalEth: bigint,
  boostX: number,
  beneficiary: Address,
  mints?: Address[],
  onProgress?: SprayProgressFn,
): Promise<`0x${string}`> {
  await connect();

  // ×28 = full fee-budget utilization (~3.5–4% of notional = stake)
  const wantX = Math.max(1, Math.min(Math.floor(Number(boostX) || 1), 28));
  if (routes.length === 0) throw new Error("no flash routes in selection");
  if (totalEth === 0n) throw new Error("budget too small");

  const notes: string[] = [];

  /** Sim one leg at (boosted, stake). */
  async function trySim(
    route: FlashRoute,
    mint: Address | undefined,
    boosted: bigint,
    stake: bigint,
  ): Promise<boolean> {
    if (boosted === 0n || stake === 0n) return false;
    const p = route.pool;
    if (!route.bridge && p.currency0.toLowerCase() === zeroAddress) {
      return (await simFlashCost(account, p, boosted, stake, beneficiary)) !== null;
    }
    return (
      (await simulateFlash(account, p, HOOK, boosted, stake, beneficiary, mint, route.bridge)) !==
      null
    );
  }

  /**
   * Probe max fillable notional with the FULL budget as cost cap.
   * Depth is the only limit — we don't equal-split yet.
   */
  async function probeDepth(
    route: FlashRoute,
    mint: Address | undefined,
  ): Promise<SprayLeg | null> {
    const feeBps = route.bridge && mint ? 40n : 35n;
    // fat stake = whole budget so one deep pool can absorb everything
    const fatStake = totalEth;
    let hi = maxNotionalForStake(fatStake, feeBps);
    if (hi === 0n) return null;

    // confirm anything fills
    let probe = hi / 1000n || 1n;
    if (!(await trySim(route, mint, probe, fatStake))) {
      // try a few dust sizes — freshly kickstarted books
      let any = false;
      for (const s of [1000n, 10n ** 6n, 10n ** 9n, 10n ** 12n, 10n ** 15n]) {
        if (await trySim(route, mint, s, fatStake)) {
          probe = s;
          any = true;
          break;
        }
      }
      if (!any) {
        notes.push(`${route.label}: no fill`);
        return null;
      }
    }

    // binary search max notional under fat stake
    let lo = probe;
    let top = hi;
    for (let i = 0; i < 20; i++) {
      const mid = (lo + top) / 2n;
      if (mid <= lo) break;
      if (await trySim(route, mint, mid, fatStake)) lo = mid;
      else top = mid;
    }
    if (lo === 0n) {
      notes.push(`${route.label}: depth 0`);
      return null;
    }
    return {
      route,
      mint,
      stake: fatStake,
      boosted: lo,
      maxNotional: lo,
    };
  }

  const CONC = 8;
  onProgress?.({
    step: "size",
    current: 0,
    total: routes.length,
    detail: "probing depth (full budget cap)…",
  });

  const probed: SprayLeg[] = [];
  for (let i = 0; i < routes.length; i += CONC) {
    const slice = routes.slice(i, i + CONC);
    const part = await Promise.all(slice.map((route, j) => probeDepth(route, mints?.[i + j])));
    for (const leg of part) {
      if (leg) probed.push(leg);
    }
    onProgress?.({
      step: "size",
      current: Math.min(i + CONC, routes.length),
      total: routes.length,
      detail: `depth ${Math.min(i + CONC, routes.length)}/${routes.length} · ${probed.length} fillable`,
    });
  }

  if (probed.length === 0) {
    throw new Error(
      "no routes fillable — multi-hop books need mint-side LP or a mint→quote kickstart " +
        "(quote-only LP sits on the wrong side of price). " +
        (notes.length ? notes.slice(0, 4).join("; ") : "run KickstartOrSeedMintFlash with MINT bags"),
    );
  }

  // Deepest first — budget dumps into books that can actually absorb fees
  probed.sort((a, b) => ((b.maxNotional ?? 0n) > (a.maxNotional ?? 0n) ? 1 : -1));

  /**
   * Greedy: assign stake so each leg spends up to what its depth can absorb,
   * walking deepest→shallowest until the full budget is placed (or books run out).
   */
  function allocateBudget(pool: SprayLeg[], budget: bigint): SprayLeg[] {
    let remaining = budget;
    const out: SprayLeg[] = [];
    for (const c of pool) {
      if (remaining === 0n) break;
      const feeBps = feeBpsOf(c);
      const maxN = c.maxNotional ?? c.boosted;
      if (maxN === 0n) continue;
      // fees this pool can absorb at full depth (+20% impact pad)
      let maxCost = (maxN * feeBps) / 1000n;
      maxCost = (maxCost * 120n) / 100n;
      if (maxCost === 0n) maxCost = 1n;
      const stake = remaining < maxCost ? remaining : maxCost;
      if (stake === 0n) continue;
      let boosted = maxNotionalForStake(stake, feeBps);
      // scale by wantX (28 = full)
      boosted = (boosted * BigInt(wantX)) / 28n;
      if (boosted === 0n) boosted = stake;
      if (boosted > maxN) boosted = maxN;
      const maxByStake = maxNotionalForStake(stake, feeBps);
      if (boosted > maxByStake) boosted = maxByStake;
      out.push({ ...c, stake, boosted, maxNotional: maxN });
      remaining -= stake;
    }
    // leftover budget → dump onto deepest leg (upsizes stake; boosted re-capped)
    if (remaining > 0n && out.length > 0) {
      const d = out[0];
      const feeBps = feeBpsOf(d);
      d.stake += remaining;
      let boosted = maxNotionalForStake(d.stake, feeBps);
      boosted = (boosted * BigInt(wantX)) / 28n;
      if (d.maxNotional != null && boosted > d.maxNotional) boosted = d.maxNotional;
      d.boosted = boosted > 0n ? boosted : d.boosted;
      remaining = 0n;
    }
    return out;
  }

  /** Per-leg ÷1.4 until sim clears at assigned stake. */
  async function hardenLegs(raw: SprayLeg[]): Promise<SprayLeg[]> {
    const ok: SprayLeg[] = [];
    for (const l of raw) {
      let boosted = l.boosted;
      let steps = 0;
      while (boosted > 0n && steps < 22) {
        if (await trySim(l.route, l.mint, boosted, l.stake)) {
          ok.push({ ...l, boosted });
          break;
        }
        const next = boostDown14(boosted);
        if (next === 0n || next >= boosted) {
          notes.push(`${l.route.label}: fail at stake`);
          break;
        }
        boosted = next;
        steps++;
      }
    }
    return ok;
  }

  let working = await hardenLegs(allocateBudget(probed, totalEth));
  if (working.length === 0) {
    throw new Error(
      "books too thin to spend budget — kickstart/seed mint-side LP or pick deeper venues. " +
        notes.slice(0, 3).join("; "),
    );
  }

  onProgress?.({
    step: "size",
    detail: `spend ${working.length} legs · full ${totalEth.toString()} wei budget`,
  });

  // Batch sim fail: shrink notional ÷1.4, re-allocate full budget onto survivors
  let lastErr: unknown = null;
  for (let packTry = 0; packTry < 12; packTry++) {
    onProgress?.({
      step: "gas-pack",
      current: working.length,
      total: routes.length,
      detail:
        packTry === 0
          ? `packing ${working.length} · spending budget…`
          : `batch fail · re-budget (try ${packTry + 1})…`,
    });

    // keep depth order for gas prefix (deepest first)
    working = [...working].sort((a, b) =>
      (b.maxNotional ?? b.boosted) > (a.maxNotional ?? a.boosted) ? 1 : -1,
    );

    const fitted = await fitLegsByGas(
      account,
      working,
      totalEth,
      beneficiary,
      wantX,
      onProgress,
    );
    if (fitted.legs.length === 0) {
      lastErr = new Error("gas fit failed — try fewer targets");
      break;
    }

    // re-harden after budget reallocation (stake grew on fewer legs)
    let packedLegs = await hardenLegs(fitted.legs);
    if (packedLegs.length === 0) {
      lastErr = new Error("sim failed after budget realloc");
      break;
    }
    // if harden dropped some, re-split full budget onto survivors once
    if (packedLegs.length < fitted.legs.length) {
      packedLegs = await hardenLegs(
        reStakeSpendBudget(packedLegs, totalEth, wantX).map((l, i) => ({
          ...l,
          maxNotional: packedLegs[i]?.maxNotional ?? l.maxNotional,
        })),
      );
    }
    if (packedLegs.length === 0) {
      lastErr = new Error("no legs survived harden");
      break;
    }

    // ensure valueIn uses full budget as maxCost (refund unused) — pad stakes to sum totalEth
    {
      const sum = packedLegs.reduce((a, l) => a + l.stake, 0n);
      if (sum < totalEth && packedLegs.length > 0) {
        packedLegs[0] = { ...packedLegs[0], stake: packedLegs[0].stake + (totalEth - sum) };
      }
    }

    const packed = packArgs(packedLegs, beneficiary);
    onProgress?.({
      step: "sign",
      current: packedLegs.length,
      total: routes.length,
      detail: `sim ${packedLegs.length} legs · value ${packed.valueIn.toString()}…`,
    });
    try {
      const { request } = await client.simulateContract({
        account,
        address: SPRAY_BATCH,
        abi: sprayBatchAbi,
        functionName: "sprayFlashRouted",
        args: [...packed.args],
        value: packed.valueIn,
        gas: fitted.gasLimit,
      });
      onProgress?.({ step: "sign", detail: "confirm in wallet…" });
      const tx = await writeContractRh({
        address: request.address,
        abi: request.abi,
        functionName: request.functionName,
        args: request.args,
        value: packed.valueIn,
        account,
        gas: fitted.gasLimit,
      });
      onProgress?.({ step: "mine", detail: "waiting for tx…" });
      await client.waitForTransactionReceipt({ hash: tx });
      if (typeof window !== "undefined") {
        (window as unknown as { __lastSprayFit?: { fit: number; probed: number; gas: string } }).__lastSprayFit =
          {
            fit: packedLegs.length,
            probed: routes.length,
            gas: fitted.gasLimit.toString(),
          };
      }
      return tx;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (/user rejected|denied|cancelled/i.test(msg)) throw sprayErr(e);
      // shrink maxNotional / boosted on each, re-allocate budget next loop
      const shrunk = working
        .map((l) => {
          const b = boostDown14(l.boosted);
          const maxN = l.maxNotional != null ? boostDown14(l.maxNotional) : b;
          return { ...l, boosted: b, maxNotional: maxN > 0n ? maxN : b };
        })
        .filter((l) => l.boosted > 0n);
      if (shrunk.length === 0) throw sprayErr(e);
      working = await hardenLegs(allocateBudget(shrunk, totalEth));
      if (working.length === 0) throw sprayErr(e);
      onProgress?.({
        step: "size",
        detail: `batch sim fail · re-spend on ${working.length} legs`,
      });
    }
  }
  throw sprayErr(lastErr ?? new Error("spray failed after pool shrinks"));
}

/** One wallet confirm: buy+donate per target. stakes.length === pools.length. */
export async function batchSprayDonate(
  account: Address,
  pools: PoolRef[],
  stakes: bigint[],
  donateBps: number,
  beneficiary: Address,
): Promise<`0x${string}`> {
  try {
    return await _batchSprayDonate(account, pools, stakes, donateBps, beneficiary);
  } catch (e) {
    throw sprayErr(e);
  }
}

async function _batchSprayDonate(
  account: Address,
  pools: PoolRef[],
  stakes: bigint[],
  donateBps: number,
  beneficiary: Address,
): Promise<`0x${string}`> {
  if (pools.length === 0 || stakes.length !== pools.length) throw new Error("bad spray args");
  const total = stakes.reduce((a, b) => a + b, 0n);
  const keys = pools.map(toBatchKey);
  const { request } = await client.simulateContract({
    account,
    address: SPRAY_BATCH,
    abi: sprayBatchAbi,
    functionName: "sprayDonate",
    args: [keys, stakes, donateBps, beneficiary],
    value: total,
  });
  const tx = await writeContractRh(request as Record<string, unknown>);
  await client.waitForTransactionReceipt({ hash: tx });
  return tx;
}

/** Dump: one max-approve per token (call ensure once), then one dump tx. */
export async function batchSprayDump(
  account: Address,
  pools: PoolRef[],
  amounts: bigint[],
  beneficiary: Address,
): Promise<`0x${string}`> {
  try {
    if (pools.length === 0 || amounts.length !== pools.length) throw new Error("bad dump args");
    for (let i = 0; i < pools.length; i++) {
      if (amounts[i] > 0n) {
        await ensureAllowance(account, pools[i].currency1 as Address, SPRAY_BATCH, amounts[i]);
      }
    }
    const keys = pools.map(toBatchKey);
    const { request } = await client.simulateContract({
      account,
      address: SPRAY_BATCH,
      abi: sprayBatchAbi,
      functionName: "sprayDump",
      args: [keys, amounts, beneficiary],
    });
    const tx = await writeContractRh(request as Record<string, unknown>);
    await client.waitForTransactionReceipt({ hash: tx });
    return tx;
  } catch (e) {
    throw sprayErr(e);
  }
}
