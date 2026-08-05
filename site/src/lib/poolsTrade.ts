/**
 * pools.trade / LiquidityLauncher rails → Jackpot graduation.
 * On-chain quote: IOU or ROBINHOODS. UI quotes ETH via ethQuote.ts.
 * Jackpot pool LP fee MUST be 0; 1% is hookFee.
 */
import {
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  hexToBigInt,
  keccak256,
  parseAbi,
  parseAbiParameters,
  slice,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { client, SWAP_ROUTER } from "./chain";
import { writeContractRh } from "./wallet";

/* ---- Uni Liquidity Launcher (RH) ---- */
export const LIQUIDITY_LAUNCHER: Address = "0x00004c4ccc709Ef590F7C81102C0689F0263D4e9";
export const LBP_STRATEGY: Address = "0x05d552391067389EE44fec3924157ed33F976000";
export const UERC20_FACTORY: Address = "0x000000e200088D55C39a11F609E5F667729ad49b";
export const INITIALIZER_FACTORY: Address = "0x000000001F26a0044BaA66024e7b6599c61963F8";
/** LP position locker used by live Instant launches on RH */
export const POSITION_RECIPIENT: Address = "0xeAC4Ea795160aD48fBB4Dd1E72703030434bd24d";

/* ---- Jackpot (IInitializerHook / LBP-ready) ---- */
/** Self-serve prepareFromInitializer (2026-08-05). Old 0x063b… for legacy launches only. */
export const JACKPOT_HOOK: Address = "0x2f518fE10B762998C9894b9137c6EC6BC4016054";
/** PoolCreatorFactory minted with the self-serve hook deploy. */
export const JACKPOT_FACTORY: Address = "0x6c592465D0168ADB43635Ad5C3F7EC98922CD02e";

/* ---- Quote mints (launch currency) ---- */
export const IOU: Address = "0xf391999FACbEE613D4024191Dd31060540BF0bEd";
export const ROBINHOODS: Address = "0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286";
/** RH wrapped ETH (for display); CCA native auctions use address(0). */
export const WETH_RH: Address = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const NATIVE_ETH: Address = "0x0000000000000000000000000000000000000000";

/** Auction quote: ERC20 IOU/RH, or native ETH (CCA address(0)). */
export type QuoteKind = "IOU" | "ROBINHOODS" | "ETH";

export function quoteAddress(q: QuoteKind): Address {
  if (q === "IOU") return IOU;
  if (q === "ROBINHOODS") return ROBINHOODS;
  return NATIVE_ETH; // Instant-style ETH auction
}

export function quoteLabelOnChain(q: QuoteKind): string {
  if (q === "IOU") return "IOU";
  if (q === "ROBINHOODS") return "ROBINHOODS";
  return "ETH";
}

/**
 * Min currency raised to graduate (wei of quote).
 * IOU / ROBINHOODS are 1e9 total supply → default 2.5% = 25M units.
 * Prefer live `fetchQuoteMarket().suggestedRaise` on create (on-chain supply × 2.5%).
 * ETH floor 0.05 (create form upgrades via ~2.5% of deeper quote mcap).
 */
export function defaultRequiredRaise(q: QuoteKind): bigint {
  if (q === "ETH") return 5n * 10n ** 16n; // 0.05 ETH
  return 25_000_000n * 10n ** 18n; // 2.5% of 1B 18-dec supply
}

export const TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
/**
 * Launch economics (holdsum policy — PF-style, not 50/50 dump):
 * - 80% supply → CCA auction (sold over blocks for quote)
 * - 20% supply → LP reserve (paired with raise on migrate; ≤25% of supply)
 * Never seed LP with half the mint vs a thin raise — nukes auction buyers.
 */
export const AUCTION_SUPPLY_BPS = 8_000n; // 80%
export const LP_RESERVE_BPS = 2_000n; // 20% of total supply into LP on graduate
export const RESERVED_LP = (TOTAL_SUPPLY * LP_RESERVE_BPS) / 10_000n;
export const AUCTION_SUPPLY = TOTAL_SUPPLY - RESERVED_LP;

/** From live Instant launch — full-range-ish plan + 100% LP allocation bracket */
const POSITION_DEFINITIONS =
  "0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000001fffffffffffffffffffffffffffffffffffffffffffffffffffffffffff2761800000000000000000000000000000000000000000000000000000000000d89e800000000000000000000000000000000000000000000000000000000009896800000000000000000000000000000000000000000000000000000000000000000" as Hex;
const LP_ALLOC_SCHEDULE =
  "0x0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000989680" as Hex;
/** MPS total for CCA steps (1e7 = 100%) */
const CCA_MPS = 10_000_000n;

/**
 * Pack auction steps so sum(mps * blockDelta) === 1e7 and sum(blockDelta) === totalBlocks.
 * Each step is 8 bytes BE: (mps << 40) | blockDelta.
 */
function buildAuctionStepsData(totalBlocks: bigint): { data: Hex; blocks: bigint } {
  let blocks = totalBlocks < 1n ? 1n : totalBlocks;
  if (blocks > CCA_MPS) blocks = CCA_MPS;

  const mpsMain = CCA_MPS / blocks;
  const remainder = CCA_MPS % blocks;
  const parts: { mps: bigint; delta: bigint }[] = [];

  if (mpsMain > 0n) {
    const mainBlocks = blocks - remainder;
    if (mainBlocks > 0n) parts.push({ mps: mpsMain, delta: mainBlocks });
    if (remainder > 0n) parts.push({ mps: mpsMain + 1n, delta: remainder });
  } else {
    parts.push({ mps: 1n, delta: CCA_MPS });
    blocks = CCA_MPS;
  }

  let hex = "0x";
  for (const p of parts) {
    const word = (p.mps << 40n) | p.delta;
    hex += word.toString(16).padStart(16, "0");
  }
  return { data: hex as Hex, blocks };
}

const launcherAbi = parseAbi([
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function createToken(address factory, string name, string symbol, uint8 decimals, uint128 initialSupply, address recipient, bytes tokenData) returns (address)",
  "function distributeToken(address token, (address strategy, uint128 amount, bytes configData) distribution, bytes32 salt)",
  "function getGraffiti(address account) view returns (bytes32)",
]);

const uercAbi = parseAbi([
  "function getUERC20Address(string name, string symbol, uint8 decimals, address recipient, bytes32 graffiti) view returns (address)",
]);

const lbpAbi = parseAbi([
  "function migrate(address initializer)",
  "event InitializerCreated(address indexed initializer, (address token, address currency, uint64 migrationBlock, uint128 reservedTokenAmountForLP, address recipient, address positionRecipient, (uint24 fee, int24 tickSpacing, address hook) poolParameters, bytes positionDefinitions, bytes lpAllocationSchedule) migrationParams)",
]);

const hookAbi = parseAbi([
  "function prepareLauncherCreator((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, address creator)",
  "function prepareFromInitializer((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, address initializer)",
  "function owner() view returns (address)",
  "function authorizedInitializer() view returns (address)",
  "function pendingPoolCreators(bytes32 poolId) view returns (address)",
  "function poolCreators(bytes32 poolId) view returns (address)",
]);

const auctionPrepAbi = parseAbi([
  "function tokensRecipient() view returns (address)",
  "function isGraduated() view returns (bool)",
]);

const lbpViewAbi = parseAbi([
  "function initializers(address initializer) view returns ((address token, address currency, uint64 migrationBlock, uint128 reservedTokenAmountForLP, address recipient, address positionRecipient, (uint24 fee, int24 tickSpacing, address hook) poolParameters, bytes positionDefinitions, bytes lpAllocationSchedule))",
  "function registeredPoolIds(bytes32 poolId) view returns (address)",
  "event FundsRecovered(address indexed initializer, address indexed recipient, uint256 tokenReserves)",
  "event Migrated(address indexed initializer, (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96, bytes plan)",
  "event MigrationFailed(address indexed initializer, bytes reason)",
]);

const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
]);

const initCreatedEvent = {
  type: "event",
  name: "InitializerCreated",
  inputs: [
    { name: "initializer", type: "address", indexed: true },
    {
      name: "migrationParams",
      type: "tuple",
      indexed: false,
      components: [
        { name: "token", type: "address" },
        { name: "currency", type: "address" },
        { name: "migrationBlock", type: "uint64" },
        { name: "reservedTokenAmountForLP", type: "uint128" },
        { name: "recipient", type: "address" },
        { name: "positionRecipient", type: "address" },
        {
          name: "poolParameters",
          type: "tuple",
          components: [
            { name: "fee", type: "uint24" },
            { name: "tickSpacing", type: "int24" },
            { name: "hook", type: "address" },
          ],
        },
        { name: "positionDefinitions", type: "bytes" },
        { name: "lpAllocationSchedule", type: "bytes" },
      ],
    },
  ],
} as const;

export interface LaunchCreateArgs {
  account: Address;
  name: string;
  symbol: string;
  quote: QuoteKind;
  /** Auction length in blocks. Prefer hoursToAuctionBlocks() — RH is ~0.1s/block (~36k/h), NOT 2s. */
  auctionBlocks?: number;
  /** Min quote wei to graduate. Default: defaultRequiredRaise(quote). */
  requiredCurrencyRaised?: bigint;
  description?: string;
  website?: string;
  imageUri?: string;
}

export interface LaunchCreateResult {
  tx: Hash;
  token: Address | null;
  initializer: Address | null;
}

function encodeTokenData(description: string, website: string, imageUri: string): Hex {
  // UERC20Metadata — must be a single tuple so abi.decode(data, (UERC20Metadata)) gets the outer 0x20 offset.
  // extraData is bytes (not uint256 tweet id). Wrong shape → Panic(0x41) "Allocated too much memory".
  return encodeAbiParameters(
    parseAbiParameters(
      "(string description, string website, string image, bytes extraData)",
    ),
    [
      {
        description: description || "holdsum launch → Jackpot",
        website: website || "https://holdsum.lol",
        image: imageUri || "",
        extraData: "0x",
      },
    ],
  );
}

/** CCA AuctionParameters for ContinuousClearingAuctionFactory */
function encodeInitializerParams(opts: {
  currency: Address;
  tokensRecipient: Address;
  fundsRecipient: Address;
  startBlock: bigint;
  endBlock: bigint;
  claimBlock: bigint;
  requiredCurrencyRaised: bigint;
  auctionStepsData: Hex;
}): Hex {
  // tickSpacing / floorPrice from live Instant Q96 defaults (price grid)
  const tickSpacingQ96 = 0x15fd7fe17964955fn;
  const floorPrice = 0x89705f4136b4a591cn;
  // Single-tuple encode — factory does abi.decode(configData, (AuctionParameters)).
  // Flat multi-arg encode works only when currency==address(0); non-ETH currencies are misread as offsets → OOM.
  return encodeAbiParameters(
    parseAbiParameters([
      "(address currency, address tokensRecipient, address fundsRecipient, uint64 startBlock, uint64 endBlock, uint64 claimBlock, uint256 tickSpacing, address validationHook, uint256 floorPrice, uint128 requiredCurrencyRaised, bytes auctionStepsData)",
    ]),
    [
      {
        currency: opts.currency,
        tokensRecipient: opts.tokensRecipient,
        fundsRecipient: opts.fundsRecipient,
        startBlock: opts.startBlock,
        endBlock: opts.endBlock,
        claimBlock: opts.claimBlock,
        tickSpacing: tickSpacingQ96,
        validationHook: "0x0000000000000000000000000000000000000000",
        floorPrice,
        requiredCurrencyRaised: opts.requiredCurrencyRaised,
        auctionStepsData: opts.auctionStepsData,
      },
    ],
  );
}

function encodeConfigData(opts: {
  token: Address;
  currency: Address;
  migrationBlock: bigint;
  reservedLp: bigint;
  recipient: Address;
  positionRecipient: Address;
  tokensRecipient: Address;
  startBlock: bigint;
  endBlock: bigint;
  claimBlock: bigint;
  requiredCurrencyRaised: bigint;
  auctionStepsData: Hex;
}): Hex {
  const poolParameters = {
    fee: 0, // Jackpot requires zero LP fee; 1% is hookFee
    tickSpacing: 60,
    hook: JACKPOT_HOOK,
  };
  const mp = {
    token: opts.token,
    currency: opts.currency,
    migrationBlock: opts.migrationBlock,
    reservedTokenAmountForLP: opts.reservedLp,
    recipient: opts.recipient,
    positionRecipient: opts.positionRecipient,
    poolParameters,
    positionDefinitions: POSITION_DEFINITIONS,
    lpAllocationSchedule: LP_ALLOC_SCHEDULE,
  };
  const initP = encodeInitializerParams({
    currency: opts.currency,
    tokensRecipient: opts.tokensRecipient,
    fundsRecipient: "0x0000000000000000000000000000000000000001",
    startBlock: opts.startBlock,
    endBlock: opts.endBlock,
    claimBlock: opts.claimBlock,
    requiredCurrencyRaised: opts.requiredCurrencyRaised,
    auctionStepsData: opts.auctionStepsData,
  });
  return encodeAbiParameters(
    parseAbiParameters([
      "(address token, address currency, uint64 migrationBlock, uint128 reservedTokenAmountForLP, address recipient, address positionRecipient, (uint24 fee, int24 tickSpacing, address hook) poolParameters, bytes positionDefinitions, bytes lpAllocationSchedule)",
      "bytes initializerParams",
    ]),
    [mp, initP],
  );
}

export async function predictTokenAddress(
  name: string,
  symbol: string,
  creator: Address,
): Promise<Address> {
  const graffiti = await client.readContract({
    address: LIQUIDITY_LAUNCHER,
    abi: launcherAbi,
    functionName: "getGraffiti",
    args: [creator],
  });
  return getAddress(
    await client.readContract({
      address: UERC20_FACTORY,
      abi: uercAbi,
      functionName: "getUERC20Address",
      args: [name, symbol, 18, LIQUIDITY_LAUNCHER, graffiti], // salt uses factory msg.sender = launcher
    }),
  );
}

/** Create token + LBP distribute → Jackpot hook, quote = IOU|ROBINHOODS|ETH. */
export async function createPoolsTradeLaunch(a: LaunchCreateArgs): Promise<LaunchCreateResult> {
  if (!window.ethereum) throw new Error("no wallet");
  const bn = await client.getBlockNumber();
  // Default ~1h wall-clock on RH (~0.1s blocks → ~36_000 blocks/h). Old 1800 was ~3 minutes.
  const requested = BigInt(a.auctionBlocks ?? 36_000);
  const { data: auctionStepsData, blocks: auctionBlocks } = buildAuctionStepsData(requested);
  const startBlock = bn + 2n;
  const endBlock = startBlock + auctionBlocks;
  const migrationBlock = endBlock + 1n;
  const claimBlock = migrationBlock;

  const currency = quoteAddress(a.quote);
  const required =
    a.requiredCurrencyRaised != null && a.requiredCurrencyRaised > 0n
      ? a.requiredCurrencyRaised
      : defaultRequiredRaise(a.quote);
  const token = await predictTokenAddress(a.name, a.symbol, a.account);

  const tokenData = encodeTokenData(
    a.description ?? `${a.name} — holdsum × Jackpot`,
    a.website ?? "https://holdsum.lol",
    a.imageUri ?? "",
  );

  const createCall = encodeFunctionData({
    abi: launcherAbi,
    functionName: "createToken",
    args: [UERC20_FACTORY, a.name, a.symbol, 18, TOTAL_SUPPLY, LIQUIDITY_LAUNCHER, tokenData],
  });

  const configData = encodeConfigData({
    token,
    currency,
    migrationBlock,
    reservedLp: RESERVED_LP,
    recipient: a.account,
    positionRecipient: POSITION_RECIPIENT,
    tokensRecipient: a.account,
    startBlock,
    endBlock,
    claimBlock,
    requiredCurrencyRaised: required,
    auctionStepsData,
  });

  const salt = keccak256(
    encodePacked(["address", "string", "uint256"], [a.account, a.symbol, bn]),
  ) as Hex;

  const distCall = encodeFunctionData({
    abi: launcherAbi,
    functionName: "distributeToken",
    args: [
      token,
      {
        strategy: LBP_STRATEGY,
        amount: TOTAL_SUPPLY,
        configData,
      },
      salt,
    ],
  });

  let request;
  try {
    ({ request } = await client.simulateContract({
      account: a.account,
      address: LIQUIDITY_LAUNCHER,
      abi: launcherAbi,
      functionName: "multicall",
      args: [[createCall, distCall]],
    }));
  } catch (e: unknown) {
    const err = e as { shortMessage?: string; message?: string; cause?: { reason?: string; data?: { message?: string } } };
    const reason =
      err?.cause?.reason ||
      err?.cause?.data?.message ||
      err?.shortMessage ||
      err?.message ||
      "multicall reverted";
    throw new Error(String(reason).slice(0, 280));
  }
  const tx = await writeContractRh(request as Record<string, unknown>);
  const receipt = await client.waitForTransactionReceipt({ hash: tx });

  let initializer: Address | null = null;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== LBP_STRATEGY.toLowerCase()) continue;
    try {
      const d = decodeEventLog({ abi: [initCreatedEvent], data: log.data, topics: log.topics });
      if (d.eventName === "InitializerCreated") {
        initializer = d.args.initializer as Address;
        break;
      }
    } catch {
      /* */
    }
  }

  return { tx, token, initializer };
}

export interface ListedLaunch {
  initializer: Address;
  token: Address;
  currency: Address;
  migrationBlock: bigint;
  reservedLp: bigint;
  recipient: Address;
  fee: number;
  tickSpacing: number;
  hook: Address;
  blockNumber: bigint;
  txHash: Hash;
}

const JACKPOT_HOOK_DEPLOY_BLOCK = 28102465n;

/** Scan LBPStrategy InitializerCreated for Jackpot-hook launches. */
export async function listJackpotLaunches(fromBlock?: bigint): Promise<ListedLaunch[]> {
  const latest = await client.getBlockNumber();
  // default window: from hook deploy or last ~200k blocks (Alchemy getLogs caps)
  const start =
    fromBlock ??
    (latest > JACKPOT_HOOK_DEPLOY_BLOCK + 200_000n ? latest - 200_000n : JACKPOT_HOOK_DEPLOY_BLOCK);
  const logs = await client.getContractEvents({
    address: LBP_STRATEGY,
    abi: [initCreatedEvent],
    eventName: "InitializerCreated",
    fromBlock: start,
    toBlock: latest,
  });

  const out: ListedLaunch[] = [];
  for (const log of logs) {
    try {
      const initializer = getAddress(log.args.initializer as Address);
      const mp = log.args.migrationParams as {
        token: Address;
        currency: Address;
        migrationBlock: bigint;
        reservedTokenAmountForLP: bigint;
        recipient: Address;
        poolParameters: { fee: number; tickSpacing: number; hook: Address };
      };
      if (!mp?.poolParameters?.hook) continue;
      if (mp.poolParameters.hook.toLowerCase() !== JACKPOT_HOOK.toLowerCase()) continue;
      out.push({
        initializer,
        token: getAddress(mp.token),
        currency: getAddress(mp.currency),
        migrationBlock: BigInt(mp.migrationBlock),
        reservedLp: BigInt(mp.reservedTokenAmountForLP),
        recipient: getAddress(mp.recipient),
        fee: Number(mp.poolParameters.fee),
        tickSpacing: Number(mp.poolParameters.tickSpacing),
        hook: getAddress(mp.poolParameters.hook),
        blockNumber: log.blockNumber ?? 0n,
        txHash: log.transactionHash!,
      });
    } catch {
      /* skip malformed */
    }
  }
  return out.reverse(); // newest first
}

/** Sort currencies for PoolKey (fee 0 · tick 60 · Jackpot hook). */
export function poolKeyFor(token: Address, currency: Address) {
  const t = getAddress(token);
  const c = getAddress(currency);
  const [currency0, currency1] = t.toLowerCase() < c.toLowerCase() ? [t, c] : [c, t];
  return {
    currency0: currency0 as Address,
    currency1: currency1 as Address,
    fee: 0,
    tickSpacing: 60,
    hooks: JACKPOT_HOOK,
  };
}

/** v4 PoolId = keccak256(abi.encode(PoolKey)). */
export function poolIdFor(token: Address, currency: Address): Hex {
  const key = poolKeyFor(token, currency);
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters("address, address, uint24, int24, address"),
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

export type MigrationStatus =
  | { state: "not-registered" }
  | { state: "too-early"; migrationBlock: bigint; now: bigint }
  | { state: "ready"; migrationBlock: bigint; needsPrepare: boolean; canPrepare: boolean; hookOwner: Address }
  | { state: "already-migrated" }
  | { state: "already-recovered"; recipient: Address; txHash?: Hash }
  | { state: "pool-id-cleared"; hint: string };

/** Read LBP + Jackpot readiness before anyone clicks migrate. */
export async function readMigrationStatus(
  initializer: Address,
  token: Address,
  currency: Address,
  account?: Address | null,
): Promise<MigrationStatus> {
  const now = await client.getBlockNumber();
  const poolId = poolIdFor(token, currency);

  let migrationBlock = 0n;
  try {
    const mp = await client.readContract({
      address: LBP_STRATEGY,
      abi: lbpViewAbi,
      functionName: "initializers",
      args: [initializer],
    });
    migrationBlock = BigInt(mp.migrationBlock);
  } catch {
    return { state: "not-registered" };
  }
  if (migrationBlock === 0n) return { state: "not-registered" };

  // one-shot reservation — zero means migrate already ran (success or FundsRecovered)
  let registered: Address = "0x0000000000000000000000000000000000000000";
  try {
    registered = getAddress(
      await client.readContract({
        address: LBP_STRATEGY,
        abi: lbpViewAbi,
        functionName: "registeredPoolIds",
        args: [poolId],
      }),
    );
  } catch {
    /* */
  }

  if (registered.toLowerCase() !== initializer.toLowerCase()) {
    // Check history: FundsRecovered vs Migrated
    const fromBlock = now > 200_000n ? now - 200_000n : 0n;
    try {
      const recovered = await client.getContractEvents({
        address: LBP_STRATEGY,
        abi: lbpViewAbi,
        eventName: "FundsRecovered",
        args: { initializer },
        fromBlock,
        toBlock: now,
      });
      if (recovered.length > 0) {
        const last = recovered[recovered.length - 1]!;
        return {
          state: "already-recovered",
          recipient: getAddress(last.args.recipient as Address),
          txHash: last.transactionHash,
        };
      }
    } catch {
      /* */
    }
    try {
      const migrated = await client.getContractEvents({
        address: LBP_STRATEGY,
        abi: lbpViewAbi,
        eventName: "Migrated",
        args: { initializer },
        fromBlock,
        toBlock: now,
      });
      if (migrated.length > 0) return { state: "already-migrated" };
    } catch {
      /* */
    }
    return {
      state: "pool-id-cleared",
      hint: "LBP already consumed this initializer (migrate one-shot). Re-migrate will revert InitializerNotRegistered.",
    };
  }

  if (now < migrationBlock) {
    return { state: "too-early", migrationBlock, now };
  }

  // Jackpot: beforeInitialize requires pendingPoolCreators[poolId]
  let pending: Address = "0x0000000000000000000000000000000000000000";
  let finalized: Address = "0x0000000000000000000000000000000000000000";
  let hookOwner: Address = "0x0000000000000000000000000000000000000000";
  try {
    const [p, f, o] = await Promise.all([
      client.readContract({
        address: JACKPOT_HOOK,
        abi: hookAbi,
        functionName: "pendingPoolCreators",
        args: [poolId],
      }),
      client.readContract({
        address: JACKPOT_HOOK,
        abi: hookAbi,
        functionName: "poolCreators",
        args: [poolId],
      }),
      client.readContract({ address: JACKPOT_HOOK, abi: hookAbi, functionName: "owner" }),
    ]);
    pending = getAddress(p as Address);
    finalized = getAddress(f as Address);
    hookOwner = getAddress(o as Address);
  } catch {
    /* */
  }

  const zero = "0x0000000000000000000000000000000000000000";
  const needsPrepare = pending === zero && finalized === zero;

  // Self-serve: auction tokensRecipient or hook owner can prepare (new hook: prepareFromInitializer)
  let tokensRecipient: Address = zero;
  try {
    tokensRecipient = getAddress(
      await client.readContract({
        address: initializer,
        abi: auctionPrepAbi,
        functionName: "tokensRecipient",
      }),
    );
  } catch {
    /* */
  }
  const canPrepare =
    !!account &&
    (account.toLowerCase() === hookOwner.toLowerCase() ||
      (tokensRecipient !== zero && account.toLowerCase() === tokensRecipient.toLowerCase()));

  return { state: "ready", migrationBlock, needsPrepare, canPrepare, hookOwner };
}

/**
 * Pre-register Jackpot creator so LBP.migrate can init the pool.
 * 1) prepareFromInitializer (new hook — CCA tokensRecipient self-serve)
 * 2) prepareLauncherCreator as self/owner (new hook allows creator==msg.sender)
 */
export async function prepareJackpotCreator(
  account: Address,
  token: Address,
  currency: Address,
  creator: Address,
  initializer?: Address,
) {
  if (!window.ethereum) throw new Error("no wallet");
  const key = poolKeyFor(token, currency);

  if (initializer) {
    try {
      const { request } = await client.simulateContract({
        account,
        address: JACKPOT_HOOK,
        abi: hookAbi,
        functionName: "prepareFromInitializer",
        args: [key, initializer],
      });
      return writeContractRh(request as Record<string, unknown>);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Real business reverts — surface them
      if (
        /NotAuctionTokensRecipient|AuctionNotGraduated|PoolKeyTokenMismatch|PoolCreatorAlreadyFinalized|InvalidPoolHook|PoolMustHaveZeroLPFee/i.test(
          msg,
        )
      ) {
        throw new Error(explainMigrateError(e));
      }
      // Missing selector on old hook → fall through to prepareLauncherCreator
    }
  }

  const who = creator;
  try {
    const { request } = await client.simulateContract({
      account,
      address: JACKPOT_HOOK,
      abi: hookAbi,
      functionName: "prepareLauncherCreator",
      args: [key, who],
    });
    return writeContractRh(request as Record<string, unknown>);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/OnlyLauncherOrOwner/i.test(msg)) {
      throw new Error(
        `This Jackpot hook still needs owner prepare (or deploy self-serve hook). Connect creator ${short(who)} after hook upgrade, or owner prepares.`,
      );
    }
    throw new Error(explainMigrateError(e));
  }
}

function short(a: string) {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

/** Decode common LBP/Jackpot migrate reverts into human text. */
export function explainMigrateError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/0x8581b481|InitializerNotRegistered/i.test(msg)) {
    return "migrate one-shot already used (InitializerNotRegistered). If MigrationFailed earlier, LP was recovered to recipient — cannot re-migrate.";
  }
  if (/OnlyLauncherOrOwner|NotAuctionTokensRecipient|connect the launch creator/i.test(msg)) {
    return msg.split("\n")[0]!.slice(0, 240);
  }
  if (/AuctionNotGraduated/i.test(msg)) {
    return "auction not graduated yet — cannot prepare/migrate";
  }
  if (/PoolCreatorNotRegistered|0x/i.test(msg) && /HookCallFailed|WrappedError|90bfb865/i.test(msg)) {
    return "Jackpot hook blocked pool init (creator not prepared). Owner must prepareLauncherCreator before migrate — otherwise LBP dumps LP reserves.";
  }
  if (/MigrationNotYetAllowed/i.test(msg)) {
    return "migration block not reached yet";
  }
  return msg.split("\n")[0]!.slice(0, 220);
}

/**
 * Safe migrate: refuse if already recovered / not prepared.
 * Never call migrate without Jackpot pending creator (prevents FundsRecovered dump).
 */
export async function migrateLaunch(account: Address, initializer: Address, token: Address, currency: Address): Promise<Hash> {
  if (!window.ethereum) throw new Error("no wallet");

  const st = await readMigrationStatus(initializer, token, currency, account);
  if (st.state === "already-recovered") {
    throw new Error(
      `already recovered — LP sent to ${short(st.recipient)}. No second migrate.${st.txHash ? ` tx ${st.txHash.slice(0, 12)}…` : ""}`,
    );
  }
  if (st.state === "already-migrated") {
    throw new Error("already migrated to Jackpot pool");
  }
  if (st.state === "pool-id-cleared") {
    throw new Error(st.hint);
  }
  if (st.state === "not-registered") {
    throw new Error("initializer not registered on LBP strategy");
  }
  if (st.state === "too-early") {
    throw new Error(`wait until block ${st.migrationBlock.toString()} (now ${st.now.toString()})`);
  }
  if (st.state === "ready" && st.needsPrepare) {
    if (!st.canPrepare) {
      throw new Error(
        `Jackpot pool creator not prepared. Only hook owner ${short(st.hookOwner)} can prepareLauncherCreator — do NOT migrate without it (dumps LP).`,
      );
    }
    // owner path: prepare then migrate
    // caller should have prepared; double-check
  }

  // Final gate: pending or finalized creator must exist
  const poolId = poolIdFor(token, currency);
  const [pending, finalized] = await Promise.all([
    client.readContract({
      address: JACKPOT_HOOK,
      abi: hookAbi,
      functionName: "pendingPoolCreators",
      args: [poolId],
    }),
    client.readContract({
      address: JACKPOT_HOOK,
      abi: hookAbi,
      functionName: "poolCreators",
      args: [poolId],
    }),
  ]);
  const zero = "0x0000000000000000000000000000000000000000";
  if (
    (pending as string).toLowerCase() === zero &&
    (finalized as string).toLowerCase() === zero
  ) {
    throw new Error(
      "abort migrate: no Jackpot creator registered for this pool — migrate would fail and dump LP reserves to recipient",
    );
  }

  try {
    const { request } = await client.simulateContract({
      account,
      address: LBP_STRATEGY,
      abi: lbpAbi,
      functionName: "migrate",
      args: [initializer],
    });
    return writeContractRh(request as Record<string, unknown>);
  } catch (e) {
    throw new Error(explainMigrateError(e));
  }
}

export async function readErc20Meta(token: Address) {
  const [name, symbol, decimals] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "name" }).catch(() => "???"),
    client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "???"),
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
  ]);
  return { name: name as string, symbol: symbol as string, decimals: Number(decimals) };
}

const uercMetaAbi = parseAbi([
  "function metadata() view returns (string description, string website, string image)",
  "function tokenURI() view returns (string)",
]);

/** UERC20 launch metadata (description / website / image) + ERC20 name/symbol. */
export async function readLaunchTokenMeta(token: Address): Promise<{
  name: string;
  symbol: string;
  decimals: number;
  description: string;
  website: string;
  image: string;
}> {
  const base = await readErc20Meta(token);
  let description = "";
  let website = "";
  let image = "";
  try {
    const m = await client.readContract({
      address: token,
      abi: uercMetaAbi,
      functionName: "metadata",
    });
    description = String(m[0] ?? "");
    website = String(m[1] ?? "");
    image = String(m[2] ?? "");
  } catch {
    try {
      const uri = await client.readContract({
        address: token,
        abi: uercMetaAbi,
        functionName: "tokenURI",
      });
      if (typeof uri === "string" && uri.startsWith("data:application/json;base64,")) {
        const json = JSON.parse(atob(uri.slice("data:application/json;base64,".length))) as {
          description?: string;
          website?: string;
          image?: string;
        };
        description = json.description ?? "";
        website = json.website ?? "";
        image = json.image ?? "";
      }
    } catch {
      /* plain ERC20 */
    }
  }
  return { ...base, description, website, image };
}

/**
 * Robinhood Chain block rate — measure from recent timestamps.
 * Live RH is ~0.1s/block (~36_000 blocks/hour), NOT Ethereum's ~12s or a 2s guess.
 */
export async function estimateRhBlocksPerHour(): Promise<number> {
  const latest = await client.getBlockNumber();
  const span = 500n;
  if (latest <= span) return 36_000;
  const [a, b] = await Promise.all([
    client.getBlock({ blockNumber: latest - span }),
    client.getBlock({ blockNumber: latest }),
  ]);
  const dt = Number(b.timestamp - a.timestamp);
  if (dt <= 0) return 36_000;
  const secPerBlock = dt / Number(span);
  const perHour = Math.round(3600 / secPerBlock);
  // clamp: RH should sit roughly 10k–80k/h; avoid garbage on RPC glitches
  return Math.min(80_000, Math.max(5_000, perHour));
}

/** Wall-clock hours → auction block count using live RH block time. */
export async function hoursToAuctionBlocks(hours: number): Promise<{ blocks: number; blocksPerHour: number }> {
  const h = Number.isFinite(hours) && hours > 0 ? hours : 1;
  const blocksPerHour = await estimateRhBlocksPerHour();
  const blocks = Math.max(100, Math.floor(h * blocksPerHour));
  return { blocks, blocksPerHour };
}

export async function readQuoteBalance(quote: QuoteKind, owner: Address): Promise<bigint> {
  if (quote === "ETH") {
    return client.getBalance({ address: owner });
  }
  return client.readContract({
    address: quoteAddress(quote),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [owner],
  });
}

/** Canonical Permit2 — CCA pulls ERC20 quote via permit2TransferFrom. */
export const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

const auctionViewAbi = parseAbi([
  "function isGraduated() view returns (bool)",
  "function endBlock() view returns (uint64)",
  "function startBlock() view returns (uint64)",
  "function claimBlock() view returns (uint64)",
  "function currencyRaised() view returns (uint256)",
  "function remainingSupply() view returns (uint256)",
  "function sumCurrencyDemandAboveClearingQ96() view returns (uint256)",
  "function token() view returns (address)",
  "function currency() view returns (address)",
  "function floorPrice() view returns (uint256)",
  "function clearingPrice() view returns (uint256)",
  "function tickSpacing() view returns (uint256)",
  "function MAX_BID_PRICE() view returns (uint256)",
  "function submitBid(uint256 maxPriceQ96, uint128 amount, address owner, bytes hookData) payable returns (uint256)",
  "function exitBid(uint256 bidId)",
  // on-chain event uses uint128 amount (not uint256)
  "event BidSubmitted(uint256 indexed id, address indexed owner, uint256 price, uint128 amount)",
]);

const permit2Abi = parseAbi([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  "function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
]);

export interface AuctionStatus {
  graduated: boolean;
  startBlock: bigint;
  endBlock: bigint;
  claimBlock: bigint;
  /** Cleared currency so far (checkpointed) — NOT total bid demand. */
  currencyRaised: bigint;
  /**
   * On-chain graduation threshold (wei). CCA stores it as internal immutable
   * REQUIRED_CURRENCY_RAISED_Q96X7 — recovered from runtime bytecode (no public getter).
   * null if we can't recover it.
   */
  requiredCurrencyRaised: bigint | null;
  remainingSupply: bigint;
  /** Rough active demand above clearing in quote wei (sumDemandQ96 >> 96). */
  demandQuoteApprox: bigint;
  now: bigint;
  /** Auction window finished (now >= endBlock). */
  ended: boolean;
  phase: "upcoming" | "live" | "ended-failed" | "ended-graduated";
  currency: Address;
  token: Address;
  floorPrice: bigint;
  clearingPrice: bigint;
  tickSpacing: bigint;
  maxBidPrice: bigint;
  /** One tick above clearing (valid maxPrice for submitBid). */
  defaultMaxPrice: bigint;
}

/**
 * Recover requiredCurrencyRaised from CCA runtime bytecode.
 * Constructor stores `REQUIRED_CURRENCY_RAISED_Q96X7 = (required << 96) * 1e7`
 * as an internal immutable (no public getter). The scaled value appears as
 * PUSH32 immediates; reverse: required = q96x7 / (2^96 * 1e7).
 */
export async function readRequiredCurrencyRaised(initializer: Address): Promise<bigint | null> {
  try {
    const code = await client.getCode({ address: initializer });
    if (!code || code === "0x" || code.length < 10) return null;
    const hex = code.slice(2).toLowerCase();
    const scale = (1n << 96n) * 10_000_000n; // Q96 * MPS
    const counts = new Map<string, { wei: bigint; n: number }>();
    for (let i = 0; i + 64 <= hex.length; i += 2) {
      const word = hex.slice(i, i + 64);
      if (word === "0".repeat(64)) continue;
      let n: bigint;
      try {
        n = BigInt(`0x${word}`);
      } catch {
        continue;
      }
      if (n < scale) continue;
      if (n % scale !== 0n) continue;
      const wei = n / scale;
      // sensible raise band: 1e-6 → 1e9 whole units (18-dec)
      if (wei < 10n ** 12n || wei > 10n ** 27n) continue;
      const k = wei.toString();
      const prev = counts.get(k);
      if (prev) prev.n += 1;
      else counts.set(k, { wei, n: 1 });
    }
    let best: { wei: bigint; n: number } | null = null;
    for (const v of counts.values()) {
      if (!best || v.n > best.n) best = v;
    }
    return best?.wei ?? null;
  } catch {
    return null;
  }
}

/** On-chain CCA state for an initializer. No demo values. */
export async function readAuctionStatus(initializer: Address): Promise<AuctionStatus> {
  const now = await client.getBlockNumber();
  const [
    graduated,
    startBlock,
    endBlock,
    claimBlock,
    currencyRaised,
    remainingSupply,
    demandQ96,
    currency,
    token,
    floorPrice,
    clearingPrice,
    tickSpacing,
    maxBidPrice,
  ] = await Promise.all([
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "isGraduated" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "startBlock" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "endBlock" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "claimBlock" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "currencyRaised" }),
    client
      .readContract({ address: initializer, abi: auctionViewAbi, functionName: "remainingSupply" })
      .catch(() => 0n),
    client
      .readContract({
        address: initializer,
        abi: auctionViewAbi,
        functionName: "sumCurrencyDemandAboveClearingQ96",
      })
      .catch(() => 0n),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "currency" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "token" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "floorPrice" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "clearingPrice" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "tickSpacing" }),
    client.readContract({ address: initializer, abi: auctionViewAbi, functionName: "MAX_BID_PRICE" }),
  ]);
  const ended = now >= endBlock;
  let phase: AuctionStatus["phase"] = "live";
  if (now < startBlock) phase = "upcoming";
  else if (!ended) phase = "live";
  else if (graduated) phase = "ended-graduated";
  else phase = "ended-failed";

  const viewClear = BigInt(clearingPrice);
  const tick = BigInt(tickSpacing);
  const maxP = BigInt(maxBidPrice);
  const floor = BigInt(floorPrice);

  // View clearingPrice lags in-tx checkpoint (after bids, sim uses higher clear).
  // eth_call checkpoint() for effective clear without writing state.
  let clear = viewClear;
  try {
    const eff = await readCheckpointClearing(initializer);
    if (eff > clear) clear = eff;
  } catch {
    /* keep view */
  }

  // Default max for UI/ape = aggressive (near MAX) so bids fill first and stay in range.
  const defaultMaxPrice = aggressiveFillMaxPrice(floor, clear, tick, maxP);

  const requiredCurrencyRaised = await readRequiredCurrencyRaised(initializer);

  return {
    graduated: Boolean(graduated),
    startBlock: BigInt(startBlock),
    endBlock: BigInt(endBlock),
    claimBlock: BigInt(claimBlock),
    currencyRaised: BigInt(currencyRaised),
    requiredCurrencyRaised,
    remainingSupply: BigInt(remainingSupply),
    demandQuoteApprox: BigInt(demandQ96) >> 96n,
    now,
    ended,
    phase,
    currency: getAddress(currency as Address),
    token: getAddress(token as Address),
    floorPrice: floor,
    clearingPrice: clear, // effective (checkpoint) when available
    tickSpacing: tick,
    maxBidPrice: maxP,
    defaultMaxPrice,
  };
}

/** In-tx clearing from checkpoint() eth_call — first word of Checkpoint struct. */
async function readCheckpointClearing(initializer: Address): Promise<bigint> {
  const data = encodeFunctionData({
    abi: parseAbi(["function checkpoint()"]),
    functionName: "checkpoint",
  });
  const { data: ret } = await client.call({ to: initializer, data });
  if (!ret || ret === "0x" || ret.length < 66) throw new Error("empty checkpoint");
  // abi encode of struct: clearingPrice is first 32-byte word
  return hexToBigInt(slice(ret, 0, 32));
}

/** floor + n*tick strictly above `clear`, at least `ticksAbove` ticks above clear's tick. */
function maxPriceTicksAboveClearing(
  floor: bigint,
  clear: bigint,
  tick: bigint,
  maxP: bigint,
  ticksAbove: bigint,
): bigint {
  if (tick <= 0n) {
    const p = clear + 1n;
    return p > maxP ? maxP : p;
  }
  const base = clear > floor ? clear : floor;
  // tick index of base relative to floor (floor is a tick)
  const baseIdx = base <= floor ? 0n : (base - floor) / tick;
  // if base is exactly on a tick equal to clear, need baseIdx+ticksAbove
  // if clear is mid-tick, (clear-floor)/tick already floors — still add ticksAbove
  let p = floor + (baseIdx + ticksAbove) * tick;
  // ensure strictly above clear (not just above floor-aligned base)
  while (p <= clear && p + tick <= maxP) p += tick;
  if (p <= clear) p = clear + tick; // last resort
  if (p > maxP) p = maxP;
  // snap down to tick if somehow off (should not)
  if (p > floor && (p - floor) % tick !== 0n) {
    p = floor + ((p - floor) / tick) * tick;
    if (p <= clear) p += tick;
  }
  return p > maxP ? maxP : p;
}

/**
 * Aggressive maxPrice for fill priority.
 * CCA fills higher max first; min (clear+2 ticks) is first kicked when clear walks.
 * Use highest tick ≤ MAX_BID_PRICE, strictly above clearing — max willingness, not min entry.
 */
function aggressiveFillMaxPrice(
  floor: bigint,
  clear: bigint,
  tick: bigint,
  maxP: bigint,
): bigint {
  if (maxP <= clear) {
    return maxPriceTicksAboveClearing(floor, clear, tick, maxP > 0n ? maxP : clear + 1n, 2n);
  }
  if (tick <= 0n) return maxP > clear ? maxP : clear + 1n;

  // Snap MAX down onto floor + n*tick grid
  let p =
    maxP <= floor
      ? floor + tick
      : floor + ((maxP - floor) / tick) * tick;
  if (p > maxP) p = floor + ((maxP - floor) / tick) * tick;
  if (p <= clear) {
    p = maxPriceTicksAboveClearing(floor, clear, tick, maxP, 2n);
  }
  // If still somehow ≤ clear, walk up ticks until valid or cap
  while (p <= clear && p + tick <= maxP) p += tick;
  if (p <= clear) p = maxP > clear ? maxP : clear + 1n;
  return p > maxP ? maxP : p;
}

const MAX_U160 = (1n << 160n) - 1n;

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function readPermit2Allowance(account: Address, token: Address, spender: Address) {
  const raw = await client.readContract({
    address: PERMIT2,
    abi: permit2Abi,
    functionName: "allowance",
    args: [account, token, spender],
  });
  // viem returns readonly [amount, expiration, nonce]
  const row = raw as readonly [bigint, number | bigint, number | bigint];
  return { amount: BigInt(row[0]), expiration: BigInt(row[1]) };
}

/** Max-approve ERC20 → Permit2 (one-time style). */
async function ensureErc20ToPermit2(account: Address, token: Address, amount: bigint) {
  const current = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account, PERMIT2],
  });
  if (current >= amount) return;
  const tx = await writeContractRh({
    account,
    address: token,
    abi: erc20Abi,
    functionName: "approve",
    args: [PERMIT2, 2n ** 256n - 1n],
  });
  await client.waitForTransactionReceipt({ hash: tx });
  // RH is fast; still poll until RPC sees allowance (MM estimates against latest)
  for (let i = 0; i < 20; i++) {
    const a = await client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [account, PERMIT2],
    });
    if (a >= amount) return;
    await sleep(200);
  }
}

/** Permit2.approve(token, auction, amount) so CCA permit2TransferFrom works. */
async function ensurePermit2Allowance(
  account: Address,
  token: Address,
  spender: Address,
  amount: bigint,
) {
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const cur = await readPermit2Allowance(account, token, spender);
  if (cur.amount >= amount && cur.expiration > nowSec + 60n) return;

  const exp = Number(nowSec + 365n * 24n * 3600n); // 1y
  const tx = await writeContractRh({
    account,
    address: PERMIT2,
    abi: permit2Abi,
    functionName: "approve",
    args: [token, spender, MAX_U160, exp],
  });
  await client.waitForTransactionReceipt({ hash: tx });
  for (let i = 0; i < 20; i++) {
    const a = await readPermit2Allowance(account, token, spender);
    if (a.amount >= amount && a.expiration > nowSec) return;
    await sleep(200);
  }
  // last chance settle
  await sleep(400);
}

/**
 * Ape into live CCA: Permit2 pull of quote ERC20 + submitBid.
 * Approvals are awaited + polled so the bid tx's eth_estimateGas does not see stale allowances
 * (MM "likely to fail" / TransferFromFailed when 3rd tx is estimated too early).
 */
export async function submitAuctionBid(args: {
  account: Address;
  initializer: Address;
  amount: bigint;
  maxPriceQ96?: bigint;
}): Promise<{ tx: Hash; bidId: bigint | null }> {
  if (args.amount <= 0n) throw new Error("bid amount must be > 0");
  if (args.amount > (1n << 128n) - 1n) throw new Error("amount exceeds uint128");

  // Always re-read effective clearing (checkpoint eth_call) right before bid
  let st = await readAuctionStatus(args.initializer);
  if (st.phase !== "live") throw new Error(`auction not live (phase=${st.phase})`);
  const isNative = st.currency === NATIVE_ETH;

  // Default: aggressive max (near MAX_BID_PRICE) — fills before min-tick bids, stays in range.
  // Override only if caller passes maxPriceQ96.
  let maxPrice =
    args.maxPriceQ96 ??
    aggressiveFillMaxPrice(st.floorPrice, st.clearingPrice, st.tickSpacing, st.maxBidPrice);
  if (maxPrice <= st.clearingPrice) {
    maxPrice = maxPriceTicksAboveClearing(
      st.floorPrice,
      st.clearingPrice,
      st.tickSpacing,
      st.maxBidPrice,
      4n,
    );
  }
  if (maxPrice <= st.clearingPrice) throw new Error("cannot find max price above clearing");
  if (maxPrice > st.maxBidPrice) maxPrice = st.maxBidPrice;
  if (maxPrice <= st.clearingPrice) throw new Error("max price above MAX_BID_PRICE still ≤ clear");

  if (!isNative) {
    await ensureErc20ToPermit2(args.account, st.currency, args.amount);
    await ensurePermit2Allowance(args.account, st.currency, args.initializer, args.amount);
  }

  // simulate with retries — re-aggressive / bump ticks on BidMustBeAboveClearingPrice
  let request: Record<string, unknown> | null = null;
  let lastErr: unknown;
  let ticksTry = 4n;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      if (attempt > 0 && !args.maxPriceQ96) {
        st = await readAuctionStatus(args.initializer);
        // prefer aggressive; if clear walked to max, fall back to min ticks above
        maxPrice = aggressiveFillMaxPrice(
          st.floorPrice,
          st.clearingPrice,
          st.tickSpacing,
          st.maxBidPrice,
        );
        if (maxPrice <= st.clearingPrice) {
          ticksTry = 4n + BigInt(attempt);
          maxPrice = maxPriceTicksAboveClearing(
            st.floorPrice,
            st.clearingPrice,
            st.tickSpacing,
            st.maxBidPrice,
            ticksTry,
          );
        }
      }
      const sim = await client.simulateContract({
        account: args.account,
        address: args.initializer,
        abi: auctionViewAbi,
        functionName: "submitBid",
        args: [maxPrice, args.amount, args.account, "0x"],
        value: isNative ? args.amount : 0n,
      });
      request = sim.request as unknown as Record<string, unknown>;
      break;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (/BidMustBeAboveClearingPrice|0x5f259e52/i.test(msg)) {
        ticksTry += 2n;
        await sleep(150);
        continue;
      }
      await sleep(300 + attempt * 150);
    }
  }
  if (!request) {
    const msg =
      lastErr instanceof Error
        ? lastErr.message
        : "submitBid simulate failed (Permit2/price — retry)";
    if (/0x5f259e52|BidMustBeAboveClearingPrice/i.test(msg)) {
      throw new Error(
        "clearing moved under your max — auto-bump failed; retry ape (we re-read checkpoint clearing)",
      );
    }
    if (/0x7939f424|TransferFromFailed/i.test(msg)) {
      throw new Error("Permit2 pull failed — wait 1s and retry (approvals may still be settling)");
    }
    throw new Error(String(msg).slice(0, 220));
  }

  // pin gas so MetaMask does not re-estimate against a lagging view
  try {
    const gas = await client.estimateContractGas({
      account: args.account,
      address: args.initializer,
      abi: auctionViewAbi,
      functionName: "submitBid",
      args: [maxPrice, args.amount, args.account, "0x"],
      value: isNative ? args.amount : 0n,
    });
    request.gas = (gas * 120n) / 100n;
  } catch {
    request.gas = 600_000n;
  }

  const tx = await writeContractRh(request);
  const receipt = await client.waitForTransactionReceipt({ hash: tx });

  let bidId: bigint | null = null;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== args.initializer.toLowerCase()) continue;
    try {
      const d = decodeEventLog({
        abi: auctionViewAbi,
        data: log.data,
        topics: log.topics,
      });
      if (d.eventName === "BidSubmitted") {
        bidId = d.args.id as bigint;
        break;
      }
    } catch {
      /* */
    }
  }
  return { tx, bidId };
}

/** Recent CCA bids for live feed (on-chain, not demo). */
export async function listAuctionBids(
  initializer: Address,
  fromBlock?: bigint,
): Promise<{ id: bigint; owner: Address; price: bigint; amount: bigint; blockNumber: bigint; txHash: Hash }[]> {
  const latest = await client.getBlockNumber();
  const start = fromBlock ?? (latest > 50_000n ? latest - 50_000n : 0n);
  const logs = await client.getContractEvents({
    address: initializer,
    abi: auctionViewAbi,
    eventName: "BidSubmitted",
    fromBlock: start,
    toBlock: latest,
  });
  return logs
    .map((l) => ({
      id: l.args.id as bigint,
      owner: getAddress(l.args.owner as Address),
      price: l.args.price as bigint,
      amount: l.args.amount as bigint,
      blockNumber: l.blockNumber ?? 0n,
      txHash: l.transactionHash!,
    }))
    .reverse();
}

/** @deprecated use defaultRequiredRaise(quote) — kept so old UI imports don't explode */
export const DEFAULT_REQUIRED_RAISE = 100_000n * 10n ** 18n;

/** Exit bid after auction ends (full refund if not graduated). */
export async function exitAuctionBid(args: {
  account: Address;
  initializer: Address;
  bidId: bigint;
}): Promise<Hash> {
  const { request } = await client.simulateContract({
    account: args.account,
    address: args.initializer,
    abi: auctionViewAbi,
    functionName: "exitBid",
    args: [args.bidId],
  });
  return writeContractRh(request as Record<string, unknown>);
}

/* ---- Jackpot pool swap (PoolSwapTest — Uniswap UI won't list unapproved hooks) ---- */

const MIN_SQRT_PRICE_LIMIT = 4295128740n;
const MAX_SQRT_PRICE_LIMIT = 1461446703485210103287273052203988822378723970341n;

const swapRouterAbi = parseAbi([
  "function swap((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)",
]);

/** True once the Jackpot pool has been initialized (migrate or manual seed). */
export async function isJackpotPoolOpen(token: Address, currency: Address): Promise<boolean> {
  const poolId = poolIdFor(token, currency);
  try {
    const creator = await client.readContract({
      address: JACKPOT_HOOK,
      abi: hookAbi,
      functionName: "poolCreators",
      args: [poolId],
    });
    return (creator as Address).toLowerCase() !== NATIVE_ETH;
  } catch {
    return false;
  }
}

/** ERC20 or native balance. */
export async function readTokenBalance(token: Address, owner: Address): Promise<bigint> {
  if (token.toLowerCase() === NATIVE_ETH) {
    return client.getBalance({ address: owner });
  }
  return client.readContract({
    address: getAddress(token),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [owner],
  });
}

async function ensureSwapRouterAllowance(account: Address, token: Address, amount: bigint) {
  if (token.toLowerCase() === NATIVE_ETH) return;
  const t = getAddress(token);
  const current = await client.readContract({
    address: t,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account, SWAP_ROUTER],
  });
  if (current >= amount) return;
  const tx = await writeContractRh({
    account,
    address: t,
    abi: erc20Abi,
    functionName: "approve",
    args: [SWAP_ROUTER, amount],
  });
  await client.waitForTransactionReceipt({ hash: tx });
}

/**
 * Exact-input swap on the Jackpot token/quote pool via PoolSwapTest.
 * `tokenIn` must be the launch token or the quote currency.
 * hookData = account (scores swap crown on this hook).
 */
export async function swapJackpotExactIn(args: {
  account: Address;
  token: Address;
  currency: Address;
  tokenIn: Address;
  amountIn: bigint;
}): Promise<{ tx: Hash; amountOut: bigint }> {
  if (args.amountIn <= 0n) throw new Error("amount must be > 0");
  const key = poolKeyFor(args.token, args.currency);
  const tokenIn = getAddress(args.tokenIn);
  const c0 = key.currency0.toLowerCase();
  const c1 = key.currency1.toLowerCase();
  const inLc = tokenIn.toLowerCase();
  if (inLc !== c0 && inLc !== c1) throw new Error("tokenIn not in this pool");
  const zeroForOne = inLc === c0;
  const tokenOut = (zeroForOne ? key.currency1 : key.currency0) as Address;

  await ensureSwapRouterAllowance(args.account, tokenIn, args.amountIn);

  const balBefore = await readTokenBalance(tokenOut, args.account);
  const value = inLc === NATIVE_ETH ? args.amountIn : 0n;

  const { request } = await client.simulateContract({
    account: args.account,
    address: SWAP_ROUTER,
    abi: swapRouterAbi,
    functionName: "swap",
    args: [
      key,
      {
        zeroForOne,
        amountSpecified: -args.amountIn,
        sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_LIMIT : MAX_SQRT_PRICE_LIMIT,
      },
      { takeClaims: false, settleUsingBurn: false },
      args.account,
    ],
    value,
  });
  const tx = await writeContractRh(request as Record<string, unknown>);
  await client.waitForTransactionReceipt({ hash: tx });
  const balAfter = await readTokenBalance(tokenOut, args.account);
  const amountOut = balAfter > balBefore ? balAfter - balBefore : 0n;
  return { tx, amountOut };
}

/** Dry-run exact-in; returns estimated output amount or null if it would revert. */
export async function simulateJackpotExactIn(args: {
  account: Address;
  token: Address;
  currency: Address;
  tokenIn: Address;
  amountIn: bigint;
}): Promise<bigint | null> {
  if (args.amountIn <= 0n) return null;
  try {
    const key = poolKeyFor(args.token, args.currency);
    const tokenIn = getAddress(args.tokenIn);
    const c0 = key.currency0.toLowerCase();
    const inLc = tokenIn.toLowerCase();
    if (inLc !== c0 && inLc !== key.currency1.toLowerCase()) return null;
    const zeroForOne = inLc === c0;
    const value = inLc === NATIVE_ETH ? args.amountIn : 0n;
    const { result } = await client.simulateContract({
      account: args.account,
      address: SWAP_ROUTER,
      abi: swapRouterAbi,
      functionName: "swap",
      args: [
        key,
        {
          zeroForOne,
          amountSpecified: -args.amountIn,
          sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_LIMIT : MAX_SQRT_PRICE_LIMIT,
        },
        { takeClaims: false, settleUsingBurn: false },
        args.account,
      ],
      value,
    });
    // PoolSwapTest returns the unspecified currency delta (signed). Magnitude ≈ out.
    if (typeof result === "bigint") return result < 0n ? -result : result;
    return null;
  } catch {
    return null;
  }
}

export { erc20Abi };
