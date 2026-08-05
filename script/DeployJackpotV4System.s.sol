// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JackpotHook} from "../src/JackpotHook.sol";
import {V4SingleHopBurnRouter} from "../src/V4SingleHopBurnRouter.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IBurnableERC20} from "../src/interfaces/IBurnableERC20.sol";

/// @notice Deploys the constrained v4 burn adapter, JACKPOT hook, and immutable creator factory.
contract DeployJackpotV4System is Script {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    function run() external returns (JackpotHook hook, V4SingleHopBurnRouter burnRouter) {
        IPoolManager manager = IPoolManager(vm.envAddress("POOL_MANAGER"));
        uint24 fee = uint24(vm.envOr("HOOK_FEE", uint256(10_000)));
        uint64 duration = uint64(vm.envOr("ROUND_DURATION", uint256(1 hours)));
        address burnToken = vm.envAddress("BURN_TOKEN");
        address burnOperator = vm.envAddress("BURN_OPERATOR");
        // RH LBPStrategy v3.1 — required for pools.trade / CCA MigratorParameters.hook
        address authorizedInitializer = vm.envOr("AUTHORIZED_INITIALIZER", address(0x05d552391067389EE44fec3924157ed33F976000));
        address deployer = vm.envAddress("DEPLOYER");
        uint256 expectedChainId = vm.envOr("EXPECTED_CHAIN_ID", uint256(4663));

        require(block.chainid == expectedChainId, "unexpected chain id");
        require(address(manager).code.length != 0, "PoolManager has no code");
        require(CREATE2_DEPLOYER.code.length != 0, "CREATE2 deployer has no code");
        require(burnToken.code.length != 0, "burn token has no code");
        IBurnableERC20(burnToken).totalSupply();

        vm.startBroadcast(deployer);
        burnRouter = new V4SingleHopBurnRouter(manager, burnToken, deployer);
        bytes memory args = abi.encode(manager, fee, duration, burnToken, burnRouter, burnOperator, authorizedInitializer);
        (address expected, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, FLAGS, type(JackpotHook).creationCode, args);
        hook = new JackpotHook{salt: salt}(manager, fee, duration, burnToken, burnRouter, burnOperator, authorizedInitializer);
        burnRouter.bindHook(address(hook));
        burnRouter.transferOwnership(burnOperator);
        vm.stopBroadcast();

        require(address(hook) == expected, "unexpected hook address");
        console2.log("JackpotHook", address(hook));
        console2.log("PoolCreatorFactory", address(hook.poolCreatorFactory()));
        console2.log("V4SingleHopBurnRouter", address(burnRouter));
        console2.log("BurnRouterOwner", burnRouter.owner());
        console2.log("ChainId", block.chainid);
        console2.logBytes32(salt);
    }
}
