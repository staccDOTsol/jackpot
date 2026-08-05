/**
 * PeerFillBridge filler bot — watches OrderCreated, fills on dest, claims after attest.
 *
 * Env:
 *   ALCHEMY_API_KEY  — optional; used as https://{network}.g.alchemy.com/v2/{key}
 *   BRIDGE_ADDRESS   — PeerFillBridge on each chain (same if CREATE2; else map)
 *   FILLER_PK        — private key with inventory on dest chains
 *   RELAYER_MODE=1   — also attest fills (only if this key is relayer)
 *   CHAINS           — comma list e.g. eth-mainnet,arb-mainnet,base-mainnet,robinhood
 *
 * This is a skeleton: wires viem + polls logs. Production needs a real indexer DB.
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  encodeFunctionData,
  formatEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ALCHEMY_KEY = process.env.ALCHEMY_API_KEY || process.env.ALCHEMY_KEY || "";
const BRIDGE = process.env.BRIDGE_ADDRESS;
const PK = process.env.FILLER_PK;
const RELAYER_MODE = process.env.RELAYER_MODE === "1";

/** Alchemy network slug → chain meta. Extend freely. */
const ALCHEMY_NETWORKS = {
  "eth-mainnet": { id: 1, name: "ethereum", alchemy: "eth-mainnet" },
  "eth-sepolia": { id: 11155111, name: "sepolia", alchemy: "eth-sepolia" },
  "arb-mainnet": { id: 42161, name: "arbitrum", alchemy: "arb-mainnet" },
  "arb-sepolia": { id: 421614, name: "arbitrum-sepolia", alchemy: "arb-sepolia" },
  "opt-mainnet": { id: 10, name: "optimism", alchemy: "opt-mainnet" },
  "base-mainnet": { id: 8453, name: "base", alchemy: "base-mainnet" },
  "base-sepolia": { id: 84532, name: "base-sepolia", alchemy: "base-sepolia" },
  "polygon-mainnet": { id: 137, name: "polygon", alchemy: "polygon-mainnet" },
  "polygon-amoy": { id: 80002, name: "polygon-amoy", alchemy: "polygon-amoy" },
  // Robinhood Chain — Alchemy may not list; set RPC_4663
  robinhood: { id: 4663, name: "robinhood", rpcEnv: "RPC_4663" },
};

const abi = parseAbi([
  "event OrderCreated(bytes32 indexed orderId, address indexed user, address token, uint256 amountIn, uint256 amountOut, uint256 feeAmount, uint64 destChainId, address recipient, uint64 deadline)",
  "event OrderFilledDest(bytes32 indexed orderId, address indexed filler, address token, uint256 amountOut, address recipient, uint64 srcChainId)",
  "function fillOrder(bytes32 orderId, address user, address token, uint256 amountIn, uint256 amountOut, uint64 destChainId, address recipient, uint64 deadline, uint256 nonce, uint64 srcChainId) payable",
  "function attestFill(bytes32 orderId, address filler)",
  "function claimOrder(bytes32 orderId)",
  "function destFilled(bytes32) view returns (bool)",
  "function orders(bytes32) view returns (address user, address token, uint256 amountIn, uint256 amountOut, uint256 feeAmount, uint64 destChainId, address recipient, uint64 deadline, uint8 status, address filler)",
]);

function rpcUrl(net) {
  if (net.rpcEnv && process.env[net.rpcEnv]) return process.env[net.rpcEnv];
  if (process.env[`RPC_${net.id}`]) return process.env[`RPC_${net.id}`];
  if (ALCHEMY_KEY && net.alchemy) {
    return `https://${net.alchemy}.g.alchemy.com/v2/${ALCHEMY_KEY}`;
  }
  throw new Error(`No RPC for ${net.name} — set RPC_${net.id} or ALCHEMY_API_KEY`);
}

function clientFor(net) {
  const chain = {
    id: net.id,
    name: net.name,
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl(net)] } },
  };
  const transport = http(rpcUrl(net));
  const publicClient = createPublicClient({ chain, transport });
  let walletClient = null;
  if (PK) {
    const account = privateKeyToAccount(PK.startsWith("0x") ? PK : `0x${PK}`);
    walletClient = createWalletClient({ account, chain, transport });
  }
  return { publicClient, walletClient, chain };
}

async function main() {
  if (!BRIDGE) {
    console.error("Set BRIDGE_ADDRESS");
    process.exit(1);
  }
  const names = (process.env.CHAINS || "eth-mainnet,arb-mainnet,base-mainnet,robinhood")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const chains = [];
  for (const n of names) {
    const meta = ALCHEMY_NETWORKS[n];
    if (!meta) {
      console.warn("skip unknown chain slug", n);
      continue;
    }
    try {
      chains.push({ ...meta, ...clientFor(meta) });
      console.log("rpc ok", meta.name, meta.id);
    } catch (e) {
      console.warn("skip", meta.name, e.message);
    }
  }
  if (chains.length === 0) {
    console.error("no chains");
    process.exit(1);
  }

  console.log(
    "filler bot up · bridge",
    BRIDGE,
    "· chains",
    chains.map((c) => c.name).join(","),
    RELAYER_MODE ? "· RELAYER_MODE" : "",
  );
  console.log("poll OrderCreated every 12s — implement nonce recovery from calldata/indexer for prod fills");

  // Skeleton: log open orders; full auto-fill needs stored nonce + dest inventory checks.
  setInterval(async () => {
    for (const c of chains) {
      try {
        const latest = await c.publicClient.getBlockNumber();
        const from = latest > 2000n ? latest - 2000n : 0n;
        const logs = await c.publicClient.getLogs({
          address: BRIDGE,
          event: {
            type: "event",
            name: "OrderCreated",
            inputs: [
              { name: "orderId", type: "bytes32", indexed: true },
              { name: "user", type: "address", indexed: true },
              { name: "token", type: "address", indexed: false },
              { name: "amountIn", type: "uint256", indexed: false },
              { name: "amountOut", type: "uint256", indexed: false },
              { name: "feeAmount", type: "uint256", indexed: false },
              { name: "destChainId", type: "uint64", indexed: false },
              { name: "recipient", type: "address", indexed: false },
              { name: "deadline", type: "uint64", indexed: false },
            ],
          },
          fromBlock: from,
          toBlock: latest,
        });
        for (const log of logs) {
          const fee = log.args.feeAmount;
          console.log(
            `[${c.name}] order`,
            log.args.orderId?.slice?.(0, 12),
            "→ chain",
            log.args.destChainId?.toString?.(),
            "fee",
            fee != null ? formatEther(fee) : "?",
            "ETH-units",
          );
        }
      } catch (e) {
        console.warn(c.name, "poll err", e.shortMessage || e.message);
      }
    }
  }, 12_000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
