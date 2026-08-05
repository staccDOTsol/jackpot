// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function symbol() external view returns (string memory);
}

/// @notice Fix dead mint/TORNADOES (or mint/quote) books so multi-hop flashPlayQuoted fills.
/// @dev Root cause: LP is quote-side / wrong side of price. Flash sells quote→mint first, so
///      either (1) seed mint on the correct side of current tick, or (2) kickstart by selling
///      a dust of mint into the existing quote LP to move price into range.
///
///      Env: PRIVATE_KEY (or DEPLOYER + --sender). Optional:
///        TORNADOES (default holdsum hub), MAX_POOLS, KICK_BPS (of bag, default 50 = 0.5%),
///        SEED_BPS (of bag after kick, default 2000 = 20%), SKIP_SEED=1 to only kickstart.
contract KickstartOrSeedMintFlash is Script {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    IPoolManager internal constant PM = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address internal constant HOOK = 0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054;
    address internal constant LIQ = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;
    address internal constant SWAP = 0x1EeFD34222db4d85b660c6C876526337BE293160;
    address internal constant DEFAULT_TORN = 0x807533834164B770Fc5150DFF67a7392c717cd1E;

    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 46_080;

    address internal quote;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        require(block.chainid == 4663, "not RH");

        quote = vm.envOr("TORNADOES", DEFAULT_TORN);
        uint256 maxPools = vm.envOr("MAX_POOLS", uint256(80));
        uint256 kickBps = vm.envOr("KICK_BPS", uint256(50)); // 0.5% of bag
        uint256 seedBps = vm.envOr("SEED_BPS", uint256(2000)); // 20% of bag
        bool skipSeed = vm.envOr("SKIP_SEED", false);

        console2.log("deployer", deployer);
        console2.log("quote", quote);
        console2.log("ETH", deployer.balance);

        // MINTS=0x..,0x..  (mint token addresses that pair with quote on the jackpot hook)
        address[] memory mints = _loadMints();
        require(mints.length > 0, "set MINTS=0x..,0x..");
        if (mints.length > maxPools) {
            address[] memory trimmed = new address[](maxPools);
            for (uint256 i; i < maxPools; i++) {
                trimmed[i] = mints[i];
            }
            mints = trimmed;
        }

        // Pre-pass (no broadcast): count bags. Flash probe skipped off-broadcast on live RPC
        // without a fork — we always attempt kick→seed when bag > 0.
        uint256 withBag;
        for (uint256 i; i < mints.length; i++) {
            if (mints[i] == address(0) || mints[i] == quote) continue;
            if (IERC20(mints[i]).balanceOf(deployer) >= 1e12) withBag++;
        }
        console2.log("mints", mints.length, "with bag", withBag);

        vm.startBroadcast(pk);

        uint256 kicked;
        uint256 seeded;
        uint256 skippedNoBag;
        uint256 attempted;

        for (uint256 i; i < mints.length; i++) {
            address mint = mints[i];
            if (mint == address(0) || mint == quote) continue;

            PoolKey memory key = _key(mint, quote);
            string memory sym = _sym(mint);

            uint256 bag = IERC20(mint).balanceOf(deployer);
            if (bag < 1e12) {
                skippedNoBag++;
                console2.log(sym, "SKIP no mint bag");
                continue;
            }
            attempted++;

            // --- (2) kickstart: sell dust mint → quote (walks price into existing quote LP) ---
            uint256 kickAmt = bag * kickBps / 10_000;
            if (kickAmt < 1e12) kickAmt = bag < 1e15 ? bag / 10 : 1e15;
            if (kickAmt > bag / 2) kickAmt = bag / 2;

            // sell mint: zfo = mint is currency0
            bool zfoKick = Currency.unwrap(key.currency0) == mint;
            console2.log(sym, "kickstart mint->quote", kickAmt);
            if (_swapExactIn(key, zfoKick, kickAmt)) {
                kicked++;
            } else {
                console2.log(sym, "kick swap failed (may still seed)");
            }

            if (skipSeed) continue;

            // --- (1) seed mint on the side flash sells-quote into from current tick ---
            bag = IERC20(mint).balanceOf(deployer);
            uint256 seedAmt = bag * seedBps / 10_000;
            if (seedAmt < 1e15) seedAmt = bag > 1e15 ? 1e15 : bag / 2;
            if (seedAmt == 0) {
                console2.log(sym, "no seed bag left");
                continue;
            }

            (, int24 curTick,,) = PM.getSlot0(key.toId());
            console2.log(sym, "seed mint-side tick", _tickLog(curTick));
            if (_seedMintSide(key, mint, curTick, seedAmt)) {
                seeded++;
            } else {
                console2.log(sym, "seed fail");
            }
        }

        vm.stopBroadcast();

        console2.log("---");
        console2.log("attempted", attempted);
        console2.log("kicked", kicked);
        console2.log("seeded", seeded);
        console2.log("skipped no bag", skippedNoBag);
        console2.log("verify: cast / site MAX should show depth on fixed mints");
    }

    function _tickLog(int24 t) internal pure returns (uint256) {
        // console-friendly non-negative encoding: if neg, print abs with note in message
        if (t >= 0) return uint256(int256(t));
        return uint256(int256(-t));
    }

    /// @dev Mint single-sided so selling quote walks into mint inventory.
    ///      mint=c0: seed token0 above current tick (sell quote=c1 → price up).
    ///      mint=c1: seed token1 below current tick (sell quote=c0 → price down).
    function _seedMintSide(PoolKey memory key, address mint, int24 curTick, uint256 seedAmt)
        internal
        returns (bool)
    {
        bool mintIs0 = Currency.unwrap(key.currency0) == mint;
        int24 lower;
        int24 upper;
        if (mintIs0) {
            lower = _ceil(curTick) + SPACING;
            upper = lower + RANGE;
            int24 maxU = _floor(TickMath.MAX_TICK);
            if (upper > maxU) upper = maxU;
            if (lower >= upper) return false;
        } else {
            upper = _floor(curTick) - SPACING;
            lower = upper - RANGE;
            int24 minU = _ceil(TickMath.MIN_TICK);
            if (lower < minU) lower = minU;
            if (lower >= upper) return false;
        }

        IERC20(mint).approve(LIQ, seedAmt);
        uint128 liq = mintIs0
            ? LiquidityAmounts.getLiquidityForAmount0(
                TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), seedAmt
            )
            : LiquidityAmounts.getLiquidityForAmount1(
                TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), seedAmt
            );
        if (liq == 0) return false;

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(LIQ));
        try router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: lower,
                tickUpper: upper,
                liquidityDelta: int256(uint256(liq)),
                salt: bytes32(uint256(block.timestamp) + uint256(uint160(mint)))
            }),
            bytes("")
        ) {
            console2.log("  seeded", seedAmt, "L", uint256(liq));
            return true;
        } catch {
            return false;
        }
    }

    function _swapExactIn(PoolKey memory key, bool zeroForOne, uint256 amountIn) internal returns (bool) {
        if (amountIn == 0) return false;
        address tokenIn = zeroForOne ? Currency.unwrap(key.currency0) : Currency.unwrap(key.currency1);
        IERC20(tokenIn).approve(SWAP, amountIn);
        PoolSwapTest router = PoolSwapTest(payable(SWAP));
        try router.swap(
            key,
            IPoolManager.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            bytes("")
        ) {
            return true;
        } catch {
            return false;
        }
    }

    function _key(address a, address b) internal pure returns (PoolKey memory) {
        (address c0, address c1) = a < b ? (a, b) : (b, a);
        return PoolKey({
            currency0: Currency.wrap(c0),
            currency1: Currency.wrap(c1),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(HOOK)
        });
    }

    function _loadMints() internal view returns (address[] memory) {
        // comma-separated addresses in MINTS env
        try vm.envAddress("MINTS", ",") returns (address[] memory arr) {
            return arr;
        } catch {
            return new address[](0);
        }
    }

    function _sym(address t) internal view returns (string memory) {
        try IERC20(t).symbol() returns (string memory s) {
            return s;
        } catch {
            return "???";
        }
    }

    function _floor(int24 tick) internal pure returns (int24) {
        int24 c = tick / SPACING;
        if (tick < 0 && tick % SPACING != 0) c--;
        return c * SPACING;
    }

    function _ceil(int24 tick) internal pure returns (int24) {
        int24 f = _floor(tick);
        return f == tick ? f : f + SPACING;
    }

    receive() external payable {}
}
