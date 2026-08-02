// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {Position} from "@uniswap/v4-core/src/libraries/Position.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice One broadcast: withdraws the wide seed position (recovering all its
///         ETH + unsold JACKPOT to the caller) and redeposits EVERYTHING into a
///         tight band around the live tick for maximum flash depth.
contract ConsolidateAndDeepen is Script {
    using StateLibrary for IPoolManager;

    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    PoolModifyLiquidityTest internal constant ROUTER =
        PoolModifyLiquidityTest(0xeb0C3C403A64069659D3Ee39a6fC538351a8c456);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    address internal constant JACKPOT = 0x7211e60E1496B6b35df0C1F00327cB153862Cafe;

    // wide seed position
    int24 internal constant SEED_LOWER = 202_800;
    int24 internal constant SEED_UPPER = 248_820;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        uint256 ethBudget = vm.envOr("ETH_BUDGET", uint256(0.03 ether));

        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(JACKPOT),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(HOOK)
        });
        PoolId poolId = key.toId();

        bytes32 seedKey = Position.calculatePositionKey(address(ROUTER), SEED_LOWER, SEED_UPPER, bytes32(0));
        uint128 seedLiquidity = MANAGER.getPositionLiquidity(poolId, seedKey);

        vm.startBroadcast(deployer);

        // 1. pull the wide seed back to the caller
        if (seedLiquidity > 0) {
            ROUTER.modifyLiquidity(
                key,
                IPoolManager.ModifyLiquidityParams(SEED_LOWER, SEED_UPPER, -int256(uint256(seedLiquidity)), bytes32(0)),
                bytes("")
            );
        }

        // 2. redeposit everything tight around the live tick
        (uint160 sqrtPriceX96, int24 tick,,) = MANAGER.getSlot0(poolId);
        int24 center = (tick / 60) * 60;
        int24 lower = center - 1200;
        int24 upper = center + 1200;
        uint256 jackpotBudget = IERC20Minimal(JACKPOT).balanceOf(deployer);

        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96,
            TickMath.getSqrtPriceAtTick(lower),
            TickMath.getSqrtPriceAtTick(upper),
            ethBudget,
            jackpotBudget
        );
        require(liquidity > 0, "zero liquidity");

        IERC20Minimal(JACKPOT).approve(address(ROUTER), jackpotBudget);
        ROUTER.modifyLiquidity{value: ethBudget}(
            key,
            IPoolManager.ModifyLiquidityParams(lower, upper, int256(uint256(liquidity)), bytes32(uint256(2))),
            bytes("")
        );
        vm.stopBroadcast();

        console2.log("recovered seed liquidity", seedLiquidity);
        console2.log("tight lower", int256(lower));
        console2.log("tight upper", int256(upper));
        console2.log("jackpot redeposited", jackpotBudget);
        console2.log("eth budget", ethBudget);
        console2.log("new tight liquidity", liquidity);
    }
}
