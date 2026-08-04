import {
  createWalletClient,
  custom,
  decodeEventLog,
  parseAbi,
  parseAbiItem,
  parseEther,
  type Address,
  type Hash,
} from "viem";
import { client, ONE_TX_LAUNCHER, robinhood } from "./chain";
import pairsData from "./pairs.json";

export interface Pair {
  address: Address;
  symbol: string;
  mcap: number;
}

export const PAIRS = pairsData as Pair[];

const launcherAbi = parseAbi([
  "function launch(string name, string symbol, address[] pairs, uint256 perPool, int24 tickSpacing) returns (address token, uint256 created)",
  "function tokenCreator(address token) view returns (address)",
  "function claimCreatorFees(address token, address currency)",
  "event Launched(address indexed token, address indexed creator, string name, string symbol, uint256 pools)",
]);

const launchedEvent = parseAbiItem(
  "event Launched(address indexed token, address indexed creator, string name, string symbol, uint256 pools)",
);

/** True if the launcher contract is deployed on-chain (UI gates on this). */
export async function launcherReady(): Promise<boolean> {
  const code = await client.getBytecode({ address: ONE_TX_LAUNCHER });
  return !!code && code !== "0x";
}

export interface LaunchArgs {
  account: Address;
  name: string;
  symbol: string;
  pairs: Address[];
  perPool: string; // human units of the new token per pool
}

export interface LaunchResult {
  tx: Hash;
  token: Address | null;
}

/** One-tx launch: deploy token + open a single-sided pool against each pair. */
export async function launchToken(a: LaunchArgs): Promise<LaunchResult> {
  if (!window.ethereum) throw new Error("no wallet installed");
  const wallet = createWalletClient({ chain: robinhood, transport: custom(window.ethereum) });
  const { request } = await client.simulateContract({
    account: a.account,
    address: ONE_TX_LAUNCHER,
    abi: launcherAbi,
    functionName: "launch",
    args: [a.name, a.symbol, a.pairs, parseEther(a.perPool), 60],
  });
  const tx = await wallet.writeContract(request);
  const receipt = await client.waitForTransactionReceipt({ hash: tx });
  let token: Address | null = null;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== ONE_TX_LAUNCHER.toLowerCase()) continue;
    try {
      const decoded = decodeEventLog({
        abi: [launchedEvent],
        data: log.data,
        topics: log.topics,
      });
      if (decoded.eventName === "Launched") {
        token = decoded.args.token as Address;
        break;
      }
    } catch {
      /* not our event */
    }
  }
  return { tx, token };
}
