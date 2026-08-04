// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {IBurnRouter} from "./interfaces/IBurnRouter.sol";

interface IJackpotBurnConfiguration {
    function poolManager() external view returns (IPoolManager);
    function burnToken() external view returns (address);
    function burnRouter() external view returns (IBurnRouter);
}

/// @notice Exact-input, single-hop Uniswap v4 adapter for JACKPOT protocol buy-and-burn.
/// @dev Any pool on the configured PoolManager is routable when its currencies exactly match
///      the reserved input mint and project token. Calls are accepted only from the one-time-bound hook.
contract V4SingleHopBurnRouter is IBurnRouter, IUnlockCallback {
    using BalanceDeltaLibrary for BalanceDelta;
    using CurrencyLibrary for Currency;

    struct Route {
        PoolKey key;
        uint160 sqrtPriceLimitX96;
    }

    struct CallbackData {
        PoolKey key;
        Currency input;
        Currency output;
        uint256 amountIn;
        uint256 minAmountOut;
        uint160 sqrtPriceLimitX96;
        address recipient;
    }

    struct SwapRequest {
        address inputCurrency;
        address burnToken;
        uint256 amountIn;
        uint256 minAmountOut;
        address recipient;
    }

    IPoolManager public immutable poolManager;
    /// @dev Seed / display only after bind — live swaps always read `hook.burnToken()`.
    address public projectToken;
    address public owner;
    address public jackpotHook;

    error OnlyOwner();
    error OnlyHook();
    error OnlyPoolManager();
    error InvalidConfiguration();
    error HookAlreadyBound();
    error InvalidValue();
    error InvalidRoute();
    error AmountTooLarge();
    error ZeroMinimumOutput();
    error InvalidSwapDelta();
    error PartialFill();
    error InsufficientOutput();
    error SettlementMismatch();

    event OwnershipTransferred(address indexed oldOwner, address indexed newOwner);
    event HookBound(address indexed hook);
    event ProjectTokenSynced(address indexed projectToken);
    event BurnSwap(address indexed inputCurrency, uint256 amountIn, uint256 amountOut, PoolId indexed poolId);

    constructor(IPoolManager manager_, address projectToken_, address owner_) {
        if (address(manager_) == address(0) || projectToken_ == address(0) || owner_ == address(0)) {
            revert InvalidConfiguration();
        }
        poolManager = manager_;
        projectToken = projectToken_;
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
        emit ProjectTokenSynced(projectToken_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidConfiguration();
        address oldOwner = owner;
        owner = newOwner;
        emit OwnershipTransferred(oldOwner, newOwner);
    }

    /// @notice Permanently binds the adapter to the deployed JACKPOT hook.
    /// @dev Does not freeze projectToken — after bind, swaps follow `hook.burnToken()` so
    ///      `JackpotHook.setBurnToken` stays self-consistent without rebinding.
    function bindHook(address hook) external onlyOwner {
        if (jackpotHook != address(0)) revert HookAlreadyBound();
        if (hook == address(0) || hook.code.length == 0) revert InvalidConfiguration();
        IJackpotBurnConfiguration configuration = IJackpotBurnConfiguration(hook);
        if (
            address(configuration.poolManager()) != address(poolManager)
                || address(configuration.burnRouter()) != address(this)
                || configuration.burnToken() == address(0)
        ) revert InvalidConfiguration();
        jackpotHook = hook;
        // cache current protocol mint (updated on each swap from hook)
        projectToken = configuration.burnToken();
        emit HookBound(hook);
        emit ProjectTokenSynced(projectToken);
    }

    /// @notice Live protocol mint from the bound hook (falls back to constructor seed pre-bind).
    function liveProjectToken() public view returns (address) {
        if (jackpotHook == address(0)) return projectToken;
        return IJackpotBurnConfiguration(jackpotHook).burnToken();
    }

    function swapToBurnToken(
        address inputCurrency,
        address burnToken,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes calldata routeData,
        address recipient
    ) external payable returns (uint256 amountOut) {
        return _swapToBurnToken(
            SwapRequest({
                inputCurrency: inputCurrency,
                burnToken: burnToken,
                amountIn: amountIn,
                minAmountOut: minAmountOut,
                recipient: recipient
            }),
            routeData
        );
    }

    function _swapToBurnToken(SwapRequest memory request, bytes calldata routeData)
        internal
        returns (uint256 amountOut)
    {
        if (msg.sender != jackpotHook) revert OnlyHook();
        // Always follow the hook's current protocol token (setProtocolToken-aware).
        address pt = liveProjectToken();
        if (pt != projectToken) {
            // keep public projectToken warm for indexers / UIs
            projectToken = pt;
        }
        if (
            request.burnToken != pt || request.inputCurrency == pt || request.recipient != jackpotHook
                || request.amountIn == 0
        ) {
            revert InvalidRoute();
        }
        if (request.minAmountOut == 0) revert ZeroMinimumOutput();
        if (request.inputCurrency == address(0)) {
            if (msg.value != request.amountIn) revert InvalidValue();
        } else if (msg.value != 0) {
            revert InvalidValue();
        }
        if (request.amountIn > uint256(uint128(type(int128).max))) revert AmountTooLarge();

        Route memory route = abi.decode(routeData, (Route));
        PoolId poolId = route.key.toId();

        Currency input = Currency.wrap(request.inputCurrency);
        Currency output = Currency.wrap(pt);
        if (!((route.key.currency0 == input && route.key.currency1 == output)
                    || (route.key.currency1 == input && route.key.currency0 == output))) revert InvalidRoute();

        bytes memory result = poolManager.unlock(
            abi.encode(
                CallbackData({
                    key: route.key,
                    input: input,
                    output: output,
                    amountIn: request.amountIn,
                    minAmountOut: request.minAmountOut,
                    sqrtPriceLimitX96: route.sqrtPriceLimitX96,
                    recipient: request.recipient
                })
            )
        );
        (uint256 amountSpent, uint256 received) = abi.decode(result, (uint256, uint256));
        if (amountSpent != request.amountIn) revert PartialFill();
        if (received < request.minAmountOut) revert InsufficientOutput();
        amountOut = received;
        emit BurnSwap(request.inputCurrency, request.amountIn, amountOut, poolId);
    }

    function unlockCallback(bytes calldata rawData) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        CallbackData memory data = abi.decode(rawData, (CallbackData));
        bool zeroForOne = data.key.currency0 == data.input;

        BalanceDelta delta = poolManager.swap(
            data.key,
            IPoolManager.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(data.amountIn),
                sqrtPriceLimitX96: data.sqrtPriceLimitX96
            }),
            bytes("")
        );

        int128 inputDelta = zeroForOne ? delta.amount0() : delta.amount1();
        int128 outputDelta = zeroForOne ? delta.amount1() : delta.amount0();
        if (inputDelta >= 0 || outputDelta <= 0) revert InvalidSwapDelta();

        uint256 amountSpent = uint256(-int256(inputDelta));
        uint256 amountOut = uint256(int256(outputDelta));
        if (amountSpent != data.amountIn) revert PartialFill();
        if (amountOut < data.minAmountOut) revert InsufficientOutput();

        uint256 paid;
        if (data.input.isAddressZero()) {
            paid = poolManager.settle{value: amountSpent}();
        } else {
            poolManager.sync(data.input);
            data.input.transfer(address(poolManager), amountSpent);
            paid = poolManager.settle();
        }
        if (paid != amountSpent) revert SettlementMismatch();
        poolManager.take(data.output, data.recipient, amountOut);
        return abi.encode(amountSpent, amountOut);
    }

    receive() external payable {}
}
