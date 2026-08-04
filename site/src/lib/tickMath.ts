/**
 * Minimal Uniswap v3/v4 tick + liquidity math for single-sided ETH/token seeds.
 * Ported from v4-core TickMath + v4-periphery LiquidityAmounts (amount1 path).
 */

const Q96 = 1n << 96n;
const MIN_TICK = -887272;
const MAX_TICK = 887272;
const MIN_SQRT = 4295128739n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970342n;

function mulShift(val: bigint, mulBy: bigint): bigint {
  return (val * mulBy) >> 128n;
}

/** sqrtPriceX96 at `tick` (exact Uniswap bit table). */
export function getSqrtRatioAtTick(tick: number): bigint {
  if (tick < MIN_TICK || tick > MAX_TICK) throw new Error("tick out of range");
  const absTick = tick < 0 ? -tick : tick;

  let ratio =
    (absTick & 0x1) !== 0
      ? 0xfffcb933bd6fad37aa2d162d1a594001n
      : 0x100000000000000000000000000000000n;
  if (absTick & 0x2) ratio = mulShift(ratio, 0xfff97272373d413259a46990580e213an);
  if (absTick & 0x4) ratio = mulShift(ratio, 0xfff2e50f5f656932ef12357cf3c7fdccn);
  if (absTick & 0x8) ratio = mulShift(ratio, 0xffe5caca7e10e4e61c3624eaa0941cd0n);
  if (absTick & 0x10) ratio = mulShift(ratio, 0xffcb9843d60f6159c9db58835c926644n);
  if (absTick & 0x20) ratio = mulShift(ratio, 0xff973b41fa98c081472e6896dfb254c0n);
  if (absTick & 0x40) ratio = mulShift(ratio, 0xff2ea16466c96a3843ec78b326b52861n);
  if (absTick & 0x80) ratio = mulShift(ratio, 0xfe5dee046a99a2a811c461f1969c3053n);
  if (absTick & 0x100) ratio = mulShift(ratio, 0xfcbe86c7900a88aedcffc83b479aa3a4n);
  if (absTick & 0x200) ratio = mulShift(ratio, 0xf987a7253ac413176f2b074cf7815e54n);
  if (absTick & 0x400) ratio = mulShift(ratio, 0xf3392b0822b70005940c7a398e4b70f3n);
  if (absTick & 0x800) ratio = mulShift(ratio, 0xe7159475a2c29b7443b29c7fa6e889d9n);
  if (absTick & 0x1000) ratio = mulShift(ratio, 0xd097f3bdfd2022b8845ad8f792aa5825n);
  if (absTick & 0x2000) ratio = mulShift(ratio, 0xa9f746462d870fdf8a65dc1f90e061e5n);
  if (absTick & 0x4000) ratio = mulShift(ratio, 0x70d869a156d2a1b890bb3df62baf32f7n);
  if (absTick & 0x8000) ratio = mulShift(ratio, 0x31be135f97d08fd981231505542fcfa6n);
  if (absTick & 0x10000) ratio = mulShift(ratio, 0x9aa508b5b7a84e1c677de54f3e99bc9n);
  if (absTick & 0x20000) ratio = mulShift(ratio, 0x5d6af8dedb81196699c329225ee604n);
  if (absTick & 0x40000) ratio = mulShift(ratio, 0x2216e584f5fa1ea926041bedfe98n);
  if (absTick & 0x80000) ratio = mulShift(ratio, 0x48a170391f7dc42444e8fa2n);

  if (tick > 0) ratio = (2n ** 256n - 1n) / ratio;

  // round up when bits below Q32 are set
  const sqrtPriceX96 = ratio % (1n << 32n) === 0n ? ratio >> 32n : (ratio >> 32n) + 1n;
  return sqrtPriceX96;
}

/** Tick at sqrtPriceX96 (floor). Binary search — no float precision loss. */
export function getTickAtSqrtRatio(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 < MIN_SQRT || sqrtPriceX96 > MAX_SQRT) throw new Error("sqrt price out of range");
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  while (lo < hi) {
    // ceil mid so we converge on the greatest tick with sqrt(tick) <= price
    const mid = Math.floor((lo + hi + 1) / 2);
    if (getSqrtRatioAtTick(mid) <= sqrtPriceX96) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Liquidity from amount1 alone for a range entirely below current price. */
export function getLiquidityForAmount1(sqrtA: bigint, sqrtB: bigint, amount1: bigint): bigint {
  let a = sqrtA;
  let b = sqrtB;
  if (a > b) [a, b] = [b, a];
  if (b === a) return 0n;
  // liquidity = amount1 * Q96 / (sqrtB - sqrtA)
  return (amount1 * Q96) / (b - a);
}

export function floorToSpacing(tick: number, spacing: number): number {
  let c = Math.trunc(tick / spacing);
  if (tick < 0 && tick % spacing !== 0) c -= 1;
  return c * spacing;
}

/**
 * Single-sided token1 band just below the init price (~100x downside by default).
 * Current price sits above the range ⇒ position is 100% token1 (buy inventory).
 */
export function singleSidedToken1Range(
  sqrtPriceX96: bigint,
  spacing = 60,
  rangeTicks = 46_080,
): { tickLower: number; tickUpper: number; liquidity: (amount1: bigint) => bigint } {
  const initTick = getTickAtSqrtRatio(sqrtPriceX96);
  const tickUpper = floorToSpacing(initTick, spacing) - spacing;
  let tickLower = tickUpper - rangeTicks;
  const minUsable = floorToSpacing(MIN_TICK, spacing) + spacing;
  if (tickLower < minUsable) tickLower = minUsable;
  const sqrtL = getSqrtRatioAtTick(tickLower);
  const sqrtU = getSqrtRatioAtTick(tickUpper);
  return {
    tickLower,
    tickUpper,
    liquidity: (amount1: bigint) => getLiquidityForAmount1(sqrtL, sqrtU, amount1),
  };
}
