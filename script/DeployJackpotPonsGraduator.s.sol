// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {JackpotPonsGraduator} from "../src/JackpotPonsGraduator.sol";
import {IJackpotFactory} from "../src/JackpotPonsGraduator.sol";

/// @notice Deploy JackpotPonsGraduator on RH mainnet (Jackpot addresses hardcoded).
/// @dev Env: DEPLOYER (or --private-key). Optional TICK_SPACING (default 60).
contract DeployJackpotPonsGraduator is Script {
    address constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant JACKPOT_FACTORY = 0x78D9FC172b5937b5236519Fc08A544a0552Ed711;
    address constant JACKPOT_HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        int24 spacing = int24(int256(vm.envOr("TICK_SPACING", uint256(60))));

        vm.startBroadcast(deployer);
        JackpotPonsGraduator g = new JackpotPonsGraduator(
            IPoolManager(POOL_MANAGER),
            IJackpotFactory(JACKPOT_FACTORY),
            JACKPOT_HOOK,
            spacing
        );
        vm.stopBroadcast();

        console2.log("JackpotPonsGraduator", address(g));
        console2.log("tickSpacing", uint256(int256(spacing)));
        console2.log("hook", JACKPOT_HOOK);
        console2.log("factory", JACKPOT_FACTORY);
    }
}
