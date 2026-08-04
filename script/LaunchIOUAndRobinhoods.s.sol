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

interface IFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24);
}

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice Initialize ETH/IOU + ETH/ROBINHOODS Jackpot pools at live V3-ish prices
///         and seed single-sided token1 liquidity below the init tick.
/// @dev Env: DEPLOYER. Optional LIQ_ROUTER (reuse), IOU_SEED, RH_SEED (amounts; default full balance).
contract LaunchIOUAndRobinhoods is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    // IOU-burnToken system (2026-08-03)
    IFactory internal constant FACTORY = IFactory(0xa23499C6e678956B222F032f99B88d80F1BA16F7);
    address internal constant HOOK = 0x3745B34D2AAE36258758FA3A0021c7eC406E6054;

    address internal constant IOU = 0xf391999FACbEE613D4024191Dd31060540BF0bEd;
    address internal constant ROBINHOODS = 0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286;

    // Previously deployed on RH mainnet (SeedJackpotLiquidity)
    address internal constant DEFAULT_LIQ_ROUTER = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;

    int24 internal constant SPACING = 60;
    // ~100x downside band in ticks (ln(100)/ln(1.0001) ~ 46054)
    int24 internal constant RANGE = 46_080; // multiple of 60

    // tokensPerEth from Dexscreener V3 mid (2026-08-03):
    // IOU  ~ 115_968_920 / ETH
    // RH   ~  31_857_279 / ETH
    // sqrtPriceX96 = isqrt(tokensPerEth * 2^192 / 1e18) with 18-dec tokens
    uint160 internal constant IOU_SQRT_PRICE = 853199102779016749018269972601239;
    uint160 internal constant RH_SQRT_PRICE = 447181597671010671306097231535145;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        address routerAddr = vm.envOr("LIQ_ROUTER", DEFAULT_LIQ_ROUTER);

        uint256 iouSeed = vm.envOr("IOU_SEED", IERC20Minimal(IOU).balanceOf(deployer));
        uint256 rhSeed = vm.envOr("RH_SEED", IERC20Minimal(ROBINHOODS).balanceOf(deployer));

        vm.startBroadcast(deployer);

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(routerAddr));
        if (address(router).code.length == 0) {
            router = new PoolModifyLiquidityTest(MANAGER);
            console2.log("deployed new liq router", address(router));
        }

        _launchAndSeed(deployer, router, IOU, IOU_SQRT_PRICE, iouSeed, "IOU");
        _launchAndSeed(deployer, router, ROBINHOODS, RH_SQRT_PRICE, rhSeed, "ROBINHOODS");

        vm.stopBroadcast();
    }

    function _launchAndSeed(
        address deployer,
        PoolModifyLiquidityTest router,
        address token,
        uint160 sqrtPriceX96,
        uint256 amount,
        string memory label
    ) internal {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(token),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(HOOK)
        });

        int24 initTick = TickMath.getTickAtSqrtPrice(sqrtPriceX96);
        // align upper just below init tick on spacing; full band of RANGE below
        int24 tickUpper = _floorToSpacing(initTick) - SPACING;
        int24 tickLower = tickUpper - RANGE;
        if (tickLower < TickMath.MIN_TICK) tickLower = _ceilToSpacing(TickMath.MIN_TICK);

        try FACTORY.initializePool(key, sqrtPriceX96) returns (int24 t) {
            console2.log(label, "initialized at tick", uint256(int256(t)));
        } catch {
            console2.log(label, "already initialized (or init failed) - continuing to seed");
        }

        if (amount == 0) {
            console2.log(label, "seed amount 0 - skip liquidity");
            return;
        }

        uint128 liquidity = LiquidityAmounts.getLiquidityForAmount1(
            TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), amount
        );
        require(liquidity > 0, "zero liquidity");

        IERC20Minimal(token).approve(address(router), amount);
        router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: int256(uint256(liquidity)),
                salt: bytes32(0)
            }),
            bytes("")
        );

        console2.log(label, "seeded amount", amount);
        console2.log(label, "liquidity", uint256(liquidity));
        console2.log(label, "tickLower", uint256(int256(tickLower)));
        console2.log(label, "tickUpper", uint256(int256(tickUpper)));
        console2.log(label, "remaining bal", IERC20Minimal(token).balanceOf(deployer));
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
