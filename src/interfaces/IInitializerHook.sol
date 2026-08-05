// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Uniswap Liquidity Launchpad requirement for MigratorParameters.hook.
/// @dev See Uniswap/liquidity-launcher `IInitializerHook` — ERC-165 + authorized initializer.
interface IInitializerHook {
    /// @notice Address allowed to call PoolManager.initialize for pools using this hook (LBPStrategy).
    function authorized() external view returns (address);
}
