// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JackpotHook} from "../src/JackpotHook.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";

/// @notice Deploy JackpotHook with prepareFromInitializer (CCA self-serve migrate).
/// @dev RH defaults match live 0x063b… constructor args. Override via env if needed.
///
///   export PRIVATE_KEY=0x…
///   forge script script/DeployJackpotHookSelfServe.s.sol:DeployJackpotHookSelfServe \
///     --rpc-url $ROBINHOOD_RPC_URL --broadcast -vvvv
///
/// Then set site JACKPOT_HOOK to the printed address.
contract DeployJackpotHookSelfServe is Script {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    // Live RH Jackpot system (same as 0x063b4b73… constructor)
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant BURN_TOKEN = 0xf391999FACbEE613D4024191Dd31060540BF0bEd; // IOU
    address internal constant BURN_ROUTER = 0x2ce9545e4D400300a8E1873572313E4de4957645;
    address internal constant BURN_OPERATOR = 0x2a8196A447D2066e26E96E0528F2458A83A681Ce;
    address internal constant LBP_STRATEGY = 0x05d552391067389EE44fec3924157ed33F976000;
    uint24 internal constant HOOK_FEE = 10_000; // 1%
    uint64 internal constant ROUND_DURATION = 3600;

    function run() external returns (JackpotHook hook) {
        IPoolManager manager = IPoolManager(vm.envOr("POOL_MANAGER", POOL_MANAGER));
        uint24 fee = uint24(vm.envOr("HOOK_FEE", uint256(HOOK_FEE)));
        uint64 duration = uint64(vm.envOr("ROUND_DURATION", uint256(ROUND_DURATION)));
        address burnToken = vm.envOr("BURN_TOKEN", BURN_TOKEN);
        IBurnRouter burnRouter = IBurnRouter(vm.envOr("BURN_ROUTER", BURN_ROUTER));
        address burnOperator = vm.envOr("BURN_OPERATOR", BURN_OPERATOR);
        address authorizedInitializer = vm.envOr("AUTHORIZED_INITIALIZER", LBP_STRATEGY);

        bytes memory args =
            abi.encode(manager, fee, duration, burnToken, burnRouter, burnOperator, authorizedInitializer);
        (address expected, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, FLAGS, type(JackpotHook).creationCode, args);

        console2.log("expected hook", expected);
        console2.logBytes32(salt);

        vm.startBroadcast();
        hook = new JackpotHook{salt: salt}(
            manager, fee, duration, burnToken, burnRouter, burnOperator, authorizedInitializer
        );
        vm.stopBroadcast();

        require(address(hook) == expected, "unexpected hook address");
        console2.log("JackpotHook SELF-SERVE", address(hook));
        console2.log("Update site JACKPOT_HOOK to this address for new launches.");
    }
}
