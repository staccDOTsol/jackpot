#!/usr/bin/env node
/**
 * Bootstrap holdsum from staccoverflow.eth:
 *  1) gas on operator + stacc reserve
 *  2) deepen ETH/IOU (jackpot hook + keep no-hook burn book)
 *  3) deepen ETH/CASHCAT (buy CAT then seed)
 *  4) open donate crowns (IOU, CASHCAT, ETH if possible)
 *
 * Usage:
 *   node bootstrap-holdsum.mjs           # wait for ETH then run
 *   node bootstrap-holdsum.mjs --now     # run with whatever is there (scaled)
 *   MIN_ETH=2 node bootstrap-holdsum.mjs # wait until >= 2 ETH
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  defineChain,
  zeroAddress,
  parseAbi,
  parseEther,
  formatEther,
  formatUnits,
  maxUint256,
  encodePacked,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const RPC =
  process.env.RPC_URL ||
  "https://robinhood-mainnet.g.alchemy.com/v2/alch_-mFTJApAN8X4XgA_lVN8m";
const HOOK = "0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054";
const SWAP_ROUTER = "0x1EeFD34222db4d85b660c6C876526337BE293160";
const DONATE_ROUTER = "0x3658f352D2822c11EAb921A62DFdf4EFf0D94478";
const LIQ = "0xeb0C3C403A64069659D3Ee39a6fC538351a8c456";
const FACTORY = "0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9";
const OP = "0x2a8196A447D2066e26E96E0528F2458A83A681Ce";
const IOU = "0xf391999FACbEE613D4024191Dd31060540BF0bEd";
const CASHCAT = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
const BRODIE = "0x45F82AC5d507e988f7406935da8eEfe495a360e0";
const MIN_SQRT = 4295128740n + 1n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970341n - 1n;

const NOW = process.argv.includes("--now");
const MIN_ETH = parseEther(process.env.MIN_ETH || "1.5"); // wait threshold
const STACC_GAS_RESERVE = parseEther("0.08");
const OP_TARGET = parseEther("0.12");

const rh = defineChain({
  id: 4663,
  name: "RH",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

let pk = readFileSync(homedir() + "/staccoverflow.eth", "utf8").trim();
if (!pk.startsWith("0x")) pk = "0x" + pk;
const account = privateKeyToAccount(pk);
const publicClient = createPublicClient({ chain: rh, transport: http(RPC, { retryCount: 3 }) });
const walletClient = createWalletClient({ account, chain: rh, transport: http(RPC, { retryCount: 3 }) });

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const swapAbi = parseAbi([
  "function swap((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)",
]);
const donateAbi = parseAbi([
  "function donate((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint256 amount0, uint256 amount1, bytes hookData) payable returns (int256)",
]);
const liqAbi = parseAbi([
  "function modifyLiquidity((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt) params, bytes hookData) payable returns (int256)",
]);
const facAbi = parseAbi([
  "function initializePool((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24)",
]);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ethKey(token, hooks = HOOK) {
  const t = token.toLowerCase();
  // native is always currency0
  return {
    currency0: zeroAddress,
    currency1: token,
    fee: 0,
    tickSpacing: 60,
    hooks,
  };
}

async function approve(token, spender) {
  const a = await publicClient.readContract({
    address: token,
    abi: erc20,
    functionName: "allowance",
    args: [account.address, spender],
  });
  if (a > 10n ** 40n) return;
  const h = await walletClient.writeContract({
    address: token,
    abi: erc20,
    functionName: "approve",
    args: [spender, maxUint256],
  });
  await publicClient.waitForTransactionReceipt({ hash: h });
  log("approved", token.slice(0, 10), "→", spender.slice(0, 10));
}

async function waitForFunds() {
  log("waiting for ETH on", account.address, "min", formatEther(MIN_ETH));
  for (;;) {
    const bal = await publicClient.getBalance({ address: account.address });
    log("balance", formatEther(bal));
    if (bal >= MIN_ETH) return bal;
    await sleep(15_000);
  }
}

/** Full-range-ish liquidity with ETH value + token bag */
async function seedEthToken(token, ethIn, tokenIn, hooks, label) {
  const key = ethKey(token, hooks);
  // try init (ignore if exists)
  try {
    // rough mid: use existing pool price or 1e12 style
    const sqrtP = 79228162514264337593543950336n; // 1:1 Q96-ish default; existing pools ignore
    await walletClient.writeContract({
      address: FACTORY,
      abi: facAbi,
      functionName: "initializePool",
      args: [key, sqrtP],
    }).then(async (h) => {
      await publicClient.waitForTransactionReceipt({ hash: h });
      log(label, "init", h);
    });
  } catch {
    log(label, "pool exists / init skip");
  }

  await approve(token, LIQ);
  const MIN = -887220;
  const MAX = 887220;
  // try decreasing liquidity until succeeds
  let liqDelta = ethIn > parseEther("0.5") ? 10n ** 16n : 5n ** 15n;
  if (tokenIn > 10n ** 22n) liqDelta = 10n ** 17n;
  for (const L of [liqDelta, liqDelta / 2n, liqDelta / 10n, 10n ** 15n, 10n ** 14n]) {
    try {
      const h = await walletClient.writeContract({
        address: LIQ,
        abi: liqAbi,
        functionName: "modifyLiquidity",
        args: [
          key,
          {
            tickLower: MIN,
            tickUpper: MAX,
            liquidityDelta: L,
            salt: "0x" + "00".repeat(31) + "01",
          },
          "0x",
        ],
        value: ethIn,
      });
      const r = await publicClient.waitForTransactionReceipt({ hash: h });
      log(label, "LIQ", formatEther(ethIn), "ETH + tokens L=", L.toString(), r.status, h);
      return r.status === "success";
    } catch (e) {
      log(label, "liq try fail", L.toString(), e.shortMessage || e.message?.slice(0, 100));
    }
  }
  return false;
}

/** Buy token with exact ETH via swap router */
async function buyTokenWithEth(token, ethIn, hooks = HOOK) {
  const key = ethKey(token, hooks);
  // ETH is currency0 → zeroForOne true sells ETH for token1
  const hookData = encodePacked(["address"], [account.address]);
  const h = await walletClient.writeContract({
    address: SWAP_ROUTER,
    abi: swapAbi,
    functionName: "swap",
    args: [
      key,
      {
        zeroForOne: true,
        amountSpecified: -ethIn,
        sqrtPriceLimitX96: MIN_SQRT,
      },
      { takeClaims: false, settleUsingBurn: false },
      hookData,
    ],
    value: ethIn,
  });
  const r = await publicClient.waitForTransactionReceipt({ hash: h });
  log("BUY", token.slice(0, 10), formatEther(ethIn), "ETH", r.status, h);
  return r.status === "success";
}

/** Small donate to open crown */
async function openDonate(token, amountToken, ethSide = 0n, hooks = HOOK) {
  const key = ethKey(token, hooks);
  const hookData = encodePacked(["address"], [account.address]);
  if (token.toLowerCase() !== zeroAddress) await approve(token, DONATE_ROUTER);
  // donate: amount0 = ETH, amount1 = token when c0=ETH
  const amount0 = ethSide;
  const amount1 = amountToken;
  try {
    const h = await walletClient.writeContract({
      address: DONATE_ROUTER,
      abi: donateAbi,
      functionName: "donate",
      args: [key, amount0, amount1, hookData],
      value: amount0,
    });
    const r = await publicClient.waitForTransactionReceipt({ hash: h });
    log("DONATE open", token.slice(0, 10), r.status, h);
    return r.status === "success";
  } catch (e) {
    log("donate fail", e.shortMessage || e.message?.slice(0, 120));
    // fallback: tiny swap to open swap crown
    try {
      const ethIn = parseEther("0.002");
      await buyTokenWithEth(token, ethIn, hooks);
      log("SWAP score fallback ok");
      return true;
    } catch (e2) {
      log("swap fallback fail", e2.shortMessage || e2.message?.slice(0, 100));
      return false;
    }
  }
}

async function step1_gas(bal) {
  log("=== 1) GAS ===");
  const opBal = await publicClient.getBalance({ address: OP });
  if (opBal < OP_TARGET) {
    const need = OP_TARGET - opBal;
    const send = need < bal / 20n ? need : bal / 20n; // cap 5% of bag
    if (send > parseEther("0.01")) {
      const h = await walletClient.sendTransaction({ to: OP, value: send });
      await publicClient.waitForTransactionReceipt({ hash: h });
      log("funded operator", formatEther(send), h);
    }
  } else log("op gas ok", formatEther(opBal));
  log("stacc ETH", formatEther(await publicClient.getBalance({ address: account.address })));
}

async function step2_iou(budget) {
  log("=== 2) ETH/IOU DEPTH ===", formatEther(budget), "ETH");
  const iouBal = await publicClient.readContract({
    address: IOU,
    abi: erc20,
    functionName: "balanceOf",
    args: [account.address],
  });
  // use up to 15% of IOU bag or 200k IOU
  let iouIn = iouBal / 8n;
  const cap = 200_000n * 10n ** 18n;
  if (iouIn > cap) iouIn = cap;
  // jackpot hook pool (main product)
  await seedEthToken(IOU, budget * 70n / 100n, iouIn, HOOK, "ETH/IOU hook");
  // no-hook burn book (keep burn path liquid)
  await seedEthToken(IOU, budget * 30n / 100n, iouIn / 4n, zeroAddress, "ETH/IOU nohook");
}

async function step3_venues(budget) {
  log("=== 3) SPRAY VENUES ===", formatEther(budget), "ETH");
  // CASHCAT: buy half budget, seed rest+tokens
  const buy = budget * 40n / 100n;
  const seedEth = budget * 50n / 100n;
  try {
    await buyTokenWithEth(CASHCAT, buy, HOOK);
  } catch (e) {
    log("CASHCAT buy fail", e.shortMessage || e.message?.slice(0, 100));
  }
  const catBal = await publicClient.readContract({
    address: CASHCAT,
    abi: erc20,
    functionName: "balanceOf",
    args: [account.address],
  });
  await seedEthToken(CASHCAT, seedEth, catBal > 0n ? catBal / 2n : 0n, HOOK, "ETH/CASHCAT");

  // BRODIE if budget left
  const rest = budget * 10n / 100n;
  if (rest > parseEther("0.05")) {
    try {
      await buyTokenWithEth(BRODIE, rest / 2n, HOOK);
      const bBal = await publicClient.readContract({
        address: BRODIE,
        abi: erc20,
        functionName: "balanceOf",
        args: [account.address],
      });
      await seedEthToken(BRODIE, rest / 2n, bBal / 2n, HOOK, "ETH/BRODIE");
    } catch (e) {
      log("BRODIE skip", e.shortMessage || e.message?.slice(0, 80));
    }
  }
}

async function step4_crowns() {
  log("=== 4) OPEN CROWNS ===");
  // donate small IOU
  const iouBal = await publicClient.readContract({
    address: IOU,
    abi: erc20,
    functionName: "balanceOf",
    args: [account.address],
  });
  if (iouBal > 10n ** 18n) {
    await openDonate(IOU, 10n ** 18n, 0n, HOOK); // 1 IOU donate
  }
  const catBal = await publicClient.readContract({
    address: CASHCAT,
    abi: erc20,
    functionName: "balanceOf",
    args: [account.address],
  });
  if (catBal > 10n ** 15n) {
    await openDonate(CASHCAT, catBal / 100n, 0n, HOOK);
  }
  // tiny ETH-side activity via CASHCAT buy scores swap crown path
  try {
    await buyTokenWithEth(CASHCAT, parseEther("0.003"), HOOK);
    await buyTokenWithEth(IOU, parseEther("0.003"), HOOK);
  } catch (e) {
    log("score swaps", e.shortMessage || e.message?.slice(0, 80));
  }
}

async function main() {
  log("bootstrap holdsum", account.address, NOW ? "NOW" : "WAIT");
  let bal = await publicClient.getBalance({ address: account.address });
  if (!NOW && bal < MIN_ETH) bal = await waitForFunds();
  else if (bal < parseEther("0.2")) {
    log("FATAL: only", formatEther(bal), "ETH — send funds to", account.address);
    process.exit(1);
  }

  bal = await publicClient.getBalance({ address: account.address });
  log("working balance", formatEther(bal), "ETH");

  // leave gas reserve
  let spendable = bal > STACC_GAS_RESERVE ? bal - STACC_GAS_RESERVE : bal / 2n;
  await step1_gas(spendable);
  bal = await publicClient.getBalance({ address: account.address });
  spendable = bal > STACC_GAS_RESERVE ? bal - STACC_GAS_RESERVE : bal / 2n;

  // allocation of spendable: 40% IOU depth, 45% venues, 10% crowns leftover, 5% buffer
  const b2 = (spendable * 40n) / 100n;
  const b3 = (spendable * 45n) / 100n;
  await step2_iou(b2);
  await step3_venues(b3);
  await step4_crowns();

  const final = await publicClient.getBalance({ address: account.address });
  const iou = await publicClient.readContract({
    address: IOU,
    abi: erc20,
    functionName: "balanceOf",
    args: [account.address],
  });
  const cat = await publicClient.readContract({
    address: CASHCAT,
    abi: erc20,
    functionName: "balanceOf",
    args: [account.address],
  });
  log("=== DONE ===");
  log("stacc ETH", formatEther(final));
  log("stacc IOU", formatUnits(iou, 18));
  log("stacc CASHCAT", formatUnits(cat, 18));
  log("op ETH", formatEther(await publicClient.getBalance({ address: OP })));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
