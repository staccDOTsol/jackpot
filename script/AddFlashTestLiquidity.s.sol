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
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice Adds a TIGHT two-sided position centered on the live tick so the
///         flash-play round-trip fills. Range is narrow (~±12%) to maximize
///         local depth per unit of capital. Uses all operator JACKPOT plus the
///         ETH the range requires (sent as msg.value).
contract AddFlashTestLiquidity is Script {
    using StateLibrary for IPoolManager;

    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    PoolModifyLiquidityTest internal constant ROUTER =
        PoolModifyLiquidityTest(0xeb0C3C403A64069659D3Ee39a6fC538351a8c456);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    address internal constant JACKPOT = 0x7211e60E1496B6b35df0C1F00327cB153862Cafe;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        uint256 ethBudget = vm.envOr("ETH_BUDGET", uint256(0.012 ether));
        uint256 jackpotBudget = vm.envOr("JACKPOT_BUDGET", IERC20Minimal(JACKPOT).balanceOf(deployer));

        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(JACKPOT),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(HOOK)
        });
        PoolId poolId = key.toId();
        (uint160 sqrtPriceX96, int24 tick,,) = MANAGER.getSlot0(poolId);

        // tight band centered on the current tick, snapped to spacing 60
        int24 spacing = 60;
        int24 center = (tick / spacing) * spacing;
        int24 tickLower = center - 1200;
        int24 tickUpper = center + 1200;

        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96,
            TickMath.getSqrtPriceAtTick(tickLower),
            TickMath.getSqrtPriceAtTick(tickUpper),
            ethBudget,
            jackpotBudget
        );
        require(liquidity > 0, "zero liquidity");

        vm.startBroadcast(deployer);
        IERC20Minimal(JACKPOT).approve(address(ROUTER), jackpotBudget);
        ROUTER.modifyLiquidity{value: ethBudget}(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: int256(uint256(liquidity)),
                salt: bytes32(uint256(1)) // distinct from the wide seed position
            }),
            bytes("")
        );
        vm.stopBroadcast();

        console2.log("current tick", tick);
        console2.log("range lower", tickLower);
        console2.log("range upper", tickUpper);
        console2.log("liquidity added", liquidity);
        console2.log("eth budget", ethBudget);
        console2.log("jackpot budget", jackpotBudget);
    }
}
