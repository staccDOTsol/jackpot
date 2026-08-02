// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {OneTxLauncher, IFactory} from "../src/OneTxLauncher.sol";

/// @notice Deploys the OneTxLauncher (if not provided) and launches `monye`
///         single-sided across the supplied pair tokens in one launch() call.
/// @dev Env: DEPLOYER, PAIRS (comma addresses), optional LAUNCHER, TOKEN_NAME,
///      TOKEN_SYMBOL, PER_POOL (default 1000e18).
contract DeployAndLaunchMonye is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    IFactory internal constant FACTORY = IFactory(0x78D9FC172b5937b5236519Fc08A544a0552Ed711);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        string memory name = vm.envOr("TOKEN_NAME", string("monye"));
        string memory symbol = vm.envOr("TOKEN_SYMBOL", string("monye"));
        uint256 perPool = vm.envOr("PER_POOL", uint256(1000 ether));
        address[] memory pairs = vm.envAddress("PAIRS", ",");

        vm.startBroadcast(deployer);
        OneTxLauncher launcher = OneTxLauncher(vm.envOr("LAUNCHER", address(0)));
        if (address(launcher) == address(0)) {
            launcher = new OneTxLauncher(MANAGER, FACTORY, HOOK);
        }
        (address token, uint256 created) = launcher.launch(name, symbol, pairs, perPool, 60);
        vm.stopBroadcast();

        console2.log("launcher", address(launcher));
        console2.log("token", token);
        console2.log("pools created", created);
        console2.log("liquidity deployed", created * perPool);
    }
}
