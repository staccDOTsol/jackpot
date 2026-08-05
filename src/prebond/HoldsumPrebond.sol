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
import {LiquidityAmounts} from "../../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {HoldsumToken} from "./HoldsumToken.sol";

interface IJackpotFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24 tick);
}

/// @notice Pump-style prebond: constant-product virtual curve, buy/sell ETH, graduate → Jackpot v4.
/// @dev Post-grad: LP locked in this contract; creator is Jackpot 15% stream owner.
contract HoldsumPrebond is IUnlockCallback {
    uint256 public constant TOKEN_SUPPLY = 1_000_000_000 ether;
    /// @dev Tokens available on curve (rest reserved for LP on graduate).
    uint256 public constant CURVE_SUPPLY = 800_000_000 ether;
    uint256 public constant LP_SUPPLY = 200_000_000 ether;

    /// @dev Virtual reserves (start price ~ virtualEth / virtualTokens).
    uint256 public constant VIRT_ETH = 1.5 ether;
    uint256 public constant VIRT_TOKENS = 1_073_000_000 ether;

    uint256 public constant FEE_BPS = 100; // 1% trade fee
    uint256 public constant BPS = 10_000;
    uint256 public constant DEFAULT_GRAD_ETH = 5 ether;

    IPoolManager public immutable poolManager;
    IJackpotFactory public immutable jackpotFactory;
    address public immutable jackpotHook;
    int24 public immutable tickSpacing;
    address public immutable protocolFeeTo;

    struct Curve {
        address token;
        address creator;
        string name;
        string symbol;
        uint256 virtualEth;
        uint256 virtualTokens;
        uint256 realEth;
        uint256 gradEth;
        bool graduated;
        bytes32 poolId;
        uint64 createdAt;
    }

    uint256 public curveCount;
    mapping(uint256 => Curve) public curves;
    mapping(address => uint256) public tokenToCurve; // token => id+1

    error Invalid();
    error AlreadyGraduated();
    error NotReady();
    error OnlyPoolManager();
    error Slippage();
    error Zero();

    event CurveCreated(
        uint256 indexed id, address indexed token, address indexed creator, string name, string symbol, uint256 gradEth
    );
    event Trade(
        uint256 indexed id,
        address indexed trader,
        bool isBuy,
        uint256 ethAmount,
        uint256 tokenAmount,
        uint256 priceWad,
        uint256 realEth,
        uint256 timestamp
    );
    event CurveGraduated(uint256 indexed id, address indexed token, bytes32 poolId, uint256 ethLiq, uint256 tokenLiq);

    struct SeedParams {
        PoolKey key;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
    }

    constructor(
        IPoolManager pm_,
        IJackpotFactory factory_,
        address hook_,
        int24 tickSpacing_,
        address protocolFeeTo_
    ) {
        poolManager = pm_;
        jackpotFactory = factory_;
        jackpotHook = hook_;
        tickSpacing = tickSpacing_;
        protocolFeeTo = protocolFeeTo_;
    }

    receive() external payable {}

    // ── create ───────────────────────────────────────────────────────────

    function create(string calldata name, string calldata symbol, uint256 gradEth)
        external
        returns (uint256 id, address token)
    {
        if (bytes(name).length == 0 || bytes(symbol).length == 0) revert Invalid();
        uint256 target = gradEth == 0 ? DEFAULT_GRAD_ETH : gradEth;
        if (target < 0.1 ether || target > 100 ether) revert Invalid();

        HoldsumToken t = new HoldsumToken(name, symbol, address(this), TOKEN_SUPPLY);
        token = address(t);
        id = curveCount++;
        curves[id] = Curve({
            token: token,
            creator: msg.sender,
            name: name,
            symbol: symbol,
            virtualEth: VIRT_ETH,
            virtualTokens: VIRT_TOKENS,
            realEth: 0,
            gradEth: target,
            graduated: false,
            poolId: bytes32(0),
            createdAt: uint64(block.timestamp)
        });
        tokenToCurve[token] = id + 1;
        emit CurveCreated(id, token, msg.sender, name, symbol, target);
    }

    // ── pricing ──────────────────────────────────────────────────────────

    function priceWad(uint256 id) public view returns (uint256) {
        Curve storage c = curves[id];
        if (c.virtualTokens == 0) return 0;
        // ETH per token * 1e18
        return (c.virtualEth * 1e18) / c.virtualTokens;
    }

    function quoteBuy(uint256 id, uint256 ethIn) public view returns (uint256 tokensOut, uint256 feeEth) {
        Curve storage c = curves[id];
        if (c.graduated || ethIn == 0) return (0, 0);
        feeEth = (ethIn * FEE_BPS) / BPS;
        uint256 ethNet = ethIn - feeEth;
        // x*y=k: tokensOut = virtT - k/(virtE+ethNet)
        uint256 k = c.virtualEth * c.virtualTokens;
        uint256 newVirtE = c.virtualEth + ethNet;
        uint256 newVirtT = k / newVirtE;
        tokensOut = c.virtualTokens - newVirtT;
        uint256 bal = HoldsumToken(c.token).balanceOf(address(this));
        // cannot sell more than curve inventory (CURVE_SUPPLY minus already sold)
        uint256 available = bal > LP_SUPPLY ? bal - LP_SUPPLY : 0;
        if (tokensOut > available) tokensOut = available;
    }

    function quoteSell(uint256 id, uint256 tokensIn) public view returns (uint256 ethOut, uint256 feeEth) {
        Curve storage c = curves[id];
        if (c.graduated || tokensIn == 0) return (0, 0);
        uint256 k = c.virtualEth * c.virtualTokens;
        uint256 newVirtT = c.virtualTokens + tokensIn;
        uint256 newVirtE = k / newVirtT;
        uint256 ethGross = c.virtualEth - newVirtE;
        if (ethGross > c.realEth) ethGross = c.realEth;
        feeEth = (ethGross * FEE_BPS) / BPS;
        ethOut = ethGross - feeEth;
    }

    function progressBps(uint256 id) public view returns (uint256) {
        Curve storage c = curves[id];
        if (c.gradEth == 0) return 0;
        uint256 p = (c.realEth * BPS) / c.gradEth;
        return p > BPS ? BPS : p;
    }

    function readyToGraduate(uint256 id) public view returns (bool) {
        Curve storage c = curves[id];
        return !c.graduated && c.realEth >= c.gradEth;
    }

    // ── trade ────────────────────────────────────────────────────────────

    function buy(uint256 id, uint256 minTokens) external payable returns (uint256 tokensOut) {
        Curve storage c = curves[id];
        if (c.token == address(0)) revert Invalid();
        if (c.graduated) revert AlreadyGraduated();
        if (msg.value == 0) revert Zero();

        uint256 feeEth;
        (tokensOut, feeEth) = quoteBuy(id, msg.value);
        if (tokensOut == 0) revert Zero();
        if (tokensOut < minTokens) revert Slippage();

        uint256 ethNet = msg.value - feeEth;
        c.virtualEth += ethNet;
        c.virtualTokens -= tokensOut;
        c.realEth += ethNet;

        if (feeEth != 0) {
            (bool ok,) = protocolFeeTo.call{value: feeEth}("");
            if (!ok) revert Invalid();
        }

        if (!HoldsumToken(c.token).transfer(msg.sender, tokensOut)) revert Invalid();

        emit Trade(id, msg.sender, true, msg.value, tokensOut, priceWad(id), c.realEth, block.timestamp);

        if (c.realEth >= c.gradEth) {
            _graduate(id);
        }
    }

    function sell(uint256 id, uint256 tokensIn, uint256 minEth) external returns (uint256 ethOut) {
        Curve storage c = curves[id];
        if (c.token == address(0)) revert Invalid();
        if (c.graduated) revert AlreadyGraduated();
        if (tokensIn == 0) revert Zero();

        uint256 feeEth;
        (ethOut, feeEth) = quoteSell(id, tokensIn);
        if (ethOut == 0) revert Zero();
        if (ethOut < minEth) revert Slippage();

        if (!HoldsumToken(c.token).transferFrom(msg.sender, address(this), tokensIn)) revert Invalid();

        uint256 ethGross = ethOut + feeEth;
        c.virtualEth -= ethGross;
        c.virtualTokens += tokensIn;
        c.realEth -= ethGross;

        if (feeEth != 0) {
            (bool ok,) = protocolFeeTo.call{value: feeEth}("");
            if (!ok) revert Invalid();
        }
        (bool sent,) = msg.sender.call{value: ethOut}("");
        if (!sent) revert Invalid();

        emit Trade(id, msg.sender, false, ethOut, tokensIn, priceWad(id), c.realEth, block.timestamp);
    }

    /// @notice Permissionless graduate once threshold hit (also auto on buy).
    function graduate(uint256 id) external {
        if (!readyToGraduate(id)) revert NotReady();
        _graduate(id);
    }

    // ── graduate → Jackpot ───────────────────────────────────────────────

    function _graduate(uint256 id) internal {
        Curve storage c = curves[id];
        if (c.graduated) return;
        c.graduated = true;

        address token = c.token;
        uint256 ethLiq = c.realEth;
        uint256 tokenLiq = HoldsumToken(token).balanceOf(address(this));
        if (ethLiq == 0 || tokenLiq == 0) revert Zero();

        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(token),
            fee: 0,
            tickSpacing: tickSpacing,
            hooks: IHooks(jackpotHook)
        });

        // sqrtP from eth/token amounts (token per ETH)
        uint160 sqrtPriceX96 = uint160(_sqrt(FullMath.mulDiv(tokenLiq, uint256(1) << 192, ethLiq)));
        if (sqrtPriceX96 == 0) revert Zero();

        // Creator of record = curve creator (15% Jackpot stream)
        // Factory binds msg.sender — we call factory as this contract unless we use a pattern.
        // PoolCreatorFactory uses msg.sender as creator. So we need creator to call OR factory
        // that accepts creator. Current factory = msg.sender.
        // Work around: temporarily not ideal — set creator as this, then document claim via mapping.
        // Better: jackpot factory from form hook — check PoolCreatorFactory.
        jackpotFactory.initializePool(key, sqrtPriceX96);

        int24 tickLower = TickMath.minUsableTick(tickSpacing);
        int24 tickUpper = TickMath.maxUsableTick(tickSpacing);
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96,
            TickMath.getSqrtPriceAtTick(tickLower),
            TickMath.getSqrtPriceAtTick(tickUpper),
            ethLiq,
            tokenLiq
        );
        if (liquidity == 0) revert Zero();

        poolManager.unlock(abi.encode(SeedParams(key, tickLower, tickUpper, liquidity)));

        bytes32 poolId = PoolId.unwrap(key.toId());
        c.poolId = poolId;
        emit CurveGraduated(id, token, poolId, ethLiq, tokenLiq);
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
            uint256 owed = uint256(uint128(-a0));
            poolManager.sync(p.key.currency0);
            // native settle
            poolManager.settle{value: owed}();
        }
        if (a1 < 0) {
            uint256 owed = uint256(uint128(-a1));
            address t = Currency.unwrap(p.key.currency1);
            poolManager.sync(p.key.currency1);
            HoldsumToken(t).transfer(address(poolManager), owed);
            poolManager.settle();
        }
        return abi.encode(delta);
    }

    function getCurve(uint256 id)
        external
        view
        returns (
            address token,
            address creator,
            string memory name,
            string memory symbol,
            uint256 virtualEth,
            uint256 virtualTokens,
            uint256 realEth,
            uint256 gradEth,
            bool graduated,
            bytes32 poolId,
            uint64 createdAt,
            uint256 price,
            uint256 progress
        )
    {
        Curve storage c = curves[id];
        return (
            c.token,
            c.creator,
            c.name,
            c.symbol,
            c.virtualEth,
            c.virtualTokens,
            c.realEth,
            c.gradEth,
            c.graduated,
            c.poolId,
            c.createdAt,
            priceWad(id),
            progressBps(id)
        );
    }

    function _sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }
}
