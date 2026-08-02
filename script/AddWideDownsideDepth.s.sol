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

interface IFlashPlay {
    function flashPlay(PoolKey calldata key, uint256 boostedSize, bytes calldata hookData)
        external
        payable
        returns (uint256 cost);
}

/// @notice Adds all wallet JACKPOT as a WIDE band spanning from far below the
///         current price up to just above it. Wide downside range = the flash
///         buy-leg can travel far, consuming JACKPOT the whole way, so a large
///         boosted size fills instead of hitting a tight-range floor.
contract AddWideDownsideDepth is Script {
    using StateLibrary for IPoolManager;

    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    PoolModifyLiquidityTest internal constant ROUTER =
        PoolModifyLiquidityTest(0xeb0C3C403A64069659D3Ee39a6fC538351a8c456);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    address internal constant JACKPOT = 0x7211e60E1496B6b35df0C1F00327cB153862Cafe;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        uint256 ethBudget = vm.envOr("ETH_BUDGET", uint256(0.008 ether));
        // how far below the current tick to spread liquidity (default ~ -46% price)
        int24 downTicks = int24(int256(vm.envOr("DOWN_TICKS", uint256(42000))));

        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(JACKPOT),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(HOOK)
        });
        PoolId poolId = key.toId();
        (uint160 sqrtPriceX96, int24 tick,,) = MANAGER.getSlot0(poolId);

        int24 center = (tick / 60) * 60;
        int24 lower = center - downTicks;
        int24 upper = center + 1200; // small ETH side so there's depth right at current price
        uint256 jackpotBudget = IERC20Minimal(JACKPOT).balanceOf(deployer);

        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96,
            TickMath.getSqrtPriceAtTick(lower),
            TickMath.getSqrtPriceAtTick(upper),
            ethBudget,
            jackpotBudget
        );
        require(liquidity > 0, "zero liquidity");

        vm.startBroadcast(deployer);
        IERC20Minimal(JACKPOT).approve(address(ROUTER), jackpotBudget);
        ROUTER.modifyLiquidity{value: ethBudget}(
            key,
            IPoolManager.ModifyLiquidityParams(lower, upper, int256(uint256(liquidity)), bytes32(uint256(3))),
            bytes("")
        );
        vm.stopBroadcast();

        console2.log("wide lower", int256(lower));
        console2.log("wide upper", int256(upper));
        console2.log("jackpot deposited", jackpotBudget);
        console2.log("liquidity", liquidity);

        _verifyFlash(key, deployer);
    }

    /// @dev Not broadcast: proves a crown-taking (>0.0265 ETH) flash now fills.
    function _verifyFlash(PoolKey memory key, address player) internal {
        IFlashPlay flash = IFlashPlay(0x39718fe6340b8531b955847C4585a42ec8545B1D);
        vm.deal(player, 1 ether);
        for (uint256 i = 0; i < 3; i++) {
            uint256 boosted = i == 0 ? 0.028 ether : i == 1 ? 0.032 ether : 0.05 ether;
            vm.prank(player);
            try flash.flashPlay{value: 0.2 ether}(key, boosted, abi.encodePacked(player)) returns (uint256 cost) {
                console2.log("FLASH FILLS boosted / cost", boosted, cost);
            } catch {
                console2.log("FLASH REVERTS at boosted", boosted);
            }
        }
    }
}
