// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JackpotHook} from "../src/JackpotHook.sol";
import {PoolCreatorFactory} from "../src/PoolCreatorFactory.sol";
import {V4SingleHopBurnRouter} from "../src/V4SingleHopBurnRouter.sol";
import {IBurnableERC20} from "../src/interfaces/IBurnableERC20.sol";

/// @notice Read-only post-deployment assertions. This script never broadcasts a transaction.
contract VerifyJackpotDeployment is Script {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    function run() external view {
        uint256 expectedChainId = vm.envOr("EXPECTED_CHAIN_ID", uint256(4663));
        address expectedManager = vm.envAddress("POOL_MANAGER");
        address expectedBurnToken = vm.envAddress("BURN_TOKEN");
        address expectedBurnOperator = vm.envAddress("BURN_OPERATOR");
        uint24 expectedFee = uint24(vm.envOr("HOOK_FEE", uint256(10_000)));
        uint64 expectedDuration = uint64(vm.envOr("ROUND_DURATION", uint256(1 hours)));

        JackpotHook hook = JackpotHook(payable(vm.envAddress("HOOK")));
        V4SingleHopBurnRouter router = V4SingleHopBurnRouter(payable(vm.envAddress("BURN_ROUTER")));
        PoolCreatorFactory factory = PoolCreatorFactory(vm.envAddress("POOL_CREATOR_FACTORY"));

        require(block.chainid == expectedChainId, "unexpected chain id");
        require(expectedManager.code.length != 0, "PoolManager has no code");
        require(CREATE2_DEPLOYER.code.length != 0, "CREATE2 deployer has no code");
        require(address(hook).code.length != 0, "hook has no code");
        require(address(router).code.length != 0, "router has no code");
        require(address(factory).code.length != 0, "factory has no code");
        require(expectedBurnToken.code.length != 0, "burn token has no code");

        require(address(hook.poolManager()) == expectedManager, "hook manager mismatch");
        require(hook.hookFee() == expectedFee, "hook fee mismatch");
        require(hook.roundDuration() == expectedDuration, "round duration mismatch");
        require(hook.burnToken() == expectedBurnToken, "hook burn token mismatch");
        require(address(hook.burnRouter()) == address(router), "hook router mismatch");
        require(hook.burnOperator() == expectedBurnOperator, "hook operator mismatch");
        require(address(hook.poolCreatorFactory()) == address(factory), "hook factory mismatch");
        require(uint160(address(hook)) & ((1 << 14) - 1) == hook.HOOK_FLAGS(), "hook flags mismatch");

        require(address(router.poolManager()) == expectedManager, "router manager mismatch");
        require(router.projectToken() == expectedBurnToken, "router token mismatch");
        require(router.jackpotHook() == address(hook), "router hook mismatch");
        require(router.owner() == expectedBurnOperator, "router owner mismatch");

        require(address(factory.poolManager()) == expectedManager, "factory manager mismatch");
        require(address(factory.jackpotHook()) == address(hook), "factory hook mismatch");

        uint256 supply = IBurnableERC20(expectedBurnToken).totalSupply();
        console2.log("JACKPOT deployment checks passed");
        console2.log("ChainId", block.chainid);
        console2.log("JackpotHook", address(hook));
        console2.log("PoolCreatorFactory", address(factory));
        console2.log("V4SingleHopBurnRouter", address(router));
        console2.log("ProjectTokenTotalSupply", supply);
    }
}
