// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

/// @notice Flash-boosted JACKPOT record attempts: swap into quote/base, swap out, pay net cost.
/// @dev Inside one PoolManager unlock:
///      1) exact-in `boostedSize` of quote → mint on the target pool
///      2) exact-in full mint output → quote (swap out after flash)
///      3) settle only the net quote cost (2× hook fees + impact)
///         - quote is native ETH → settle msg.value
///         - quote is ERC20 → buy exact-out quote cost on an ETH/quote bridge, settle ETH
///      Both target legs score the mint via hookData. Bridge hops use empty hookData.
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
    error InvalidBridge();
    error InvalidQuoteSide();

    event FlashPlay(
        PoolId indexed poolId, address indexed beneficiary, uint256 boostedSize, uint256 tokenScored, uint256 cost
    );

    /// @dev `useBridge` false → ETH is the quote (native settle). true → buy quote via bridgeKey.
    struct PlayData {
        PoolKey key;
        PoolKey bridgeKey;
        bool quoteIsCurrency0;
        bool useBridge;
        uint256 boostedSize;
        uint256 maxCost;
        bytes hookData;
    }

    constructor(IPoolManager manager_) {
        poolManager = manager_;
    }

    /// @notice ETH-paired flash (currency0 = native). `msg.value` caps the net ETH cost.
    /// @param key JACKPOT pool with currency0 = ETH and currency1 = mint.
    /// @param boostedSize ETH size of the record attempt (flash-borrowed for the round-trip).
    /// @param hookData Beneficiary encoding forwarded to the hook (player address).
    function flashPlay(PoolKey calldata key, uint256 boostedSize, bytes calldata hookData)
        external
        payable
        returns (uint256 cost)
    {
        if (!key.currency0.isAddressZero()) revert NativeCurrencyRequired();
        return _flash(key, key, true, false, boostedSize, hookData);
    }

    /// @notice Flash any pool: swap quote→mint→quote, pay net cost in ETH.
    /// @param key Target JACKPOT pool (any pair).
    /// @param quoteIsCurrency0 True if the funding/quote side is currency0 (else currency1).
    /// @param boostedSize Size in quote units of the flash legs.
    /// @param bridgeKey When quote ≠ ETH: ETH/quote pool (currency0 must be ETH, currency1 = quote).
    ///                  Ignored when quote is native ETH — pass `key` or any dummy.
    /// @param hookData Beneficiary encoding for the target pool legs.
    function flashPlayQuoted(
        PoolKey calldata key,
        bool quoteIsCurrency0,
        uint256 boostedSize,
        PoolKey calldata bridgeKey,
        bytes calldata hookData
    ) external payable returns (uint256 cost) {
        Currency quote = quoteIsCurrency0 ? key.currency0 : key.currency1;
        bool useBridge = !quote.isAddressZero();
        if (useBridge) {
            if (!bridgeKey.currency0.isAddressZero()) revert InvalidBridge();
            if (Currency.unwrap(bridgeKey.currency1) != Currency.unwrap(quote)) revert InvalidBridge();
        } else if (!quoteIsCurrency0) {
            // native ETH is always currency0 when present
            revert InvalidQuoteSide();
        }
        return _flash(key, bridgeKey, quoteIsCurrency0, useBridge, boostedSize, hookData);
    }

    function _flash(
        PoolKey calldata key,
        PoolKey calldata bridgeKey,
        bool quoteIsCurrency0,
        bool useBridge,
        uint256 boostedSize,
        bytes calldata hookData
    ) internal returns (uint256 cost) {
        if (boostedSize == 0 || boostedSize > uint256(uint128(type(int128).max))) revert InvalidBoostSize();

        bytes memory result = poolManager.unlock(
            abi.encode(
                PlayData({
                    key: key,
                    bridgeKey: bridgeKey,
                    quoteIsCurrency0: quoteIsCurrency0,
                    useBridge: useBridge,
                    boostedSize: boostedSize,
                    maxCost: msg.value,
                    hookData: hookData
                })
            )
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

        // leg 1: quote → mint (swap into base)
        bool zeroForOneIn = data.quoteIsCurrency0;
        BalanceDelta legIn = poolManager.swap(
            data.key,
            IPoolManager.SwapParams({
                zeroForOne: zeroForOneIn,
                amountSpecified: -int256(data.boostedSize),
                sqrtPriceLimitX96: zeroForOneIn ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            data.hookData
        );
        int128 quoteInDelta = zeroForOneIn ? legIn.amount0() : legIn.amount1();
        int128 mintOutDelta = zeroForOneIn ? legIn.amount1() : legIn.amount0();
        if (uint256(uint128(-quoteInDelta)) != data.boostedSize) revert PartialFill();
        if (mintOutDelta <= 0) revert PartialFill();

        // leg 2: full mint → quote (swap out after flash)
        bool zeroForOneOut = !zeroForOneIn;
        BalanceDelta legOut = poolManager.swap(
            data.key,
            IPoolManager.SwapParams({
                zeroForOne: zeroForOneOut,
                amountSpecified: -int256(int128(mintOutDelta)),
                sqrtPriceLimitX96: zeroForOneOut ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            data.hookData
        );
        int128 mintInDelta = zeroForOneOut ? legOut.amount0() : legOut.amount1();
        if (int256(mintInDelta) + int256(mintOutDelta) != 0) revert PartialFill();

        // net quote owed = what we borrowed minus what the return leg recovered
        int128 quoteOutDelta = zeroForOneOut ? legOut.amount1() : legOut.amount0();
        int256 netQuote = int256(quoteInDelta) + int256(quoteOutDelta);
        if (netQuote >= 0) revert PartialFill(); // profitable round-trip through own fees is impossible
        uint256 quoteCost = uint256(-netQuote);

        uint256 ethCost;
        if (!data.useBridge) {
            // quote is ETH — settle directly
            ethCost = quoteCost;
            if (ethCost > data.maxCost) revert CostExceedsStake();
            poolManager.settle{value: ethCost}();
        } else {
            // buy exact-out `quoteCost` of quote with ETH on the bridge (empty hookData — don't score bridge)
            BalanceDelta bridgeDelta = poolManager.swap(
                data.bridgeKey,
                IPoolManager.SwapParams({
                    zeroForOne: true,
                    amountSpecified: int256(quoteCost),
                    sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
                }),
                bytes("")
            );
            if (uint256(uint128(bridgeDelta.amount1())) != quoteCost) revert PartialFill();
            if (bridgeDelta.amount0() >= 0) revert PartialFill();
            ethCost = uint256(uint128(-bridgeDelta.amount0()));
            if (ethCost > data.maxCost) revert CostExceedsStake();
            poolManager.settle{value: ethCost}();
        }

        return abi.encode(ethCost, uint256(uint128(mintOutDelta)));
    }

    function _beneficiary(bytes calldata hookData) internal view returns (address) {
        if (hookData.length == 20) return address(bytes20(hookData));
        if (hookData.length == 32) return abi.decode(hookData, (address));
        return msg.sender;
    }

    receive() external payable {}
}
