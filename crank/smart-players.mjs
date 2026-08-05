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
 * Operator (key must be burnOperator = hook deployer / anon on holdsum):
 * - Settles ALL expired swap/donation rounds every tick
 * - Optional protocol sink via burnProtocolFees (swap→IOU→0xdead when ENABLE_BURN=1)
 *
 * Crowns/creator/dev: ERC-6909 stream live on trades; no claim(). Settle only for expired rounds.
 *
 * Usage:
 *   PRIVATE_KEY=0x… node smart-players.mjs
 *   PRIVATE_KEY=0x… node smart-players.mjs --once
 *   INTERVAL_MS=45000 MAX_ETH_PER_PLAY=0.00003 node smart-players.mjs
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
/** holdsum hook (anon deploy) — RH 4663 */
const HOOK = "0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054";
const FACTORY = "0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9";
const POOL_MANAGER = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const SWAP_ROUTER = "0x1EeFD34222db4d85b660c6C876526337BE293160";
const DONATE_ROUTER = "0x3658f352D2822c11EAb921A62DFdf4EFf0D94478";
const FLASH_ROUTER = "0x3d140ac51367A1dd7fAa2b1c3b552ced2D9D3E58";
/** Protocol route mint (setBurnToken) = IOU → 0xdead */
const BURN_TOKEN = "0xf391999FACbEE613D4024191Dd31060540BF0bEd";
const BURN_ROUTER = "0xd79397EAc065dc291c8d146564dA2dEa6A534587";
const DEPLOY_BLOCK = 27_211_579n;

const SEED_CURRENCIES = [
  zeroAddress,
  "0xf391999FACbEE613D4024191Dd31060540BF0bEd", // IOU
  "0x020bfC650A365f8BB26819deAAbF3E21291018b4", // CASHCAT
  "0x45F82AC5d507e988f7406935da8eEfe495a360e0", // BRODIE
];

const INTERVAL_MS = Number(process.env.INTERVAL_MS || 45_000);
/** Cheap default stakes — keep board alive without dumping gas */
const MAX_ETH_PER_PLAY = parseEther(process.env.MAX_ETH_PER_PLAY || "0.00003");
const MIN_ETH_PER_PLAY = parseEther(process.env.MIN_ETH_PER_PLAY || "0.000008");
const LEAD_PAD_SEC = Number(process.env.LEAD_PAD_SEC || 18 * 60);
const CHALLENGE_WINDOW_SEC = Number(process.env.CHALLENGE_WINDOW_SEC || 50 * 60);
const PERSONA_COUNT = Number(process.env.PERSONA_COUNT || 5);
/** Tiny protocol accruals still worth sinking (ETH ~3e14 on hook today). */
const BURN_MIN_WEI = parseEther(process.env.BURN_MIN_ETH || "0.0000001");
const BURN_MIN_TOKEN = BigInt(process.env.BURN_MIN_TOKEN || "1000000000000");
const MAX_BURNS_PER_TICK = Number(process.env.MAX_BURNS_PER_TICK || 4);
const SKIP_OPERATOR = process.env.SKIP_OPERATOR === "1" || process.env.SKIP_OPERATOR === "true";
/** Protocol sink (IOU→dead). On by default for holdsum; set ENABLE_BURN=0 to skip. */
const ENABLE_BURN = process.env.ENABLE_BURN !== "0" && process.env.ENABLE_BURN !== "false";
const SKIP_BURN =
  !ENABLE_BURN ||
  process.env.SKIP_BURN === "1" ||
  process.env.SKIP_BURN === "true";
/**
 * Ranker (play) is optional. Operator duties (settle + burn) always run first.
 * SKIP_PLAY=1 or MODE=operator → cranker only (no crown farming).
 * Default: play on (legacy). Fly sets SKIP_PLAY=1.
 */
const SKIP_PLAY =
  process.env.SKIP_PLAY === "1" ||
  process.env.SKIP_PLAY === "true" ||
  process.env.MODE === "operator" ||
  process.env.MODE === "crank";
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
 * @typedef {{ currency0: `0x${string}`, currency1: `0x${string}`, fee: number, tickSpacing: number, poolId: `0x${string}`, hooks: `0x${string}` }} Pool
 */

/** @type {Map<string, Pool[]>} */
const poolsByCurrency = new Map();
/** Pools that pair a fee currency with burnToken (IOU) — only these are burn-routable. */
/** @type {Map<string, Pool>} */
const burnRouteByInput = new Map();
/** @type {Set<string>} */
const currencies = new Set(SEED_CURRENCIES.map((c) => c.toLowerCase()));

function rememberPool(pool) {
  for (const c of [pool.currency0, pool.currency1]) {
    const k = c.toLowerCase();
    currencies.add(k);
    if (!poolsByCurrency.has(k)) poolsByCurrency.set(k, []);
    const arr = poolsByCurrency.get(k);
    if (!arr.some((p) => p.poolId === pool.poolId && p.poolId !== "0x")) {
      if (!arr.some((p) => p.currency0 === pool.currency0 && p.currency1 === pool.currency1 && p.hooks === pool.hooks)) {
        arr.push(pool);
      }
    }
  }
  // index burn routes: input ≠ IOU, other side is IOU
  const jp = BURN_TOKEN.toLowerCase();
  const c0 = pool.currency0.toLowerCase();
  const c1 = pool.currency1.toLowerCase();
  if (c0 === jp && c1 !== jp) {
    // prefer no-hook (avoids BurnRouterOutputMismatch from 1% hook fee on burn swap)
    const prev = burnRouteByInput.get(c1);
    if (!prev || (prev.hooks !== zeroAddress && pool.hooks === zeroAddress)) {
      burnRouteByInput.set(c1, pool);
    }
  } else if (c1 === jp && c0 !== jp) {
    const prev = burnRouteByInput.get(c0);
    if (!prev || (prev.hooks !== zeroAddress && pool.hooks === zeroAddress)) {
      burnRouteByInput.set(c0, pool);
    }
  }
}

async function discover() {
  const latest = await publicClient.getBlockNumber();
  // full range from hook deploy — need burn routes (incl. no-hook ETH/IOU)
  const from = DEPLOY_BLOCK;
  try {
    // jackpot play pools
    const hookLogs = await publicClient.getLogs({
      address: POOL_MANAGER,
      event: initializeEvent,
      args: { hooks: HOOK },
      fromBlock: from,
      toBlock: latest,
    });
    for (const l of hookLogs) {
      const c0 = /** @type {`0x${string}`} */ (l.args.currency0);
      const c1 = /** @type {`0x${string}`} */ (l.args.currency1);
      if (l.args.fee !== 0) continue;
      rememberPool({
        currency0: c0,
        currency1: c1,
        fee: 0,
        tickSpacing: Number(l.args.tickSpacing ?? 60),
        poolId: /** @type {`0x${string}`} */ (l.args.id),
        hooks: /** @type {`0x${string}`} */ (l.args.hooks),
      });
    }
  } catch (e) {
    log("discover hook pools failed", e?.shortMessage || e?.message || e);
  }

  // burn-route pools: any init involving burnToken (IOU), including hooks=0
  try {
    const iou = /** @type {`0x${string}`} */ (BURN_TOKEN);
    // currency1 = IOU (ETH/IOU, token/IOU with IOU as c1)
    for (const args of [{ currency1: iou }, { currency0: iou }]) {
      try {
        const logs = await publicClient.getLogs({
          address: POOL_MANAGER,
          event: initializeEvent,
          args,
          fromBlock: from,
          toBlock: latest,
        });
        for (const l of logs) {
          if (l.args.fee !== 0) continue;
          rememberPool({
            currency0: /** @type {`0x${string}`} */ (l.args.currency0),
            currency1: /** @type {`0x${string}`} */ (l.args.currency1),
            fee: 0,
            tickSpacing: Number(l.args.tickSpacing ?? 60),
            poolId: /** @type {`0x${string}`} */ (l.args.id),
            hooks: /** @type {`0x${string}`} */ (l.args.hooks ?? zeroAddress),
          });
        }
      } catch {
        /* chunk/filter may fail on some RPCs */
      }
    }
  } catch (e) {
    log("discover burn routes failed", e?.shortMessage || e?.message || e);
  }

  log(
    "currencies",
    currencies.size,
    "pool-links",
    [...poolsByCurrency.values()].reduce((n, a) => n + a.length, 0),
    "burn-routes",
    burnRouteByInput.size,
    [...burnRouteByInput.entries()]
      .slice(0, 6)
      .map(([k, p]) => `${k.slice(0, 8)}→IOU hooks=${p.hooks.slice(0, 8)}`)
      .join(" ")
  );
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
    fee: pool.fee ?? 0,
    tickSpacing: pool.tickSpacing || 60,
    // burn routes may use hooks=0; play pools use HOOK
    hooks: pool.hooks && pool.hooks !== "0x" ? pool.hooks : HOOK,
  };
}

/**
 * Pool where `input` trades against burnToken (IOU).
 * **Only real initialized pools** — never fabricate keys (that was PoolNotInitialized spam).
 * Prefer hooks=0 (no jackpot fee on the burn hop → avoids BurnRouterOutputMismatch).
 */
function jackpotRoutePool(inputCurrency) {
  const input = inputCurrency.toLowerCase();
  const jp = BURN_TOKEN.toLowerCase();
  if (input === jp) return null;
  const routed = burnRouteByInput.get(input);
  if (routed) return routed;
  // fallback: scan pools for this input that touch IOU
  const list = poolsFor(inputCurrency);
  const hits = list.filter((p) => {
    const a = p.currency0.toLowerCase();
    const b = p.currency1.toLowerCase();
    return (a === input && b === jp) || (b === input && a === jp);
  });
  if (hits.length === 0) return null;
  hits.sort((a, b) => {
    const a0 = a.hooks === zeroAddress || a.hooks?.toLowerCase?.() === zeroAddress ? 0 : 1;
    const b0 = b.hooks === zeroAddress || b.hooks?.toLowerCase?.() === zeroAddress ? 0 : 1;
    return a0 - b0;
  });
  return hits[0];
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
          fee: key.fee ?? 0,
          tickSpacing: key.tickSpacing,
          // must match the real pool (hooks=0 burn book, not always jackpot HOOK)
          hooks: key.hooks ?? HOOK,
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
 * Burn one currency's protocol inventory → IOU → 0xdead.
 * - IOU inventory: direct transfer to dead (no route)
 * - else: single-hop via V4SingleHopBurnRouter on a **real** input/IOU pool
 *   (prefer hooks=0 so hook 1% doesn't break BurnRouterOutputMismatch)
 */
async function execBurn(inputCurrency) {
  const available = await protocolFeeBal(inputCurrency);
  const isNative = inputCurrency.toLowerCase() === zeroAddress;
  const isIou = inputCurrency.toLowerCase() === BURN_TOKEN.toLowerCase();
  const minKeep = isNative || isIou ? BURN_MIN_WEI : BURN_MIN_TOKEN;
  if (available < minKeep) {
    return { skipped: true, reason: "below min", available };
  }

  const amount = available;
  let routeData = "0x";
  let minAmountOut = 1n;

  if (isIou) {
    minAmountOut = amount; // 1:1 sink
  } else {
    const pool = jackpotRoutePool(inputCurrency);
    if (!pool) {
      return { skipped: true, reason: "no IOU route pool (skip fabricate)", available };
    }
    routeData = encodeBurnRoute(pool, inputCurrency);
    minAmountOut = 1n;
  }

  const sym = await symbolOf(inputCurrency);
  if (DRY) {
    log("DRY burn", sym, amount.toString(), isIou ? "direct-IOU" : "swap→IOU→dead");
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
      isIou ? "direct-IOU→dead" : "swap→IOU→dead",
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

  // Only burn currencies we can actually route: ETH/IOU + any input with real IOU pool + direct IOU
  const order = [
    zeroAddress,
    BURN_TOKEN,
    ...[...burnRouteByInput.keys()].filter((c) => c !== zeroAddress && c !== BURN_TOKEN.toLowerCase()),
  ];
  const seen = new Set();
  let burns = 0;
  let skippedNoRoute = 0;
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

    // skip if no route (except direct IOU)
    if (key !== BURN_TOKEN.toLowerCase() && !jackpotRoutePool(currency)) {
      skippedNoRoute++;
      continue;
    }

    const res = await execBurn(currency);
    if (res && !res.skipped && !res.error) {
      burns++;
      await sleep(1200);
    } else if (res?.skipped) {
      if (res.reason?.includes("no IOU")) skippedNoRoute++;
    } else if (res?.error) {
      await sleep(400);
    }
  }
  if (burns) log("operator burns this tick", burns);
  else if (skippedNoRoute && Math.random() < 0.2) {
    log("burn: no IOU routes for", skippedNoRoute, "currencies (only ETH/IOU burnable until multi-hop)");
  }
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

  // 1) Operator duties first (settle expired + burn protocol inventory → IOU → 0xdead)
  try {
    await runOperator(games);
  } catch (e) {
    log("operator pass error", e?.shortMessage || e?.message || e);
  }

  // 2) Ranker / smart-player (optional — skip on Fly operator mode)
  if (SKIP_PLAY) {
    log("tick done plays 0 (SKIP_PLAY / operator mode — cranker only)");
    return;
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
  log(
    "crank",
    "wallet",
    account.address,
    ONCE ? "once" : `loop ${INTERVAL_MS}ms`,
    SKIP_PLAY ? "MODE=operator (no ranker)" : "MODE=player+operator",
    SKIP_BURN ? "burn=off" : "burn=on"
  );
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
