// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {PeerFillBridge} from "../src/bridge/PeerFillBridge.sol";

/// @notice Deploy PeerFillBridge on any EVM.
/// @dev env: TREASURY, RELAYER (optional — defaults to msg.sender),
///      PROTOCOL_FEE_BPS (default 2000), BRIDGE_FEE_BPS (default 200)
contract DeployPeerFillBridge is Script {
    function run() external {
        address treasury = vm.envOr("TREASURY", msg.sender);
        address relayer = vm.envOr("RELAYER", msg.sender);
        uint16 protocolFeeBps = uint16(vm.envOr("PROTOCOL_FEE_BPS", uint256(2000)));
        uint16 bridgeFeeBps = uint16(vm.envOr("BRIDGE_FEE_BPS", uint256(200)));

        vm.startBroadcast();
        PeerFillBridge b = new PeerFillBridge(treasury, relayer, protocolFeeBps, bridgeFeeBps);
        vm.stopBroadcast();

        console2.log("PeerFillBridge", address(b));
        console2.log("treasury", treasury);
        console2.log("relayer", relayer);
        console2.log("protocolFeeBps", protocolFeeBps);
        console2.log("bridgeFeeBps", bridgeFeeBps);
    }
}
