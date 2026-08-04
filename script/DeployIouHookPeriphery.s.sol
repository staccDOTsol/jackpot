// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;
import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {OneTxLauncher, IFactory} from "../src/OneTxLauncher.sol";
import {JackpotSprayBatch} from "../src/JackpotSprayBatch.sol";

contract DeployIouHookPeriphery is Script {
    IPoolManager constant PM = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address constant HOOK = 0x3745B34D2AAE36258758FA3A0021c7eC406E6054;
    address constant FACTORY = 0xa23499C6e678956B222F032f99B88d80F1BA16F7;
    address constant FLASH = 0x39718fe6340b8531b955847C4585a42ec8545B1D;
    address constant SWAP = 0x1EeFD34222db4d85b660c6C876526337BE293160;
    address constant DONATE = 0x3658f352D2822c11EAb921A62DFdf4EFf0D94478;

    function run() external {
        vm.startBroadcast(vm.envAddress("DEPLOYER"));
        OneTxLauncher launcher = new OneTxLauncher(PM, IFactory(FACTORY), HOOK);
        JackpotSprayBatch batch = new JackpotSprayBatch(FLASH, SWAP, DONATE);
        vm.stopBroadcast();
        console2.log("OneTxLauncher", address(launcher));
        console2.log("JackpotSprayBatch", address(batch));
    }
}
