// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;
import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
contract ReadManySlot0 is Script {
    using StateLibrary for IPoolManager;
    IPoolManager constant M = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address constant H = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    function run() external {
        address[] memory pairs = vm.envAddress("PAIRS", ",");
        for (uint i; i<pairs.length; i++) {
            PoolKey memory key = PoolKey(Currency.wrap(address(0)), Currency.wrap(pairs[i]), 0, 60, IHooks(H));
            (uint160 s, int24 t,,) = M.getSlot0(key.toId());
            console2.log(pairs[i]);
            console2.logUint(s);
            console2.logInt(t);
        }
    }
}
