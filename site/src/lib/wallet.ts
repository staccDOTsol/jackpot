import { createWalletClient, custom, parseAbi, parseEther, parseUnits, zeroAddress, type Address } from "viem";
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
  const wallet = createWalletClient({ chain: robinhood, transport: custom(window.ethereum) });
  const key = ethTokenKey(p.token, p.hooks, p.tickSpacing ?? 60);
  const sqrtPriceX96 = sqrtPriceX96FromTokensPerEth(p.tokensPerEth);
  const { request } = await client.simulateContract({
    account: p.account,
    address: FACTORY,
    abi: factoryAbi,
    functionName: "initializePool",
    args: [key, sqrtPriceX96],
  });
  return wallet.writeContract(request);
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
  const tx = await walletClient().writeContract(request);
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
]);
const erc20Abi = parseAbi([
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
]);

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

async function ensureAllowance(account: Address, token: Address, spender: Address, amount: bigint) {
  if (token === zeroAddress) return;
  const current = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account, spender],
  });
  if (current >= amount) return;
  const tx = await walletClient().writeContract({
    account,
    address: token,
    abi: erc20Abi,
    functionName: "approve",
    args: [spender, amount],
    chain: robinhood,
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
  const tx = await walletClient().writeContract(request);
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
  const tx = await walletClient().writeContract(request);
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
): Promise<bigint | null> {
  if (pool.currency0 !== zeroAddress || boostedSize === 0n) return null;
  try {
    const { result } = await client.simulateContract({
      account,
      address: FLASH_ROUTER,
      abi: flashRouterAbi,
      functionName: "flashPlay",
      args: [toKey(pool, hooks), boostedSize, beneficiary],
      value: stake,
      // isolate the depth check from the caller's real balance: a read-only
      // dry-run with `value` would otherwise revert "insufficient funds"
      // before ever reaching the pool, masking PartialFill.
      stateOverride: [{ address: account, balance: parseEther("100000") }],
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
): Promise<bigint> {
  const stake = ceiling; // cap can't bind; we only care about PartialFill
  let lo = 0n;
  let hi = ceiling;
  // confirm the smallest probe fills at all
  if ((await simulateFlash(account, pool, hooks, ceiling / 1000n || 1n, stake, beneficiary)) === null) return 0n;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2n;
    if (mid === lo) break;
    const ok = (await simulateFlash(account, pool, hooks, mid, stake, beneficiary)) !== null;
    if (ok) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Flash-boosted record attempt: `boostedSize` ETH round-tripped, `stake` caps the cost. */
export async function playFlash(
  account: Address,
  pool: PoolRef,
  hooks: Address,
  boostedSize: bigint,
  stake: bigint,
  beneficiary: Address,
): Promise<`0x${string}`> {
  if (pool.currency0 !== zeroAddress) throw new Error("flash boost needs an ETH-paired pool");
  const { request } = await client.simulateContract({
    account,
    address: FLASH_ROUTER,
    abi: flashRouterAbi,
    functionName: "flashPlay",
    args: [toKey(pool, hooks), boostedSize, beneficiary],
    value: stake,
  });
  const tx = await walletClient().writeContract(request);
  await client.waitForTransactionReceipt({ hash: tx });
  return tx;
}

/* ============ batch spray (1 eth payment / 1 max-approve for dump) ============ */

const sprayBatchAbi = parseAbi([
  "function sprayFlashEqual((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, uint256 boostX, address beneficiary) payable returns (uint256 ethSpent, uint256 ethRefunded)",
  "function sprayFlash((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, uint256[] stakes, uint256[] boostedSizes, address beneficiary) payable returns (uint256 ethSpent, uint256 ethRefunded)",
  "function sprayDonate((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, uint256[] stakes, uint16 donateBps, address beneficiary) payable returns (uint256 ethSpent, uint256 ethRefunded)",
  "function sprayDump((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[] keys, uint256[] amounts, address beneficiary)",
]);

function toBatchKey(pool: PoolRef) {
  return {
    currency0: pool.currency0 as Address,
    currency1: pool.currency1 as Address,
    fee: 0,
    tickSpacing: pool.tickSpacing,
    hooks: HOOK,
  };
}

/** One wallet confirm: multi flash with equal stake = msg.value / N, boost multiplier. */
export async function batchSprayFlashEqual(
  account: Address,
  pools: PoolRef[],
  totalEth: bigint,
  boostX: number,
  beneficiary: Address,
): Promise<`0x${string}`> {
  if (pools.length === 0) throw new Error("no targets");
  const keys = pools.map(toBatchKey);
  const { request } = await client.simulateContract({
    account,
    address: SPRAY_BATCH,
    abi: sprayBatchAbi,
    functionName: "sprayFlashEqual",
    args: [keys, BigInt(boostX), beneficiary],
    value: totalEth,
  });
  const tx = await walletClient().writeContract(request);
  await client.waitForTransactionReceipt({ hash: tx });
  return tx;
}

/** One wallet confirm: buy+donate per target. stakes.length === pools.length. */
export async function batchSprayDonate(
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
  const tx = await walletClient().writeContract(request);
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
  const tx = await walletClient().writeContract(request);
  await client.waitForTransactionReceipt({ hash: tx });
  return tx;
}
