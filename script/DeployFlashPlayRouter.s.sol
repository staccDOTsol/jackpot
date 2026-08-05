// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {JackpotFlashPlayRouter} from "../src/JackpotFlashPlayRouter.sol";

/// @notice Redeploy flash router with quote/base multi-hop (ETH bridge) support.
/// @dev New bytecode → new CREATE2 address even with salt(0). Update site FLASH_ROUTER after.
contract DeployFlashPlayRouter is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        vm.startBroadcast(pk);
        // salt(1) avoids colliding with the legacy ETH-only router at salt(0)
        JackpotFlashPlayRouter flashRouter = new JackpotFlashPlayRouter{salt: bytes32(uint256(1))}(MANAGER);
        vm.stopBroadcast();
        console2.log("FlashPlayRouter", address(flashRouter));
    }
}
