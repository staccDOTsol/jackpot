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
import {BillionToken} from "./BillionToken.sol";

interface IFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24);
}

interface IERC20Min {
    function transfer(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @notice Single-transaction launchpad: deploy a 1B-supply token AND spread it
///         single-sided across many JACKPOT pools in ONE call. Callable directly
///         from a UI/wallet. The launcher is the pools' creator-of-record; the
///         original caller (the launcher's msg.sender) is recorded per token so
///         it can later claim that token's accrued creator fee credits.
contract OneTxLauncher is IUnlockCallback {
    IPoolManager public immutable poolManager;
    IFactory public immutable factory;
    address public immutable hook;

    int24 internal constant RANGE = 60_000;

    /// token => the account that launched it (its creator-fee beneficiary)
    mapping(address => address) public tokenCreator;

    error OnlyPoolManager();
    error NotCreator();

    event Launched(address indexed token, address indexed creator, string name, string symbol, uint256 pools);

    struct AddParams {
        address token;
        PoolKey[] keys;
        uint256 perPool;
    }

    constructor(IPoolManager pm_, IFactory factory_, address hook_) {
        poolManager = pm_;
        factory = factory_;
        hook = hook_;
    }

    /// @notice Deploy `name`/`symbol` (1B supply) and open a single-sided pool
    ///         against each pair, all in this one transaction. Leftover token
    ///         (supply minus deployed liquidity) is sent to the caller.
    function launch(
        string calldata name,
        string calldata symbol,
        address[] calldata pairs,
        uint256 perPool,
        int24 tickSpacing
    ) external returns (address token, uint256 created) {
        BillionToken t = new BillionToken(name, symbol, address(this));
        token = address(t);
        tokenCreator[token] = msg.sender;

        PoolKey[] memory keys = new PoolKey[](pairs.length);
        uint256 n;
        for (uint256 i = 0; i < pairs.length; i++) {
            address pair = pairs[i];
            if (pair == token || pair == address(0)) continue;
            PoolKey memory key = _key(token, pair, tickSpacing);
            int24 initTick = token < pair ? -tickSpacing : tickSpacing;
            try factory.initializePool(key, TickMath.getSqrtPriceAtTick(initTick)) {
                keys[n++] = key;
            } catch {}
        }
        if (n != 0) poolManager.unlock(abi.encode(AddParams(token, _trim(keys, n), perPool)));
        created = n;

        // hand the remaining supply to the launcher's caller
        t.transfer(msg.sender, t.balanceOf(address(this)));
        emit Launched(token, msg.sender, name, symbol, created);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        AddParams memory p = abi.decode(data, (AddParams));
        uint256 owed;
        for (uint256 i = 0; i < p.keys.length; i++) {
            bool tokenIs0 = Currency.unwrap(p.keys[i].currency0) == p.token;
            (int24 lower, int24 upper) = tokenIs0 ? (int24(0), RANGE) : (-RANGE, int24(0));
            uint128 liq = tokenIs0
                ? LiquidityAmounts.getLiquidityForAmount0(
                    TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), p.perPool
                )
                : LiquidityAmounts.getLiquidityForAmount1(
                    TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), p.perPool
                );
            if (liq == 0) continue;
            (BalanceDelta delta,) = poolManager.modifyLiquidity(
                p.keys[i], IPoolManager.ModifyLiquidityParams(lower, upper, int256(uint256(liq)), bytes32(0)), bytes("")
            );
            int128 d = tokenIs0 ? delta.amount0() : delta.amount1();
            if (d < 0) owed += uint256(uint128(-d));
        }
        if (owed != 0) {
            poolManager.sync(Currency.wrap(p.token));
            IERC20Min(p.token).transfer(address(poolManager), owed);
            poolManager.settle();
        }
        return abi.encode(owed);
    }

    /// @notice Claim a launched token's accrued creator fee credits (ERC-6909) in `currency`.
    function claimCreatorFees(address token, address currency) external {
        if (msg.sender != tokenCreator[token]) revert NotCreator();
        uint256 id = uint256(uint160(currency));
        uint256 bal = poolManager.balanceOf(address(this), id);
        if (bal != 0) poolManager.transfer(msg.sender, id, bal);
    }

    function _key(address token, address pair, int24 tickSpacing) internal view returns (PoolKey memory) {
        (Currency c0, Currency c1) =
            token < pair ? (Currency.wrap(token), Currency.wrap(pair)) : (Currency.wrap(pair), Currency.wrap(token));
        return PoolKey(c0, c1, 0, tickSpacing, IHooks(hook));
    }

    function _trim(PoolKey[] memory a, uint256 n) internal pure returns (PoolKey[] memory out) {
        out = new PoolKey[](n);
        for (uint256 i = 0; i < n; i++) {
            out[i] = a[i];
        }
    }
}
