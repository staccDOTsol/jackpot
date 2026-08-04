// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

/// @dev Minimal curve surface for pons-style graduation (factory-owned sweep).
interface IPonsCurveLike {
    function readyToGraduate() external view returns (bool);
    function creatorFeeRecipient() external view returns (address);
    function token() external view returns (address);
    /// @notice Factory-only on real pons curves — this graduator must BE the factory,
    ///         or the curve must allow this address. For greenfield forks, set factory = this.
    function sweep() external returns (uint256 quoteAmt, uint256 tokenAmt);
}

interface IJackpotFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24 tick);
}

interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @title JackpotPonsGraduator
/// @notice Pons-style curve graduation into a JackpotHook ETH/token pool.
///
/// Product: bonding-curve era (external `IPonsCurveLike`) → graduate into Uni v4
/// with **JackpotHook** (not PonsMemeHook). Creator of record = `msg.sender`, which
/// must be the curve's `creatorFeeRecipient` (20% permanent Jackpot stream).
///
/// LP is full-range and **locked in this contract** (no remove path) — same anti-rug
/// story as pons, different post-grad game (crowns + burn, not continuous bps escrow).
///
/// Deploy path:
///   1. Deploy this with PoolManager + PoolCreatorFactory + JackpotHook
///   2. Point new curve factories at this as `factory` so `sweep()` is allowed
///   3. When `curve.readyToGraduate()`, the creator calls `graduate(curve)`
///
/// @dev Does not rewire live PonsLikeFactory on mainnet; greenfield / dual product line.
contract JackpotPonsGraduator is IUnlockCallback {
    IPoolManager public immutable poolManager;
    IJackpotFactory public immutable jackpotFactory;
    address public immutable jackpotHook;

    int24 public immutable tickSpacing; // typically 60

    mapping(address token => bytes32 poolId) public graduatedPool;
    mapping(address token => address creator) public graduatedCreator;

    error OnlyPoolManager();
    error NotReady();
    error AlreadyGraduated();
    error ZeroLiquidity();
    error NotCreator();

    event GraduatedToJackpot(
        address indexed token,
        address indexed curve,
        address indexed creator,
        bytes32 poolId,
        uint160 sqrtPriceX96,
        uint128 liquidity
    );

    struct SeedParams {
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
    }

    constructor(
        IPoolManager poolManager_,
        IJackpotFactory jackpotFactory_,
        address jackpotHook_,
        int24 tickSpacing_
    ) {
        poolManager = poolManager_;
        jackpotFactory = jackpotFactory_;
        jackpotHook = jackpotHook_;
        tickSpacing = tickSpacing_;
    }

    receive() external payable {}

    /// @notice Creator-gated: sweep curve → init Jackpot pool → seed full-range LP (locked here).
    /// @param curve Pons-like curve whose factory is this contract (or otherwise allows sweep).
    function graduate(address curve) external returns (bytes32 poolId) {
        IPonsCurveLike c = IPonsCurveLike(curve);
        if (!c.readyToGraduate()) revert NotReady();

        address token = c.token();
        if (graduatedPool[token] != bytes32(0)) revert AlreadyGraduated();

        address creator = c.creatorFeeRecipient();
        if (msg.sender != creator && creator != address(this)) revert NotCreator();

        (uint256 quoteAmt, uint256 tokenAmt) = c.sweep();
        if (quoteAmt == 0 || tokenAmt == 0) revert ZeroLiquidity();

        // ETH always currency0; token currency1.
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(token),
            fee: 0,
            tickSpacing: tickSpacing,
            hooks: IHooks(jackpotHook)
        });

        // Price from final curve inventory (tokens per wei of ETH).
        uint160 sqrtPriceX96 = uint160(_sqrt(FullMath.mulDiv(tokenAmt, uint256(1) << 192, quoteAmt)));

        // msg.sender becomes Jackpot pool creator (20% fee stream forever).
        jackpotFactory.initializePool(key, sqrtPriceX96);

        int24 tickLower = TickMath.minUsableTick(tickSpacing);
        int24 tickUpper = TickMath.maxUsableTick(tickSpacing);
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96,
            TickMath.getSqrtPriceAtTick(tickLower),
            TickMath.getSqrtPriceAtTick(tickUpper),
            quoteAmt,
            tokenAmt
        );
        if (liquidity == 0) revert ZeroLiquidity();

        poolManager.unlock(abi.encode(SeedParams(key, tickLower, tickUpper, liquidity)));

        poolId = PoolId.unwrap(key.toId());
        graduatedPool[token] = poolId;
        graduatedCreator[token] = msg.sender;

        emit GraduatedToJackpot(token, curve, msg.sender, poolId, sqrtPriceX96, liquidity);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        SeedParams memory p = abi.decode(data, (SeedParams));

        (BalanceDelta delta,) = poolManager.modifyLiquidity(
            p.key,
            IPoolManager.ModifyLiquidityParams(p.tickLower, p.tickUpper, int256(uint256(p.liquidity)), bytes32(0)),
            bytes("")
        );

        int128 a0 = delta.amount0();
        int128 a1 = delta.amount1();

        if (a0 < 0) {
            uint256 owed0 = uint256(uint128(-a0));
            poolManager.settle{value: owed0}();
        }
        if (a1 < 0) {
            uint256 owed1 = uint256(uint128(-a1));
            address token = Currency.unwrap(p.key.currency1);
            poolManager.sync(p.key.currency1);
            IERC20Min(token).transfer(address(poolManager), owed1);
            poolManager.settle();
        }
        return "";
    }

    /// @dev Babylonian sqrt.
    function _sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = x;
        uint256 y = (x + 1) >> 1;
        while (y < z) {
            z = y;
            y = (x / y + y) >> 1;
        }
    }
}
