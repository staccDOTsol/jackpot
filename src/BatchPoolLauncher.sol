// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24);
}

interface IERC20 {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @notice Launchpad batcher: creates many single-sided JACKPOT pools for one
///         project token in a few transactions. This contract is the pools'
///         creator-of-record (20% fee stream); the owner sweeps those credits
///         and any leftover token. Single-sided = only the project token is
///         deposited, so no pair-token balance is ever required.
contract BatchPoolLauncher is IUnlockCallback {
    IPoolManager public immutable poolManager;
    IFactory public immutable factory;
    address public immutable hook;
    address public immutable token; // the project token being launched
    address public owner;

    int24 internal constant RANGE = 60_000; // single-sided band width (ticks)

    error OnlyOwner();
    error OnlyPoolManager();

    event PoolLaunched(bytes32 indexed poolId, address indexed pair, uint256 amount);
    event BatchDone(uint256 created, uint256 tokenUsed);

    constructor(IPoolManager pm_, IFactory factory_, address hook_, address token_, address owner_) {
        poolManager = pm_;
        factory = factory_;
        hook = hook_;
        token = token_;
        owner = owner_;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    /// @notice Create a pool for each pair, single-sided `perPool` of the project token.
    /// @dev    Call in chunks (~25 pairs) to stay under the block gas limit.
    ///         The launcher must already hold >= perPool * pairs.length of the token.
    function launch(address[] calldata pairs, uint256 perPool, int24 tickSpacing)
        external
        onlyOwner
        returns (uint256 created)
    {
        // initialize every pool first (launcher becomes creator); collect the ones that took
        PoolKey[] memory keys = new PoolKey[](pairs.length);
        uint256 n;
        for (uint256 i = 0; i < pairs.length; i++) {
            address pair = pairs[i];
            if (pair == token || pair == address(0)) continue;
            PoolKey memory key = _key(pair, tickSpacing);
            int24 initTick = token < pair ? -tickSpacing : tickSpacing;
            try factory.initializePool(key, TickMath.getSqrtPriceAtTick(initTick)) {
                keys[n++] = key;
            } catch {}
        }
        // add single-sided liquidity for all initialized pools in one unlock
        if (n != 0) poolManager.unlock(abi.encode(_trim(keys, n), perPool));
        created = n;
        emit BatchDone(created, created * perPool);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        (PoolKey[] memory keys, uint256 perPool) = abi.decode(data, (PoolKey[], uint256));

        uint256 owed;
        for (uint256 i = 0; i < keys.length; i++) {
            bool tokenIs0 = Currency.unwrap(keys[i].currency0) == token;
            (int24 lower, int24 upper) = tokenIs0 ? (int24(0), RANGE) : (-RANGE, int24(0));
            uint128 liq = tokenIs0
                ? LiquidityAmounts.getLiquidityForAmount0(
                    TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), perPool
                )
                : LiquidityAmounts.getLiquidityForAmount1(
                    TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), perPool
                );
            if (liq == 0) continue;
            (BalanceDelta delta,) = poolManager.modifyLiquidity(
                keys[i], IPoolManager.ModifyLiquidityParams(lower, upper, int256(uint256(liq)), bytes32(0)), bytes("")
            );
            int128 tokenDelta = tokenIs0 ? delta.amount0() : delta.amount1();
            if (tokenDelta < 0) owed += uint256(uint128(-tokenDelta));
            emit PoolLaunched(_id(keys[i]), Currency.unwrap(tokenIs0 ? keys[i].currency1 : keys[i].currency0), perPool);
        }

        if (owed != 0) {
            poolManager.sync(Currency.wrap(token));
            IERC20(token).transfer(address(poolManager), owed);
            poolManager.settle();
        }
        return abi.encode(owed);
    }

    /// @notice Sweep accumulated creator fee credits (ERC-6909) for a currency to the owner.
    function sweepCredits(address currency) external onlyOwner {
        uint256 id = uint256(uint160(currency));
        uint256 bal = poolManager.balanceOf(address(this), id);
        if (bal != 0) poolManager.transfer(owner, id, bal);
    }

    /// @notice Sweep leftover project token to the owner.
    function sweepToken() external onlyOwner {
        IERC20(token).transfer(owner, IERC20(token).balanceOf(address(this)));
    }

    function transferOwnership(address n) external onlyOwner {
        owner = n;
    }

    function _key(address pair, int24 tickSpacing) internal view returns (PoolKey memory) {
        (Currency c0, Currency c1) =
            token < pair ? (Currency.wrap(token), Currency.wrap(pair)) : (Currency.wrap(pair), Currency.wrap(token));
        return PoolKey(c0, c1, 0, tickSpacing, IHooks(hook));
    }

    function _id(PoolKey memory k) internal pure returns (bytes32) {
        return keccak256(abi.encode(k));
    }

    function _trim(PoolKey[] memory a, uint256 n) internal pure returns (PoolKey[] memory out) {
        out = new PoolKey[](n);
        for (uint256 i = 0; i < n; i++) {
            out[i] = a[i];
        }
    }
}
