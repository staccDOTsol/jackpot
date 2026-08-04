// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;
import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";

contract ReadSlot0 is Script {
    using StateLibrary for IPoolManager;
    IPoolManager constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    function run() external view {
        address token = vm.envAddress("TOKEN");
        PoolKey memory key = PoolKey(Currency.wrap(address(0)), Currency.wrap(token), 0, 60, IHooks(HOOK));
        (uint160 sqrtP, int24 tick,,) = MANAGER.getSlot0(key.toId());
        console2.log("sqrtP", sqrtP);
        console2.logInt(tick);
    }
}
