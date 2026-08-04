#!/usr/bin/env node
/**
 * Jackpot smart-player + operator cranker
 *
 * Player:
 * - Scans mints + discovers pool currencies from hook events
 * - Places slight competitive swaps / donates as rotating "players" (hookData)
 * - Skips when our persona already leads with time left
 * - Keeps stakes small (env-tunable)
 *
 * Operator (same key must be burnOperator = 0x26E8… on mainnet):
 * - Settles ALL expired swap/donation rounds every tick
 * - Optional burns via burnProtocolFees (ENABLE_BURN=1 only — off while IOU lacks burn())
 *
 * Usage:
 *   PRIVATE_KEY=0x… node smart-players.mjs
 *   PRIVATE_KEY=0x… node smart-players.mjs --once
 *   INTERVAL_MS=45000 MAX_ETH_PER_PLAY=0.00008 node smart-players.mjs
 */

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  parseAbiItem,
  parseEther,
  formatEther,
  encodePacked,
  encodeAbiParameters,
  keccak256,
  zeroAddress,
  defineChain,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

// ─── config ───────────────────────────────────────────────────────────

const RPC =
  process.env.RPC_URL ||
  "https://robinhood-mainnet.g.alchemy.com/v2/alch_-mFTJApAN8X4XgA_lVN8m";
const HOOK = "0x3745B34D2AAE36258758FA3A0021c7eC406E6054";
const FACTORY = "0xa23499C6e678956B222F032f99B88d80F1BA16F7";
const POOL_MANAGER = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const SWAP_ROUTER = "0x1EeFD34222db4d85b660c6C876526337BE293160";
const DONATE_ROUTER = "0x3658f352D2822c11EAb921A62DFdf4EFf0D94478";
const FLASH_ROUTER = "0x39718fe6340b8531b955847C4585a42ec8545B1D";
/** Project token — immutable burnToken on this hook deploy = IOU. */
const BURN_TOKEN = "0xf391999FACbEE613D4024191Dd31060540BF0bEd";
const BURN_ROUTER = "0x59C99099546b535cBbe3350733F10A8DF8C1CF9c";
const DEPLOY_BLOCK = 27_171_056n;

const SEED_CURRENCIES = [
  zeroAddress, // native ETH game
  "0xf391999FACbEE613D4024191Dd31060540BF0bEd", // IOU (protocol ref + primary book)
  "0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286", // ROBINHOODS
];

const INTERVAL_MS = Number(process.env.INTERVAL_MS || 40_000);
const MAX_ETH_PER_PLAY = parseEther(process.env.MAX_ETH_PER_PLAY || "0.00008");
const MIN_ETH_PER_PLAY = parseEther(process.env.MIN_ETH_PER_PLAY || "0.000012");
const LEAD_PAD_SEC = Number(process.env.LEAD_PAD_SEC || 18 * 60); // skip re-challenge if we lead >18m
const CHALLENGE_WINDOW_SEC = Number(process.env.CHALLENGE_WINDOW_SEC || 50 * 60);
const PERSONA_COUNT = Number(process.env.PERSONA_COUNT || 5);
/** Min protocol inventory (wei) before attempting burn. */
const BURN_MIN_WEI = parseEther(process.env.BURN_MIN_ETH || "0.00005");
/** Min ERC-20 protocol inventory (raw units) — default ~1e15 (0.001 of 18-dec). */
const BURN_MIN_TOKEN = BigInt(process.env.BURN_MIN_TOKEN || "1000000000000000");
/** Max burn attempts per tick (settle is unlimited). */
const MAX_BURNS_PER_TICK = Number(process.env.MAX_BURNS_PER_TICK || 3);
const SKIP_OPERATOR = process.env.SKIP_OPERATOR === "1" || process.env.SKIP_OPERATOR === "true";
/** Burn path reverts until burnToken implements burn(uint256). Off by default. */
const ENABLE_BURN = process.env.ENABLE_BURN === "1" || process.env.ENABLE_BURN === "true";
const SKIP_BURN =
  !ENABLE_BURN ||
  process.env.SKIP_BURN === "1" ||
  process.env.SKIP_BURN === "true";
const ONCE = process.argv.includes("--once");
const DRY = process.argv.includes("--dry");

const MIN_SQRT = 4295128740n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970341n;

// ─── key ──────────────────────────────────────────────────────────────

function loadPk() {
  if (process.env.PRIVATE_KEY) {
    let k = process.env.PRIVATE_KEY.trim();
    if (!k.startsWith("0x")) k = `0x${k}`;
    return k;
  }
  const path = process.env.KEY_FILE || join(homedir(), "staccoverflow.eth");
  if (!existsSync(path)) throw new Error(`no PRIVATE_KEY and missing ${path}`);
  let k = readFileSync(path, "utf8").trim();
  if (!k.startsWith("0x")) k = `0x${k}`;
  return k;
}

// ─── clients ──────────────────────────────────────────────────────────

const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const account = privateKeyToAccount(loadPk());
const publicClient = createPublicClient({
  chain: robinhood,
  transport: http(RPC, { retryCount: 3 }),
});
const walletClient = createWalletClient({
  account,
  chain: robinhood,
  transport: http(RPC, { retryCount: 3 }),
});

// ─── abis ─────────────────────────────────────────────────────────────

const hookAbi = parseAbi([
  "function swapGames(address currency) view returns (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore)",
  "function donationGames(address currency) view returns (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore)",
  "function settleSwap(address currency)",
  "function settleDonation(address currency)",
  "function burnOperator() view returns (address)",
  "function burnToken() view returns (address)",
  "function protocolFees(address currency) view returns (uint256)",
  "function burnProtocolFees(address inputCurrency, uint256 amount, uint256 minAmountOut, bytes routeData) returns (uint256 burnAmount)",
]);

const keyTuple =
  "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
const swapAbi = parseAbi([
  `function swap(${keyTuple} key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)`,
]);
const donateAbi = parseAbi([
  `function donate(${keyTuple} key, uint256 amount0, uint256 amount1, bytes hookData) payable returns (int256)`,
]);
const flashAbi = parseAbi([
  `function flashPlay(${keyTuple} key, uint256 boostedSize, bytes hookData) payable returns (uint256)`,
]);
const erc20Abi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);

const poolCreatorEvent = parseAbiItem(
  "event PoolCreatorRegistered(bytes32 indexed poolId, address indexed creator)"
);
const initializeEvent = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)"
);

// ─── personas (smart players) ─────────────────────────────────────────

/** Deterministic faux-EOA personas — attribution only via hookData (not keys). */
function personas(funder) {
  const out = [funder];
  for (let i = 1; i < PERSONA_COUNT; i++) {
    const h = keccak256(
      encodePacked(
        ["string", "address", "uint256"],
        ["jackpot.smart-player.v1", funder, BigInt(i)]
      )
    );
    // address = last 20 bytes of hash
    out.push(/** @type {`0x${string}`} */ (`0x${h.slice(26)}`));
  }
  return out;
}

function pickPersona(list, salt = 0) {
  const i = (Date.now() + salt) % list.length;
  return list[i];
}

function hookDataFor(player) {
  return encodePacked(["address"], [player]);
}

function jitter(min, max) {
  return min + (Math.random() * (max - min));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

// ─── discovery ────────────────────────────────────────────────────────

/**
 * @typedef {{ currency0: `0x${string}`, currency1: `0x${string}`, fee: number, tickSpacing: number, poolId: `0x${string}` }} Pool
 */

/** @type {Map<string, Pool[]>} */
const poolsByCurrency = new Map();
/** @type {Set<string>} */
const currencies = new Set(SEED_CURRENCIES.map((c) => c.toLowerCase()));

async function discover() {
  const latest = await publicClient.getBlockNumber();
  // chunk getLogs — RH can be heavy; last ~400k blocks + known seeds
  const from = latest > 400_000n ? latest - 400_000n : DEPLOY_BLOCK;
  try {
    const logs = await publicClient.getLogs({
      address: POOL_MANAGER,
      event: initializeEvent,
      args: { hooks: HOOK },
      fromBlock: from,
      toBlock: latest,
    });
    for (const l of logs) {
      const c0 = /** @type {`0x${string}`} */ (l.args.currency0);
      const c1 = /** @type {`0x${string}`} */ (l.args.currency1);
      if (l.args.fee !== 0) continue;
      const pool = {
        currency0: c0,
        currency1: c1,
        fee: 0,
        tickSpacing: Number(l.args.tickSpacing ?? 60),
        poolId: /** @type {`0x${string}`} */ (l.args.id),
      };
      for (const c of [c0, c1]) {
        const k = c.toLowerCase();
        currencies.add(k);
        if (!poolsByCurrency.has(k)) poolsByCurrency.set(k, []);
        const arr = poolsByCurrency.get(k);
        if (!arr.some((p) => p.poolId === pool.poolId)) arr.push(pool);
      }
    }
  } catch (e) {
    log("discover logs failed (using seed only)", e?.shortMessage || e?.message || e);
  }

  // hardcode ETH pairs for known mints if logs miss
  const knownEthPairs = [
    ["0x0000000000000000000000000000000000000000", "0xf391999FACbEE613D4024191Dd31060540BF0bEd"],
    ["0x0000000000000000000000000000000000000000", "0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286"],
    ["0x0000000000000000000000000000000000000000", "0x7211e60E1496B6b35df0C1F00327cB153862Cafe"],
    ["0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", "0xf391999FACbEE613D4024191Dd31060540BF0bEd"],
    ["0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", "0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286"],
    ["0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286", "0xf391999FACbEE613D4024191Dd31060540BF0bEd"],
    ["0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", "0xf391999FACbEE613D4024191Dd31060540BF0bEd"],
    ["0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", "0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286"],
  ];
  for (const [a, b] of knownEthPairs) {
    const c0 = a.toLowerCase() < b.toLowerCase() ? a : b;
    const c1 = a.toLowerCase() < b.toLowerCase() ? b : a;
    const pool = {
      currency0: /** @type {`0x${string}`} */ (c0),
      currency1: /** @type {`0x${string}`} */ (c1),
      fee: 0,
      tickSpacing: 60,
      poolId: "0x",
    };
    for (const c of [c0, c1]) {
      currencies.add(c.toLowerCase());
      if (!poolsByCurrency.has(c.toLowerCase())) poolsByCurrency.set(c.toLowerCase(), []);
      const arr = poolsByCurrency.get(c.toLowerCase());
      if (!arr.some((p) => p.currency0 === pool.currency0 && p.currency1 === pool.currency1)) {
        arr.push(pool);
      }
    }
  }

  log("currencies", currencies.size, "pool-links", [...poolsByCurrency.values()].reduce((n, a) => n + a.length, 0));
}

function poolsFor(currency) {
  return poolsByCurrency.get(currency.toLowerCase()) || [];
}

function ethPairedPool(currency) {
  const list = poolsFor(currency);
  return (
    list.find(
      (p) =>
        p.currency0.toLowerCase() === zeroAddress ||
        p.currency1.toLowerCase() === zeroAddress
    ) ||
    list.find(
      (p) =>
        p.currency0.toLowerCase() === "0x0bd7d308f8e1639fab988df18a8011f41eacad73" ||
        p.currency1.toLowerCase() === "0x0bd7d308f8e1639fab988df18a8011f41eacad73"
    ) ||
    list[0]
  );
}

function toKey(pool) {
  return {
    currency0: pool.currency0,
    currency1: pool.currency1,
    fee: 0,
    tickSpacing: pool.tickSpacing || 60,
    hooks: HOOK,
  };
}

/** Pool where `input` trades against JACKPOT burn token (for buy-and-burn hop). */
function jackpotRoutePool(inputCurrency) {
  const input = inputCurrency.toLowerCase();
  const jp = BURN_TOKEN.toLowerCase();
  if (input === jp) return null;
  const list = poolsFor(inputCurrency);
  const hit = list.find((p) => {
    const a = p.currency0.toLowerCase();
    const b = p.currency1.toLowerCase();
    return (a === input && b === jp) || (b === input && a === jp);
  });
  if (hit) return hit;
  // Construct canonical ETH/JACKPOT key if input is native
  if (input === zeroAddress) {
    return {
      currency0: zeroAddress,
      currency1: /** @type {`0x${string}`} */ (BURN_TOKEN),
      fee: 0,
      tickSpacing: 60,
      poolId: "0x",
    };
  }
  // Sorted pair JACKPOT / token
  const c0 = input < jp ? inputCurrency : BURN_TOKEN;
  const c1 = input < jp ? BURN_TOKEN : inputCurrency;
  return {
    currency0: /** @type {`0x${string}`} */ (c0),
    currency1: /** @type {`0x${string}`} */ (c1),
    fee: 0,
    tickSpacing: 60,
    poolId: "0x",
  };
}

/**
 * Encode V4SingleHopBurnRouter.Route = (PoolKey key, uint160 sqrtPriceLimitX96)
 * zeroForOne = selling input for JACKPOT when input is currency0.
 */
function encodeBurnRoute(pool, inputCurrency) {
  const key = toKey(pool);
  const zeroForOne = key.currency0.toLowerCase() === inputCurrency.toLowerCase();
  const sqrtPriceLimitX96 = zeroForOne ? MIN_SQRT + 1n : MAX_SQRT - 1n;
  return encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          {
            type: "tuple",
            name: "key",
            components: [
              { type: "address", name: "currency0" },
              { type: "address", name: "currency1" },
              { type: "uint24", name: "fee" },
              { type: "int24", name: "tickSpacing" },
              { type: "address", name: "hooks" },
            ],
          },
          { type: "uint160", name: "sqrtPriceLimitX96" },
        ],
      },
    ],
    [
      {
        key: {
          currency0: key.currency0,
          currency1: key.currency1,
          fee: 0,
          tickSpacing: key.tickSpacing,
          hooks: HOOK,
        },
        sqrtPriceLimitX96,
      },
    ]
  );
}

// ─── game reads ───────────────────────────────────────────────────────

async function readGame(kind, currency) {
  const fn = kind === "swap" ? "swapGames" : "donationGames";
  const [round, deadline, unassigned, leader, highScore] = await publicClient.readContract({
    address: HOOK,
    abi: hookAbi,
    functionName: fn,
    args: [currency],
  });
  return {
    kind,
    currency,
    round: Number(round),
    deadline: Number(deadline),
    unassigned,
    leader: leader.toLowerCase(),
    highScore,
  };
}

async function symbolOf(currency) {
  if (currency === zeroAddress || currency.toLowerCase() === zeroAddress) return "ETH";
  try {
    return await publicClient.readContract({
      address: currency,
      abi: erc20Abi,
      functionName: "symbol",
    });
  } catch {
    return currency.slice(0, 8);
  }
}

// ─── strategy ─────────────────────────────────────────────────────────

/**
 * Decide whether/how to play.
 * Returns null | { action: 'swap'|'donate'|'flash'|'settle', ... }
 */
function plan(game, ourPersonas, ethBal) {
  const now = Math.floor(Date.now() / 1000);
  const leaders = new Set(ourPersonas.map((p) => p.toLowerCase()));
  const weLead = leaders.has(game.leader);
  const timeLeft = game.deadline > 0 ? game.deadline - now : Infinity;
  const open = game.highScore === 0n || game.leader === zeroAddress;

  // settle expired provisional rounds
  if (game.deadline > 0 && now >= game.deadline && game.leader !== zeroAddress) {
    return { action: "settle", game };
  }

  // already leading with cushion — smart player sits
  if (weLead && timeLeft > LEAD_PAD_SEC) {
    return { action: "hold", reason: `lead ${timeLeft}s left`, game };
  }

  // too little gas/eth
  if (ethBal < MIN_ETH_PER_PLAY + parseEther("0.0002")) {
    return { action: "hold", reason: "low eth", game };
  }

  // open board — place a modest opening bid
  if (open) {
    const ethIn =
      MIN_ETH_PER_PLAY +
      BigInt(Math.floor(jitter(0, Number(MAX_ETH_PER_PLAY - MIN_ETH_PER_PLAY))));
    return {
      action: game.kind === "donation" ? "donate" : "swap",
      game,
      ethIn: ethIn > MAX_ETH_PER_PLAY ? MAX_ETH_PER_PLAY : ethIn,
      mode: "open",
    };
  }

  // external lead or our lead almost expired — slight challenge
  const shouldChallenge =
    !weLead ||
    timeLeft < LEAD_PAD_SEC ||
    (timeLeft < CHALLENGE_WINDOW_SEC && Math.random() < 0.35);

  if (!shouldChallenge) {
    return { action: "hold", reason: "no challenge", game };
  }

  // size: slight bump over high when high is "ETH-scale", else small eth probe
  // highScore for token games is in token wei (often huge) — we can't match 5e21 with 0.00008 ETH easily
  // Smart: chip with small eth (still scores + extends meta), or flash if eth-paired and high is beatable in ETH terms
  const ethIn =
    MIN_ETH_PER_PLAY +
    BigInt(Math.floor(jitter(Number(MIN_ETH_PER_PLAY), Number(MAX_ETH_PER_PLAY))));

  // Prefer flash on swap games for ETH-paired when high is large (shows "smart" size on board for token leg)
  if (game.kind === "swap" && Math.random() < 0.45) {
    const boost =
      MIN_ETH_PER_PLAY * 3n +
      BigInt(Math.floor(jitter(0, Number(MAX_ETH_PER_PLAY * 4n))));
    return {
      action: "flash",
      game,
      boostedSize: boost > MAX_ETH_PER_PLAY * 5n ? MAX_ETH_PER_PLAY * 5n : boost,
      stake: MAX_ETH_PER_PLAY * 2n,
      mode: weLead ? "defend" : "snipe",
    };
  }

  return {
    action: game.kind === "donation" ? "donate" : "swap",
    game,
    ethIn,
    mode: weLead ? "defend" : "snipe",
  };
}

// ─── execute ──────────────────────────────────────────────────────────

async function ensureApprove(token, spender, amount) {
  if (token.toLowerCase() === zeroAddress) return;
  const cur = await publicClient.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account.address, spender],
  });
  if (cur >= amount) return;
  const hash = await walletClient.writeContract({
    address: token,
    abi: erc20Abi,
    functionName: "approve",
    args: [spender, 2n ** 256n - 1n],
  });
  await publicClient.waitForTransactionReceipt({ hash });
}

async function execSettle(game) {
  const fn = game.kind === "swap" ? "settleSwap" : "settleDonation";
  if (DRY) {
    log("DRY settle", game.kind, await symbolOf(game.currency));
    return;
  }
  const hash = await walletClient.writeContract({
    address: HOOK,
    abi: hookAbi,
    functionName: fn,
    args: [game.currency],
  });
  await publicClient.waitForTransactionReceipt({ hash });
  log("settled", game.kind, await symbolOf(game.currency), hash);
}

async function execSwap(plan, player) {
  const pool = ethPairedPool(plan.game.currency);
  if (!pool) {
    log("no pool for", plan.game.currency);
    return;
  }
  // Prefer ETH → token on native or WETH pair (zeroForOne if ETH/WETH is c0)
  const c0 = pool.currency0.toLowerCase();
  const isEthC0 =
    c0 === zeroAddress || c0 === "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
  const zeroForOne = isEthC0; // sell eth/weth for token
  const ethIn = plan.ethIn;
  const value = c0 === zeroAddress && zeroForOne ? ethIn : 0n;

  if (c0 === "0x0bd7d308f8e1639fab988df18a8011f41eacad73" && zeroForOne) {
    await ensureApprove(pool.currency0, SWAP_ROUTER, ethIn);
  }

  if (DRY) {
    log("DRY swap", await symbolOf(plan.game.currency), formatEther(ethIn), "as", player.slice(0, 10));
    return;
  }

  const hash = await walletClient.writeContract({
    address: SWAP_ROUTER,
    abi: swapAbi,
    functionName: "swap",
    args: [
      toKey(pool),
      {
        zeroForOne,
        amountSpecified: -ethIn,
        sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT,
      },
      { takeClaims: false, settleUsingBurn: false },
      hookDataFor(player),
    ],
    value,
  });
  await publicClient.waitForTransactionReceipt({ hash });
  log(
    "swap",
    plan.mode,
    await symbolOf(plan.game.currency),
    formatEther(ethIn),
    "eth",
    "→",
    player.slice(0, 10),
    hash
  );
}

async function execDonate(plan, player) {
  const pool = ethPairedPool(plan.game.currency);
  if (!pool) return;

  // Prefer donating the game currency if we hold it; else dust ETH if ETH game / native pair
  const cur = plan.game.currency.toLowerCase();
  let amount0 = 0n;
  let amount1 = 0n;
  let value = 0n;

  if (cur === zeroAddress) {
    // ETH donation game
    const dust = plan.ethIn / 2n > 0n ? plan.ethIn / 2n : plan.ethIn;
    if (pool.currency0.toLowerCase() === zeroAddress) {
      amount0 = dust;
      value = dust;
    } else {
      log("donate skip: no native ETH pool for ETH game");
      return;
    }
  } else {
    // token donation — need balance + in-range liq
    let bal = 0n;
    try {
      bal = await publicClient.readContract({
        address: plan.game.currency,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      });
    } catch {
      bal = 0n;
    }
    // small slice of bag or eth-sized proxy
    const slice = bal / 200n; // 0.5%
    const minTok = parseEther("0.001");
    const amt = slice > minTok ? (slice > parseEther("50") ? parseEther("50") : slice) : 0n;

    if (amt === 0n) {
      // no bag for token donate → slight swap instead (still a smart play on the board)
      log("donate→swap (no bag)", await symbolOf(plan.game.currency));
      return execSwap(
        {
          ...plan,
          action: "swap",
          ethIn: plan.ethIn || MIN_ETH_PER_PLAY,
          mode: plan.mode || "open",
        },
        player
      );
    }

    if (pool.currency0.toLowerCase() === cur) amount0 = amt;
    else if (pool.currency1.toLowerCase() === cur) amount1 = amt;
    else {
      log("donate skip: currency not in pool");
      return;
    }
    await ensureApprove(plan.game.currency, DONATE_ROUTER, amt);
  }

  if (DRY) {
    log("DRY donate", await symbolOf(plan.game.currency), "as", player.slice(0, 10));
    return;
  }

  try {
    const hash = await walletClient.writeContract({
      address: DONATE_ROUTER,
      abi: donateAbi,
      functionName: "donate",
      args: [toKey(pool), amount0, amount1, hookDataFor(player)],
      value,
    });
    await publicClient.waitForTransactionReceipt({ hash });
    log("donate", plan.mode, await symbolOf(plan.game.currency), "→", player.slice(0, 10), hash);
  } catch (e) {
    log("donate fail (likely no in-range liq)", await symbolOf(plan.game.currency), e?.shortMessage || e?.message || e);
  }
}

async function execFlash(plan, player) {
  const pool = ethPairedPool(plan.game.currency);
  if (!pool || pool.currency0.toLowerCase() !== zeroAddress) {
    // flash router requires native ETH as c0 — fall back to swap
    return execSwap({ ...plan, action: "swap", ethIn: plan.stake / 2n || MIN_ETH_PER_PLAY }, player);
  }
  if (DRY) {
    log("DRY flash", await symbolOf(plan.game.currency), formatEther(plan.boostedSize));
    return;
  }
  try {
    const hash = await walletClient.writeContract({
      address: FLASH_ROUTER,
      abi: flashAbi,
      functionName: "flashPlay",
      args: [toKey(pool), plan.boostedSize, hookDataFor(player)],
      value: plan.stake,
    });
    await publicClient.waitForTransactionReceipt({ hash });
    log(
      "flash",
      plan.mode,
      await symbolOf(plan.game.currency),
      "boost",
      formatEther(plan.boostedSize),
      "→",
      player.slice(0, 10),
      hash
    );
  } catch (e) {
    log("flash fail → swap", e?.shortMessage || e?.message || e);
    await execSwap(
      { ...plan, action: "swap", ethIn: MIN_ETH_PER_PLAY + (MAX_ETH_PER_PLAY - MIN_ETH_PER_PLAY) / 2n },
      player
    );
  }
}

// ─── operator (settle + burn) ─────────────────────────────────────────

/** @type {boolean | null} */
let isBurnOperator = null;

async function assertOperator() {
  if (isBurnOperator !== null) return isBurnOperator;
  try {
    const op = await publicClient.readContract({
      address: HOOK,
      abi: hookAbi,
      functionName: "burnOperator",
    });
    isBurnOperator = op.toLowerCase() === account.address.toLowerCase();
    const bt = await publicClient.readContract({
      address: HOOK,
      abi: hookAbi,
      functionName: "burnToken",
    });
    log(
      "operator check",
      isBurnOperator ? "YES burnOperator" : `NO (on-chain ${op} ≠ ${account.address})`,
      "burnToken",
      bt
    );
    if (SKIP_BURN) {
      log("burn disabled — settle only (set ENABLE_BURN=1 if burnToken supports burn())");
    } else {
      log("burn ENABLED — will call burnProtocolFees each tick");
    }
  } catch (e) {
    log("operator check fail", e?.shortMessage || e?.message || e);
    isBurnOperator = false;
  }
  return isBurnOperator;
}

/** Settle every expired provisional round — permissionless, but we always do it. */
async function operatorSettleAll(games) {
  const now = Math.floor(Date.now() / 1000);
  let n = 0;
  for (const game of games) {
    if (!(game.deadline > 0 && now >= game.deadline && game.leader !== zeroAddress)) continue;
    try {
      await execSettle(game);
      n++;
      await sleep(800);
    } catch (e) {
      log("settle fail", game.kind, await symbolOf(game.currency), e?.shortMessage || e?.message || e);
    }
  }
  if (n) log("operator settled", n, "rounds");
  return n;
}

async function protocolFeeBal(currency) {
  return publicClient.readContract({
    address: HOOK,
    abi: hookAbi,
    functionName: "protocolFees",
    args: [currency],
  });
}

/**
 * Burn one currency's protocol inventory.
 * - JACKPOT: direct burn (no route)
 * - else: single-hop via V4SingleHopBurnRouter Route encoding
 */
async function execBurn(inputCurrency) {
  const available = await protocolFeeBal(inputCurrency);
  const isNative = inputCurrency.toLowerCase() === zeroAddress;
  const isJackpot = inputCurrency.toLowerCase() === BURN_TOKEN.toLowerCase();
  const minKeep = isNative || isJackpot ? BURN_MIN_WEI : BURN_MIN_TOKEN;
  if (available < minKeep) {
    return { skipped: true, reason: "below min", available };
  }

  // Leave dust so we don't thrash dust burns every tick
  const amount = available;
  let routeData = "0x";
  let minAmountOut = 1n;

  if (isJackpot) {
    minAmountOut = amount; // burn 1:1 JACKPOT inventory
  } else {
    const pool = jackpotRoutePool(inputCurrency);
    if (!pool) {
      return { skipped: true, reason: "no JACKPOT route pool", available };
    }
    routeData = encodeBurnRoute(pool, inputCurrency);
    // floor min out — thin books; better to burn than stall forever
    minAmountOut = 1n;
  }

  const sym = await symbolOf(inputCurrency);
  if (DRY) {
    log("DRY burn", sym, amount.toString(), isJackpot ? "direct" : "via-route");
    return { skipped: false, dry: true, amount };
  }

  try {
    const hash = await walletClient.writeContract({
      address: HOOK,
      abi: hookAbi,
      functionName: "burnProtocolFees",
      args: [inputCurrency, amount, minAmountOut, routeData],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    log(
      "BURN",
      sym,
      "in",
      amount.toString(),
      isJackpot ? "direct-JACKPOT" : "swap→JACKPOT→burn",
      "tx",
      hash,
      "status",
      receipt.status
    );
    return { skipped: false, hash, amount, status: receipt.status };
  } catch (e) {
    log("burn fail", sym, e?.shortMessage || e?.message || e);
    return { skipped: false, error: String(e?.shortMessage || e?.message || e) };
  }
}

/** Burn protocol fees across known currencies (operator-only). */
async function operatorBurnAll() {
  if (SKIP_BURN) {
    log("burn skipped (SKIP_BURN)");
    return 0;
  }
  if (!(await assertOperator())) {
    log("burn skipped — wallet is not burnOperator");
    return 0;
  }

  // Prioritize native ETH + JACKPOT, then other fee currencies we know
  const order = [
    zeroAddress,
    BURN_TOKEN,
    ...[...currencies].filter(
      (c) =>
        c !== zeroAddress &&
        c !== BURN_TOKEN.toLowerCase() &&
        c !== "0x0000000000000000000000000000000000000000"
    ),
  ];
  const seen = new Set();
  let burns = 0;
  for (const c of order) {
    if (burns >= MAX_BURNS_PER_TICK) break;
    const currency = /** @type {`0x${string}`} */ (
      c === "0x0000000000000000000000000000000000000000" || c === zeroAddress ? zeroAddress : c
    );
    const key = currency.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    let available = 0n;
    try {
      available = await protocolFeeBal(currency);
    } catch {
      continue;
    }
    const min = key === zeroAddress || key === BURN_TOKEN.toLowerCase() ? BURN_MIN_WEI : BURN_MIN_TOKEN;
    if (available < min) continue;

    const res = await execBurn(currency);
    if (res && !res.skipped && !res.error) {
      burns++;
      await sleep(1200);
    } else if (res?.error) {
      await sleep(400);
    }
  }
  if (burns) log("operator burns this tick", burns);
  return burns;
}

async function runOperator(games) {
  if (SKIP_OPERATOR) {
    log("operator pass skipped (SKIP_OPERATOR)");
    return;
  }
  log("operator pass…");
  await operatorSettleAll(games);
  if (!SKIP_BURN) await operatorBurnAll();
  else if (Math.random() < 0.05) log("burn disabled (ENABLE_BURN=1 when mint supports burn)");
}

// ─── tick ─────────────────────────────────────────────────────────────

async function tick(ourPersonas) {
  const ethBal = await publicClient.getBalance({ address: account.address });
  log("tick eth", formatEther(ethBal));

  /** @type {any[]} */
  const games = [];
  for (const c of currencies) {
    const currency = /** @type {`0x${string}`} */ (c === "0x0000000000000000000000000000000000000000" ? zeroAddress : c);
    try {
      games.push(await readGame("swap", currency));
      games.push(await readGame("donation", currency));
    } catch (e) {
      log("read fail", c, e?.message || e);
    }
  }

  // 1) Operator duties first (settle everything expired + burn protocol inventory)
  try {
    await runOperator(games);
  } catch (e) {
    log("operator pass error", e?.shortMessage || e?.message || e);
  }

  // prioritise: settle > open > expiring challenges > rest
  const now = Math.floor(Date.now() / 1000);
  games.sort((a, b) => {
    const score = (g) => {
      if (g.deadline > 0 && now >= g.deadline && g.leader !== zeroAddress) return 0;
      if (g.highScore === 0n) return 1;
      if (g.deadline > 0 && g.deadline - now < LEAD_PAD_SEC) return 2;
      return 3;
    };
    return score(a) - score(b);
  });

  let plays = 0;
  const maxPlays = Number(process.env.MAX_PLAYS_PER_TICK || 3);

  for (const game of games) {
    if (plays >= maxPlays) break;
    // skip pure ETH donation/swap spam every tick — only sometimes
    if (game.currency.toLowerCase() === zeroAddress && Math.random() < 0.55) continue;

    const p = plan(game, ourPersonas, ethBal);
    if (!p || p.action === "hold") {
      if (p?.reason && Math.random() < 0.15) {
        log("hold", await symbolOf(game.currency), game.kind, p.reason);
      }
      continue;
    }
    // settles already handled in operator pass
    if (p.action === "settle") continue;

    const player = pickPersona(ourPersonas, plays + game.round);
    try {
      if (p.action === "swap") await execSwap(p, player);
      else if (p.action === "donate") await execDonate(p, player);
      else if (p.action === "flash") await execFlash(p, player);
      plays++;
      await sleep(1500 + Math.random() * 2000);
    } catch (e) {
      log("play error", p.action, await symbolOf(game.currency), e?.shortMessage || e?.message || e);
    }
  }

  log("tick done plays", plays);
}

// ─── main ─────────────────────────────────────────────────────────────

async function main() {
  log("smart-players+operator crank", "wallet", account.address, ONCE ? "once" : `loop ${INTERVAL_MS}ms`);
  if (DRY) log("DRY RUN — no txs");

  const ourPersonas = personas(account.address);
  log(
    "personas",
    ourPersonas.map((p) => p.slice(0, 10)).join(" ")
  );

  await discover();
  await assertOperator();

  if (ONCE) {
    await tick(ourPersonas);
    return;
  }

  for (;;) {
    try {
      await tick(ourPersonas);
    } catch (e) {
      log("tick crash", e?.message || e);
    }
    // re-discover occasionally
    if (Math.random() < 0.1) {
      try {
        await discover();
      } catch {
        /* ignore */
      }
    }
    const wait = INTERVAL_MS + Math.floor(Math.random() * 15_000);
    log("sleep", wait, "ms");
    await sleep(wait);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
