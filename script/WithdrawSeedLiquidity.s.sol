// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {Position} from "@uniswap/v4-core/src/libraries/Position.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";

/// @notice Pulls the full remaining seed position out of the unprotected test
///         router before someone else does (it has no access control).
contract WithdrawSeedLiquidity is Script {
    using StateLibrary for IPoolManager;

    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    PoolModifyLiquidityTest internal constant ROUTER =
        PoolModifyLiquidityTest(0xeb0C3C403A64069659D3Ee39a6fC538351a8c456);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    address internal constant JACKPOT = 0x7211e60E1496B6b35df0C1F00327cB153862Cafe;
    int24 internal constant TICK_LOWER = 202_800;
    int24 internal constant TICK_UPPER = 248_820;

    function run() external {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(JACKPOT),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(HOOK)
        });
        PoolId poolId = key.toId();
        bytes32 positionKey = Position.calculatePositionKey(address(ROUTER), TICK_LOWER, TICK_UPPER, bytes32(0));
        uint128 liquidity = MANAGER.getPositionLiquidity(poolId, positionKey);
        console2.log("position liquidity", liquidity);
        require(liquidity > 0, "nothing left to withdraw");

        vm.startBroadcast(vm.envAddress("DEPLOYER"));
        ROUTER.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: TICK_LOWER,
                tickUpper: TICK_UPPER,
                liquidityDelta: -int256(uint256(liquidity)),
                salt: bytes32(0)
            }),
            bytes("")
        );
        vm.stopBroadcast();
        console2.log("withdrawn to caller");
    }
}
