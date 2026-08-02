// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {OneTxLauncher, IFactory} from "../src/OneTxLauncher.sol";

/// @notice Deploys the persistent OneTxLauncher the jackpot.army UI calls.
contract DeployOneTxLauncher is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    IFactory internal constant FACTORY = IFactory(0x78D9FC172b5937b5236519Fc08A544a0552Ed711);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;

    function run() external returns (OneTxLauncher launcher) {
        vm.startBroadcast(vm.envAddress("DEPLOYER"));
        launcher = new OneTxLauncher{salt: bytes32(0)}(MANAGER, FACTORY, HOOK);
        vm.stopBroadcast();
        console2.log("OneTxLauncher", address(launcher));
    }
}
