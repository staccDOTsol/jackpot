// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JackpotSprayBatch} from "../src/JackpotSprayBatch.sol";

/// @notice Deploy multi-target spray batch wired to the live flash router.
contract DeployJackpotSprayBatch is Script {
    /// @dev Multi-hop flash router (quote→mint→quote + ETH native path)
    address internal constant FLASH = 0x3d140ac51367A1dd7fAa2b1c3b552ced2D9D3E58;
    address internal constant SWAP = 0x1EeFD34222db4d85b660c6C876526337BE293160;
    address internal constant DONATE = 0x3658f352D2822c11EAb921A62DFdf4EFf0D94478;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        vm.startBroadcast(pk);
        JackpotSprayBatch batch = new JackpotSprayBatch(FLASH, SWAP, DONATE);
        vm.stopBroadcast();
        console2.log("JackpotSprayBatch", address(batch));
        console2.log("flash", FLASH);
        console2.log("swap", SWAP);
        console2.log("donate", DONATE);
    }
}
