// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolDonateTest} from "@uniswap/v4-core/src/test/PoolDonateTest.sol";
import {JackpotFlashPlayRouter} from "../src/JackpotFlashPlayRouter.sol";

/// @notice Deploys the three permissionless play routers jackpot.army uses:
///         plain swap, native v4 donate, and the flash-boosted record router.
/// @dev CREATE2 salt(0) via the canonical deployer for deterministic addresses.
contract DeployPlayRouters is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);

    function run() external {
        vm.startBroadcast(vm.envAddress("DEPLOYER"));
        PoolSwapTest swapRouter = new PoolSwapTest{salt: bytes32(0)}(MANAGER);
        PoolDonateTest donateRouter = new PoolDonateTest{salt: bytes32(0)}(MANAGER);
        JackpotFlashPlayRouter flashRouter = new JackpotFlashPlayRouter{salt: bytes32(0)}(MANAGER);
        vm.stopBroadcast();

        console2.log("SwapRouter", address(swapRouter));
        console2.log("DonateRouter", address(donateRouter));
        console2.log("FlashPlayRouter", address(flashRouter));
    }
}
