// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice Dump remaining bag into RH/IOU on IOU-hook (max-liq Uniswap form pool).
/// @dev Env: DEPLOYER. Optional LIQ_ROUTER.
contract DeepenRhIou is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address internal constant HOOK = 0x3745B34D2AAE36258758FA3A0021c7eC406E6054;
    address internal constant DEFAULT_LIQ = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;

    address internal constant IOU = 0xf391999FACbEE613D4024191Dd31060540BF0bEd;
    address internal constant RH = 0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286;

    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 46_080;
    // same mid as LaunchMissingJackpotPairs
    uint160 internal constant RH_IOU_SQRT = 149053882809810330044943962434;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        address routerAddr = vm.envOr("LIQ_ROUTER", DEFAULT_LIQ);

        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(RH),
            currency1: Currency.wrap(IOU),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(HOOK)
        });

        int24 initTick = TickMath.getTickAtSqrtPrice(RH_IOU_SQRT);

        // token1 (IOU) band below price
        int24 t1Upper = _floorToSpacing(initTick) - SPACING;
        int24 t1Lower = t1Upper - RANGE;
        int24 minUsable = _ceilToSpacing(TickMath.MIN_TICK);
        if (t1Lower < minUsable) t1Lower = minUsable;

        // token0 (RH) band above price
        int24 t0Lower = _ceilToSpacing(initTick) + SPACING;
        int24 t0Upper = t0Lower + RANGE;
        int24 maxUsable = _floorToSpacing(TickMath.MAX_TICK);
        if (t0Upper > maxUsable) t0Upper = maxUsable;

        vm.startBroadcast(deployer);

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(routerAddr));
        uint256 iouBal = IERC20Minimal(IOU).balanceOf(deployer);
        uint256 rhBal = IERC20Minimal(RH).balanceOf(deployer);

        // leave dust for gas ops / other scripts
        uint256 iouSeed = iouBal > 1e15 ? iouBal - 1e15 : 0;
        uint256 rhSeed = rhBal > 1e18 ? rhBal - 1e18 : 0;

        if (iouSeed > 0) IERC20Minimal(IOU).approve(address(router), iouSeed);
        if (rhSeed > 0) IERC20Minimal(RH).approve(address(router), rhSeed);

        if (iouSeed > 0) {
            uint128 liq1 = LiquidityAmounts.getLiquidityForAmount1(
                TickMath.getSqrtPriceAtTick(t1Lower), TickMath.getSqrtPriceAtTick(t1Upper), iouSeed
            );
            require(liq1 > 0, "liq1=0");
            router.modifyLiquidity(
                key,
                IPoolManager.ModifyLiquidityParams({
                    tickLower: t1Lower,
                    tickUpper: t1Upper,
                    liquidityDelta: int256(uint256(liq1)),
                    salt: bytes32(uint256(1)) // new position vs prior salt=0
                }),
                bytes("")
            );
            console2.log("IOU seeded", iouSeed);
            console2.log("liq1", uint256(liq1));
            console2.log("t1Lower", uint256(int256(t1Lower)));
            console2.log("t1Upper", uint256(int256(t1Upper)));
        }

        if (rhSeed > 0) {
            uint128 liq0 = LiquidityAmounts.getLiquidityForAmount0(
                TickMath.getSqrtPriceAtTick(t0Lower), TickMath.getSqrtPriceAtTick(t0Upper), rhSeed
            );
            require(liq0 > 0, "liq0=0");
            router.modifyLiquidity(
                key,
                IPoolManager.ModifyLiquidityParams({
                    tickLower: t0Lower,
                    tickUpper: t0Upper,
                    liquidityDelta: int256(uint256(liq0)),
                    salt: bytes32(uint256(2))
                }),
                bytes("")
            );
            console2.log("RH seeded", rhSeed);
            console2.log("liq0", uint256(liq0));
            console2.log("t0Lower", uint256(int256(t0Lower)));
            console2.log("t0Upper", uint256(int256(t0Upper)));
        }

        vm.stopBroadcast();

        console2.log("IOU left", IERC20Minimal(IOU).balanceOf(deployer));
        console2.log("RH left", IERC20Minimal(RH).balanceOf(deployer));
        console2.log("poolId RH/IOU 0x84e49ed71d4b04ee404a78369e7d573117a9ee68cf008ea6042e5ee17da66eca");
    }

    function _floorToSpacing(int24 tick) internal pure returns (int24) {
        int24 compressed = tick / SPACING;
        if (tick < 0 && tick % SPACING != 0) compressed--;
        return compressed * SPACING;
    }

    function _ceilToSpacing(int24 tick) internal pure returns (int24) {
        int24 floored = _floorToSpacing(tick);
        return floored == tick ? tick : floored + SPACING;
    }
}
