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

/// @notice Seeds the ETH/JACKPOT pool with single-sided JACKPOT liquidity.
/// @dev Position sits entirely below the initialized tick (248846), so it is
///      100% token1 (JACKPOT): buyers pay ETH, walk the price down through the
///      range, and consume the supply. Range spans ~100x price appreciation.
contract SeedJackpotLiquidity is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    address internal constant JACKPOT = 0x7211e60E1496B6b35df0C1F00327cB153862Cafe;

    int24 internal constant TICK_LOWER = 202_800; // ~100x more expensive than start
    int24 internal constant TICK_UPPER = 248_820; // just below the initialized tick 248846

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        uint256 amount = vm.envOr("SEED_AMOUNT", IERC20Minimal(JACKPOT).balanceOf(deployer));

        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(JACKPOT),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(HOOK)
        });

        uint128 liquidity = LiquidityAmounts.getLiquidityForAmount1(
            TickMath.getSqrtPriceAtTick(TICK_LOWER), TickMath.getSqrtPriceAtTick(TICK_UPPER), amount
        );
        require(liquidity > 0, "zero liquidity");

        vm.startBroadcast(deployer);
        PoolModifyLiquidityTest router = new PoolModifyLiquidityTest(MANAGER);
        IERC20Minimal(JACKPOT).approve(address(router), amount);
        router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: TICK_LOWER,
                tickUpper: TICK_UPPER,
                liquidityDelta: int256(uint256(liquidity)),
                salt: bytes32(0)
            }),
            bytes("")
        );
        vm.stopBroadcast();

        console2.log("LiquidityRouter", address(router));
        console2.log("JACKPOT seeded", amount);
        console2.log("liquidity", liquidity);
        console2.log("range 202800 -> 248820 (init tick 248846)");
    }
}
