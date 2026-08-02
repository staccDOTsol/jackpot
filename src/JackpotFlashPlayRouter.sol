// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

/// @notice Flash-boosted JACKPOT record attempts on native-ETH v4 pools.
/// @dev Inside one PoolManager unlock: swap `boostedSize` ETH into the token,
///      swap the full output straight back, and settle only the net ETH cost
///      (two hook fees + price-impact asymmetry) from the caller's stake.
///      Both swaps are scored by the JACKPOT hook, so the record attempt is
///      `boostedSize`, while the capital at risk is only the stake.
///      Wash-style flash records are an acknowledged part of the game design.
contract JackpotFlashPlayRouter is IUnlockCallback {
    using BalanceDeltaLibrary for BalanceDelta;
    using CurrencyLibrary for Currency;

    IPoolManager public immutable poolManager;

    error OnlyPoolManager();
    error NativeCurrencyRequired();
    error InvalidBoostSize();
    error PartialFill();
    error CostExceedsStake();
    error RefundFailed();

    event FlashPlay(
        PoolId indexed poolId, address indexed beneficiary, uint256 boostedSize, uint256 tokenScored, uint256 cost
    );

    struct PlayData {
        PoolKey key;
        uint256 boostedSize;
        uint256 maxCost;
        bytes hookData;
    }

    constructor(IPoolManager manager_) {
        poolManager = manager_;
    }

    /// @notice Runs a flash-boosted record attempt. `msg.value` is the maximum cost the caller accepts.
    /// @param key A JACKPOT pool whose currency0 is native ETH.
    /// @param boostedSize The ETH size of the record attempt, flash-borrowed for the duration of the swap.
    /// @param hookData Beneficiary encoding forwarded to the hook (pass the player's address).
    function flashPlay(PoolKey calldata key, uint256 boostedSize, bytes calldata hookData)
        external
        payable
        returns (uint256 cost)
    {
        if (!key.currency0.isAddressZero()) revert NativeCurrencyRequired();
        if (boostedSize == 0 || boostedSize > uint256(uint128(type(int128).max))) revert InvalidBoostSize();

        bytes memory result = poolManager.unlock(
            abi.encode(PlayData({key: key, boostedSize: boostedSize, maxCost: msg.value, hookData: hookData}))
        );
        uint256 tokenScored;
        (cost, tokenScored) = abi.decode(result, (uint256, uint256));

        if (msg.value > cost) {
            (bool ok,) = msg.sender.call{value: msg.value - cost}("");
            if (!ok) revert RefundFailed();
        }
        emit FlashPlay(key.toId(), _beneficiary(hookData), boostedSize, tokenScored, cost);
    }

    function unlockCallback(bytes calldata rawData) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        PlayData memory data = abi.decode(rawData, (PlayData));

        // leg 1: ETH -> token, exact input of the flash-borrowed boosted size
        BalanceDelta legIn = poolManager.swap(
            data.key,
            IPoolManager.SwapParams({
                zeroForOne: true,
                amountSpecified: -int256(data.boostedSize),
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            data.hookData
        );
        if (uint256(uint128(-legIn.amount0())) != data.boostedSize) revert PartialFill();
        int128 tokenOut = legIn.amount1();
        if (tokenOut <= 0) revert PartialFill();

        // leg 2: full token output straight back to ETH
        BalanceDelta legOut = poolManager.swap(
            data.key,
            IPoolManager.SwapParams({
                zeroForOne: false,
                amountSpecified: -int256(int128(tokenOut)),
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            data.hookData
        );
        if (int256(legOut.amount1()) + int256(tokenOut) != 0) revert PartialFill();

        // net ETH owed = borrowed size minus what the return leg recovered
        int256 netEth = int256(legIn.amount0()) + int256(legOut.amount0());
        if (netEth >= 0) revert PartialFill(); // a profitable round-trip through own fees is impossible
        uint256 cost = uint256(-netEth);
        if (cost > data.maxCost) revert CostExceedsStake();

        poolManager.settle{value: cost}();
        return abi.encode(cost, uint256(uint128(tokenOut)));
    }

    function _beneficiary(bytes calldata hookData) internal view returns (address) {
        if (hookData.length == 20) return address(bytes20(hookData));
        if (hookData.length == 32) return abi.decode(hookData, (address));
        return msg.sender;
    }

    receive() external payable {}
}
