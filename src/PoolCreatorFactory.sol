// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";

interface IJackpotCreatorRegistry {
    function preparePoolCreator(PoolKey calldata key, address creator) external;
    function poolCreators(PoolId poolId) external view returns (address creator);
}

/// @notice Permissionless atomic initializer that binds JACKPOT pool creation fees to the initiating caller.
contract PoolCreatorFactory {
    IPoolManager public immutable poolManager;
    IJackpotCreatorRegistry public immutable jackpotHook;

    error InvalidConfiguration();
    error CreatorRegistrationFailed();

    constructor(IPoolManager manager_, address hook_) {
        if (address(manager_) == address(0) || hook_ == address(0)) revert InvalidConfiguration();
        poolManager = manager_;
        jackpotHook = IJackpotCreatorRegistry(hook_);
    }

    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24 tick) {
        jackpotHook.preparePoolCreator(key, msg.sender);
        tick = poolManager.initialize(key, sqrtPriceX96);
        if (jackpotHook.poolCreators(key.toId()) != msg.sender) revert CreatorRegistrationFailed();
    }
}
