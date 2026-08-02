// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";

/// @notice Minimal callback/take surface used by callback-level unit and invariant tests.
contract MockPoolManager {
    using CurrencyLibrary for Currency;

    mapping(address owner => mapping(uint256 id => uint256 amount)) public balanceOf;
    mapping(uint256 id => uint256 amount) public totalSupply;

    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick) {
        bytes4 result = key.hooks.beforeInitialize(msg.sender, key, sqrtPriceX96);
        require(result == IHooks.beforeInitialize.selector);
        return 0;
    }

    function take(Currency currency, address to, uint256 amount) external {
        currency.transfer(to, amount);
    }

    function mint(address to, uint256 id, uint256 amount) external {
        balanceOf[to][id] += amount;
        totalSupply[id] += amount;
    }

    function transfer(address receiver, uint256 id, uint256 amount) external returns (bool) {
        balanceOf[msg.sender][id] -= amount;
        balanceOf[receiver][id] += amount;
        return true;
    }
}
