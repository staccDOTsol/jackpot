// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JackpotHook} from "../src/JackpotHook.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";

contract DeployJackpotHook is Script {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    function run() external returns (JackpotHook hook) {
        IPoolManager manager = IPoolManager(vm.envAddress("POOL_MANAGER"));
        uint24 fee = uint24(vm.envOr("HOOK_FEE", uint256(10_000)));
        uint64 duration = uint64(vm.envOr("ROUND_DURATION", uint256(1 hours)));
        address burnToken = vm.envAddress("BURN_TOKEN");
        IBurnRouter burnRouter = IBurnRouter(vm.envAddress("BURN_ROUTER"));
        address burnOperator = vm.envAddress("BURN_OPERATOR");
        // RH LBPStrategy v3.1 — required for pools.trade / CCA MigratorParameters.hook
        address authorizedInitializer = vm.envOr("AUTHORIZED_INITIALIZER", address(0x05d552391067389EE44fec3924157ed33F976000));
        bytes memory args = abi.encode(manager, fee, duration, burnToken, burnRouter, burnOperator, authorizedInitializer);
        (address expected, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, FLAGS, type(JackpotHook).creationCode, args);

        vm.startBroadcast();
        hook = new JackpotHook{salt: salt}(manager, fee, duration, burnToken, burnRouter, burnOperator, authorizedInitializer);
        vm.stopBroadcast();

        require(address(hook) == expected, "unexpected hook address");
        console2.log("JackpotHook", address(hook));
        console2.logBytes32(salt);
    }
}
