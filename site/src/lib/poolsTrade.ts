/**
 * pools.trade / LiquidityLauncher rails → Jackpot graduation.
 * On-chain quote: IOU or ROBINHOODS. UI quotes ETH via ethQuote.ts.
 * Jackpot pool LP fee MUST be 0; 1% is hookFee.
 */
import {
  createWalletClient,
  custom,
  decodeAbiParameters,
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { client, robinhood } from "./chain";

/* ---- Uni Liquidity Launcher (RH) ---- */
export const LIQUIDITY_LAUNCHER: Address = "0x00004c4ccc709Ef590F7C81102C0689F0263D4e9";
export const LBP_STRATEGY: Address = "0x05d552391067389EE44fec3924157ed33F976000";
export const UERC20_FACTORY: Address = "0x000000e200088D55C39a11F609E5F667729ad49b";
export const INITIALIZER_FACTORY: Address = "0x000000001F26a0044BaA66024e7b6599c61963F8";
/** LP position locker used by live Instant launches on RH */
export const POSITION_RECIPIENT: Address = "0xeAC4Ea795160aD48fBB4Dd1E72703030434bd24d";

/* ---- Jackpot (IInitializerHook / LBP-ready) ---- */
export const JACKPOT_HOOK: Address = "0x063b4b73db79eb83ac15c6f120f8c5990310e054";
export const JACKPOT_FACTORY: Address = "0x2E1c9AE9B8B1122dBB6Bd3cC035ff863D22fe169";

/* ---- Quote mints (launch currency) ---- */
export const IOU: Address = "0xf391999FACbEE613D4024191Dd31060540BF0bEd";
export const ROBINHOODS: Address = "0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286";

export type QuoteKind = "IOU" | "ROBINHOODS";

export function quoteAddress(q: QuoteKind): Address {
  return q === "IOU" ? IOU : ROBINHOODS;
}

export const TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
/** 50% auction / 50% LP reserve — matches live Instant template */
export const RESERVED_LP = TOTAL_SUPPLY / 2n;

/** From live Instant launch — full-range-ish plan + 100% LP allocation bracket */
const POSITION_DEFINITIONS =
  "0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000001fffffffffffffffffffffffffffffffffffffffffffffffffffffffffff2761800000000000000000000000000000000000000000000000000000000000d89e800000000000000000000000000000000000000000000000000000000009896800000000000000000000000000000000000000000000000000000000000000000" as Hex;
const LP_ALLOC_SCHEDULE =
  "0x0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000989680" as Hex;
/** Packed CCA schedule blob from live Instant (price steps) */
const CCA_SCHEDULE_TAIL =
  "000005000001a98e0000070000014cb300000700000130ce0000080000011ffe000008000001141c0000090000010afe00000900000103a4000009000000fd82000009000000f845000009000000f3b400000a000000efaa00000a000000ec0f2de9240000000001000000000000000000000000000000000000000000000000" as Hex;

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
  "event InitializerCreated(address indexed initializer, bytes migrationParams)",
]);

const hookAbi = parseAbi([
  "function prepareLauncherCreator((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, address creator)",
  "function owner() view returns (address)",
  "function authorized() view returns (address)",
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
    { name: "migrationParams", type: "bytes", indexed: false },
  ],
} as const;

export interface LaunchCreateArgs {
  account: Address;
  name: string;
  symbol: string;
  quote: QuoteKind;
  /** Auction length in blocks (~2s/block on RH). Default ~1h = 1800. */
  auctionBlocks?: number;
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
  // UERC20Metadata: description, website, image, xProofTweetId
  return encodeAbiParameters(parseAbiParameters("string, string, string, uint256"), [
    description || "holdsum launch → Jackpot",
    website || "https://holdsum.lol",
    imageUri || "",
    0n,
  ]);
}

/** CCA AuctionParameters — ContinuousClearingAuctionFactory.abi.decode */
function encodeInitializerParams(opts: {
  currency: Address;
  tokensRecipient: Address;
  /** address(1) = MSG_SENDER → LBPStrategy becomes fundsRecipient */
  fundsRecipient: Address;
  startBlock: bigint;
  endBlock: bigint;
  claimBlock: bigint;
  /** Min quote raised to graduate (wei of IOU/RH). */
  requiredCurrencyRaised: bigint;
}): Hex {
  // From live Instant on RH (Q96 tick spacing + floor + packed steps)
  const tickSpacingQ96 = 0x15fd7fe17964955fn;
  const floorPrice = 0x89705f4136b4a591cn;
  const auctionStepsData = ("0x" + CCA_SCHEDULE_TAIL) as Hex;
  return encodeAbiParameters(
    parseAbiParameters([
      "address currency",
      "address tokensRecipient",
      "address fundsRecipient",
      "uint64 startBlock",
      "uint64 endBlock",
      "uint64 claimBlock",
      "uint256 tickSpacing",
      "address validationHook",
      "uint256 floorPrice",
      "uint128 requiredCurrencyRaised",
      "bytes auctionStepsData",
    ]),
    [
      opts.currency,
      opts.tokensRecipient,
      opts.fundsRecipient,
      opts.startBlock,
      opts.endBlock,
      opts.claimBlock,
      tickSpacingQ96,
      "0x0000000000000000000000000000000000000000",
      floorPrice,
      opts.requiredCurrencyRaised,
      auctionStepsData,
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
    // MSG_SENDER (address(1)) → factory rewrites to LBPStrategy (required fundsRecipient)
    fundsRecipient: "0x0000000000000000000000000000000000000001",
    startBlock: opts.startBlock,
    endBlock: opts.endBlock,
    claimBlock: opts.claimBlock,
    // ~1 unit of 18-dec quote (IOU/RH) minimum to graduate — tune later
    requiredCurrencyRaised: 10n ** 18n,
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

/** Create token + LBP distribute → Jackpot hook, quote = IOU|ROBINHOODS. */
export async function createPoolsTradeLaunch(a: LaunchCreateArgs): Promise<LaunchCreateResult> {
  if (!window.ethereum) throw new Error("no wallet");
  const wallet = createWalletClient({ chain: robinhood, transport: custom(window.ethereum) });
  const bn = await client.getBlockNumber();
  const auction = BigInt(a.auctionBlocks ?? 1800); // ~1h @ ~2s
  const startBlock = bn + 2n;
  const endBlock = startBlock + auction;
  const migrationBlock = endBlock + 1n;
  const claimBlock = migrationBlock;

  const currency = quoteAddress(a.quote);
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
  const tx = await wallet.writeContract(request);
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
  const start = fromBlock ?? (latest > 400_000n ? latest - 400_000n : JACKPOT_HOOK_DEPLOY_BLOCK);
  const logs = await client.getContractEvents({
    address: LBP_STRATEGY,
    abi: [initCreatedEvent],
    eventName: "InitializerCreated",
    fromBlock: start,
    toBlock: latest,
  });

  const out: ListedLaunch[] = [];
  for (const log of logs) {
    const initializer = getAddress(log.args.initializer as Address);
    const mpBytes = log.args.migrationParams as Hex | undefined;
    if (!mpBytes) continue;
    try {
      const [mp] = decodeAbiParameters(
        parseAbiParameters([
          "(address token, address currency, uint64 migrationBlock, uint128 reservedTokenAmountForLP, address recipient, address positionRecipient, (uint24 fee, int24 tickSpacing, address hook) poolParameters, bytes positionDefinitions, bytes lpAllocationSchedule)",
        ]),
        mpBytes,
      );
      if ((mp.poolParameters.hook as string).toLowerCase() !== JACKPOT_HOOK.toLowerCase()) continue;
      out.push({
        initializer,
        token: getAddress(mp.token as Address),
        currency: getAddress(mp.currency as Address),
        migrationBlock: BigInt(mp.migrationBlock as bigint),
        reservedLp: BigInt(mp.reservedTokenAmountForLP as bigint),
        recipient: getAddress(mp.recipient as Address),
        fee: Number(mp.poolParameters.fee),
        tickSpacing: Number(mp.poolParameters.tickSpacing),
        hook: getAddress(mp.poolParameters.hook as Address),
        blockNumber: log.blockNumber ?? 0n,
        txHash: log.transactionHash!,
      });
    } catch {
      /* skip */
    }
  }
  return out.reverse();
}

/** Sort currencies for PoolKey. */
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

/** Owner/strategy: bind creator before migrate. */
export async function prepareJackpotCreator(account: Address, token: Address, currency: Address, creator: Address) {
  if (!window.ethereum) throw new Error("no wallet");
  const wallet = createWalletClient({ chain: robinhood, transport: custom(window.ethereum) });
  const key = poolKeyFor(token, currency);
  const { request } = await client.simulateContract({
    account,
    address: JACKPOT_HOOK,
    abi: hookAbi,
    functionName: "prepareLauncherCreator",
    args: [key, creator],
  });
  return wallet.writeContract(request);
}

export async function migrateLaunch(account: Address, initializer: Address): Promise<Hash> {
  if (!window.ethereum) throw new Error("no wallet");
  const wallet = createWalletClient({ chain: robinhood, transport: custom(window.ethereum) });
  const { request } = await client.simulateContract({
    account,
    address: LBP_STRATEGY,
    abi: lbpAbi,
    functionName: "migrate",
    args: [initializer],
  });
  return wallet.writeContract(request);
}

export async function readErc20Meta(token: Address) {
  const [name, symbol, decimals] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "name" }).catch(() => "???"),
    client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "???"),
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
  ]);
  return { name: name as string, symbol: symbol as string, decimals: Number(decimals) };
}

export async function readQuoteBalance(quote: QuoteKind, owner: Address): Promise<bigint> {
  return client.readContract({
    address: quoteAddress(quote),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [owner],
  });
}

export { erc20Abi };
