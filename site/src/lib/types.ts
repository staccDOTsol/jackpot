export type GameKind = "swap" | "donation";

export interface MiniGame {
  kind: GameKind;
  round: number;
  /** unix ms; 0 = no live round */
  deadline: number;
  leader: string | null;
  /** current round record, in-kind units of the currency */
  highScore: number;
  /** current incumbent receiver earning the per-trade stream */
  incumbent: string | null;
  /** cumulative amount streamed to the incumbent this round (display) */
  streamed: number;
}

export interface PoolRef {
  poolId: string;
  label: string;
  /** other side of the pair */
  counterCurrency: string;
  /** rough liquidity depth score for default-route ranking */
  depth: number;
  /** full v4 PoolKey fields (fee is always 0, hooks is the JACKPOT hook) */
  currency0: string;
  currency1: string;
  tickSpacing: number;
}

export interface CurrencyBoard {
  address: string;
  symbol: string;
  decimals: number;
  swap: MiniGame;
  donation: MiniGame;
  pools: PoolRef[];
  /** total fee volume this round, display units */
  feeVolume: number;
}

export type DataStatus = "loading" | "live" | "demo" | "error";

export interface BoardSnapshot {
  status: DataStatus;
  currencies: CurrencyBoard[];
  /** ms timestamp of snapshot */
  at: number;
}
