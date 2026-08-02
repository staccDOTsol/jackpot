// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Adapter that converts pre-funded input currency into the configured burn token.
interface IBurnRouter {
    /// @dev For ERC-20 input, `amountIn` has already been transferred to the adapter.
    ///      For native input, `msg.value == amountIn`.
    ///      The adapter must deliver output tokens to `recipient` and return the amount delivered.
    function swapToBurnToken(
        address inputCurrency,
        address burnToken,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes calldata routeData,
        address recipient
    ) external payable returns (uint256 amountOut);
}
