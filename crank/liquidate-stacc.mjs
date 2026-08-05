#!/usr/bin/env node
/**
 * Liquidate all ERC-20 bags on staccoverflow.eth → ETH
 * KEEP: IOU + ROBINHOODS only
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  defineChain,
  zeroAddress,
  parseAbi,
  parseAbiItem,
  formatEther,
  formatUnits,
  maxUint256,
  getAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const RPC =
  process.env.RPC_URL ||
  "https://robinhood-mainnet.g.alchemy.com/v2/alch_-mFTJApAN8X4XgA_lVN8m";
const SWAP_ROUTER = "0x1EeFD34222db4d85b660c6C876526337BE293160";
const POOL_MANAGER = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const WETH = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73";
const MIN_SQRT = 4295128740n + 1n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970341n - 1n;

const KEEP = new Set([
  "0xf391999facbee613d4024191dd31060540bf0bed", // IOU
  "0xc42cf61c16aac797b991cf9c1ac8ae70ba74a286", // ROBINHOODS
]);

const DRY = process.argv.includes("--dry");

const rh = defineChain({
  id: 4663,
  name: "RH",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

let pk = readFileSync(homedir() + "/staccoverflow.eth", "utf8").trim();
if (!pk.startsWith("0x")) pk = "0x" + pk;
const account = privateKeyToAccount(pk);
const publicClient = createPublicClient({
  chain: rh,
  transport: http(RPC, { retryCount: 3 }),
});
const walletClient = createWalletClient({
  account,
  chain: rh,
  transport: http(RPC, { retryCount: 3 }),
});

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function withdraw(uint256)",
]);
const swapAbi = parseAbi([
  "function swap((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)",
]);
const initEvt = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
);

const HOOKS_TRY = [
  zeroAddress,
  "0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054",
  "0x831226cA4E8E621c19034Ed26a81b2167f1Fd4c3",
];
const FEES_TRY = [0, 100, 500, 3000, 10000, 10004, 30000, 300000, 930270, 930346];
const SPACING_TRY = [1, 10, 60, 200];

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function findEthPools(token) {
  const t = getAddress(token);
  const latest = await publicClient.getBlockNumber();
  const from = 20_000_000n;
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    const k = `${p.currency0}-${p.currency1}-${p.fee}-${p.tickSpacing}-${p.hooks}`.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    candidates.push(p);
  };

  const queries = [
    { currency0: zeroAddress, currency1: t },
    { currency0: t, currency1: zeroAddress },
    { currency0: WETH, currency1: t },
    { currency0: t, currency1: WETH },
  ];
  for (const args of queries) {
    for (let s = from; s <= latest; s += 2_000_000n) {
      const e = s + 1_999_999n > latest ? latest : s + 1_999_999n;
      try {
        const logs = await publicClient.getLogs({
          address: POOL_MANAGER,
          event: initEvt,
          args,
          fromBlock: s,
          toBlock: e,
        });
        for (const l of logs) {
          add({
            currency0: l.args.currency0,
            currency1: l.args.currency1,
            fee: Number(l.args.fee),
            tickSpacing: Number(l.args.tickSpacing),
            hooks: l.args.hooks,
          });
        }
      } catch {
        /* ignore chunk errors */
      }
    }
  }

  candidates.sort((a, b) => {
    const aN = a.currency0 === zeroAddress || a.currency1 === zeroAddress ? 0 : 1;
    const bN = b.currency0 === zeroAddress || b.currency1 === zeroAddress ? 0 : 1;
    if (aN !== bN) return aN - bN;
    return a.fee - b.fee;
  });
  return candidates;
}

async function ensureApprove(token, amount) {
  const cur = await publicClient.readContract({
    address: token,
    abi: erc20,
    functionName: "allowance",
    args: [account.address, SWAP_ROUTER],
  });
  if (cur >= amount) return;
  const h = await walletClient.writeContract({
    address: token,
    abi: erc20,
    functionName: "approve",
    args: [SWAP_ROUTER, maxUint256],
  });
  await publicClient.waitForTransactionReceipt({ hash: h });
  log("approved", token.slice(0, 10));
}

async function trySwap(token, bal, key) {
  const zeroForOne = key.currency0.toLowerCase() === token.toLowerCase();
  await ensureApprove(token, bal);
  const ethBefore = await publicClient.getBalance({ address: account.address });
  const h = await walletClient.writeContract({
    address: SWAP_ROUTER,
    abi: swapAbi,
    functionName: "swap",
    args: [
      key,
      {
        zeroForOne,
        amountSpecified: -bal,
        sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT,
      },
      { takeClaims: false, settleUsingBurn: false },
      "0x",
    ],
  });
  const r = await publicClient.waitForTransactionReceipt({ hash: h });
  const ethAfter = await publicClient.getBalance({ address: account.address });
  const gained = ethAfter > ethBefore ? ethAfter - ethBefore : 0n;
  return { ok: r.status === "success", hash: h, gained, status: r.status };
}

async function sellToken(token, bal, sym, dec) {
  if (token.toLowerCase() === WETH.toLowerCase()) {
    if (bal === 0n) return { ok: false, reason: "zero" };
    if (DRY) {
      log("DRY unwrap WETH", formatEther(bal));
      return { ok: true, dry: true };
    }
    try {
      const h = await walletClient.writeContract({
        address: WETH,
        abi: erc20,
        functionName: "withdraw",
        args: [bal],
      });
      const r = await publicClient.waitForTransactionReceipt({ hash: h });
      log("UNWRAP WETH", formatEther(bal), h, r.status);
      return { ok: r.status === "success", hash: h };
    } catch (e) {
      log("unwrap fail", e.shortMessage || e.message);
      return { ok: false, error: e.shortMessage };
    }
  }

  let pools = await findEthPools(token);
  if (!pools.length) {
    const t = getAddress(token);
    const tl = t.toLowerCase();
    const w = WETH.toLowerCase();
    for (const hooks of HOOKS_TRY) {
      for (const fee of FEES_TRY) {
        for (const tickSpacing of SPACING_TRY) {
          if (tl > zeroAddress) {
            pools.push({
              currency0: zeroAddress,
              currency1: t,
              fee,
              tickSpacing,
              hooks,
            });
          }
          if (tl < w) {
            pools.push({ currency0: t, currency1: WETH, fee, tickSpacing, hooks });
          } else {
            pools.push({ currency0: WETH, currency1: t, fee, tickSpacing, hooks });
          }
        }
      }
    }
  }

  const seen = new Set();
  pools = pools.filter((p) => {
    const k = `${p.currency0}-${p.currency1}-${p.fee}-${p.tickSpacing}-${p.hooks}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  if (DRY) {
    log("DRY sell", sym, formatUnits(bal, dec), "pools", pools.length);
    return { ok: pools.length > 0, dry: true };
  }

  const maxTry = Math.min(pools.length, 28);
  for (let i = 0; i < maxTry; i++) {
    const p = pools[i];
    const key = {
      currency0: p.currency0,
      currency1: p.currency1,
      fee: p.fee,
      tickSpacing: p.tickSpacing,
      hooks: p.hooks,
    };
    try {
      const zeroForOne = key.currency0.toLowerCase() === token.toLowerCase();
      await ensureApprove(token, bal);
      await publicClient.simulateContract({
        account: account.address,
        address: SWAP_ROUTER,
        abi: swapAbi,
        functionName: "swap",
        args: [
          key,
          {
            zeroForOne,
            amountSpecified: -bal,
            sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT,
          },
          { takeClaims: false, settleUsingBurn: false },
          "0x",
        ],
      });
      const res = await trySwap(token, bal, key);
      if (res.ok) {
        log("SELL", sym, formatUnits(bal, dec), "ethΔ", formatEther(res.gained || 0n), res.hash);
        return res;
      }
    } catch (e) {
      if (i === maxTry - 1) {
        log("sell fail", sym, e.shortMessage || e.message?.slice(0, 140));
      }
    }
  }
  return { ok: false, reason: "no working pool" };
}

async function main() {
  log("liquidate", account.address, DRY ? "DRY" : "LIVE");
  log("KEEP: IOU + ROBINHOODS only");
  log("ETH", formatEther(await publicClient.getBalance({ address: account.address })));

  const evt = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
  const latest = await publicClient.getBlockNumber();
  const tokens = new Set([...KEEP]);
  const from = latest > 800_000n ? latest - 800_000n : 0n;
  for (let s = from; s <= latest; s += 200_000n) {
    const e = s + 199_999n > latest ? latest : s + 199_999n;
    try {
      const logs = await publicClient.getLogs({
        event: evt,
        args: { to: account.address },
        fromBlock: s,
        toBlock: e,
      });
      for (const l of logs) tokens.add(l.address.toLowerCase());
    } catch {
      /* ignore */
    }
  }

  const bags = [];
  for (const addr of tokens) {
    try {
      const bal = await publicClient.readContract({
        address: addr,
        abi: erc20,
        functionName: "balanceOf",
        args: [account.address],
      });
      if (bal === 0n) continue;
      const sym = await publicClient
        .readContract({ address: addr, abi: erc20, functionName: "symbol" })
        .catch(() => "?");
      const dec = Number(
        await publicClient
          .readContract({ address: addr, abi: erc20, functionName: "decimals" })
          .catch(() => 18),
      );
      bags.push({ addr, bal, sym, dec, keep: KEEP.has(addr) });
    } catch {
      /* ignore */
    }
  }

  const sell = bags.filter((b) => !b.keep);
  const keep = bags.filter((b) => b.keep);
  log("keep", keep.map((b) => `${b.sym}=${formatUnits(b.bal, b.dec)}`).join(" | "));
  log("sell candidates", sell.length);

  const priority = (s) => {
    const u = (s || "").toUpperCase();
    if (["USDG", "CASHCAT", "VIRTUAL", "WETH", "BRODIE"].includes(u)) return 0;
    if (["NVDA", "TSLA", "MSFT", "AAPL", "GOOGL", "AMZN", "COIN"].includes(u)) return 1;
    return 2;
  };
  sell.sort((a, b) => priority(a.sym) - priority(b.sym));

  let ok = 0;
  let fail = 0;
  let skip = 0;
  for (const b of sell) {
    const eth = await publicClient.getBalance({ address: account.address });
    if (eth < 10n ** 14n) {
      log("LOW GAS stop", formatEther(eth));
      break;
    }
    const res = await sellToken(b.addr, b.bal, b.sym, b.dec);
    if (res.ok) ok++;
    else if (res.reason) {
      skip++;
      log("skip", b.sym, res.reason);
    } else fail++;
    await sleep(600);
  }

  try {
    const wbal = await publicClient.readContract({
      address: WETH,
      abi: erc20,
      functionName: "balanceOf",
      args: [account.address],
    });
    if (wbal > 0n) await sellToken(WETH, wbal, "WETH", 18);
  } catch {
    /* ignore */
  }

  log("=== SUMMARY ===");
  log("ok", ok, "fail", fail, "skip", skip);
  log("final ETH", formatEther(await publicClient.getBalance({ address: account.address })));
  for (const b of keep) {
    const bal = await publicClient.readContract({
      address: b.addr,
      abi: erc20,
      functionName: "balanceOf",
      args: [account.address],
    });
    log("KEEP", b.sym, formatUnits(bal, b.dec));
  }
  for (const b of sell) {
    const bal = await publicClient.readContract({
      address: b.addr,
      abi: erc20,
      functionName: "balanceOf",
      args: [account.address],
    });
    if (bal > 0n) log("LEFT", b.sym, formatUnits(bal, b.dec));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
