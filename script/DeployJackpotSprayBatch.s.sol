// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JackpotSprayBatch} from "../src/JackpotSprayBatch.sol";

/// @notice Deploy multi-target spray batch (1 eth payment / 1 token approve for dump).
contract DeployJackpotSprayBatch is Script {
    address internal constant FLASH = 0x39718fe6340b8531b955847C4585a42ec8545B1D;
    address internal constant SWAP = 0x1EeFD34222db4d85b660c6C876526337BE293160;
    address internal constant DONATE = 0x3658f352D2822c11EAb921A62DFdf4EFf0D94478;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        vm.startBroadcast(deployer);
        JackpotSprayBatch batch = new JackpotSprayBatch(FLASH, SWAP, DONATE);
        vm.stopBroadcast();
        console2.log("JackpotSprayBatch", address(batch));
        console2.log("flash", FLASH);
        console2.log("swap", SWAP);
        console2.log("donate", DONATE);
    }
}
