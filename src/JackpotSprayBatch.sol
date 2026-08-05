// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

interface IJackpotFlashPlayRouter {
    function flashPlay(PoolKey calldata key, uint256 boostedSize, bytes calldata hookData)
        external
        payable
        returns (uint256 cost);

    /// @dev quote→mint→quote; if quote ≠ ETH, `bridgeKey` is ETH/quote (swap into quote, out to ETH after).
    function flashPlayQuoted(
        PoolKey calldata key,
        bool quoteIsCurrency0,
        uint256 boostedSize,
        PoolKey calldata bridgeKey,
        bytes calldata hookData
    ) external payable returns (uint256 cost);
}

interface IPoolSwapTest {
    struct TestSettings {
        bool takeClaims;
        bool settleUsingBurn;
    }

    function swap(
        PoolKey memory key,
        IPoolManager.SwapParams memory params,
        TestSettings memory testSettings,
        bytes memory hookData
    ) external payable returns (BalanceDelta delta);
}

interface IPoolDonateTest {
    function donate(PoolKey memory key, uint256 amount0, uint256 amount1, bytes memory hookData)
        external
        payable
        returns (BalanceDelta delta);
}

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}

/// @title JackpotSprayBatch
/// @notice One-tx multi-target spray for holdsum.lol.
///         Flash flow (liquid ETH in/out):
///           ETH → (optional) swap into quote via bridge → flash quote→mint→quote → settle ETH
///         - flash: no token approve — send ETH once, batch flashPlay / flashPlayQuoted
///         - donate: send ETH once, buy then donate per mint
///         - dump: ONE max-approve of each token, then sprayDump
/// @dev Flash router refunds unused stake to this contract; we refund the user at the end.
contract JackpotSprayBatch {
    using CurrencyLibrary for Currency;

    IJackpotFlashPlayRouter public immutable flashRouter;
    IPoolSwapTest public immutable swapRouter;
    IPoolDonateTest public immutable donateRouter;

    error LengthMismatch();
    error EmptySpray();
    error NativePoolRequired();
    error BadBoost();
    error BadStake();
    error TransferFailed();
    error InsufficientValue();

    event SprayFlash(address indexed player, uint256 targets, uint256 ethSpent, uint256 ethRefunded);
    event SprayDonate(address indexed player, uint256 targets, uint256 ethSpent, uint256 ethRefunded);
    event SprayDump(address indexed player, uint256 targets);
    event TargetFailed(address indexed player, uint256 indexed index, bytes reason);

    constructor(address flashRouter_, address swapRouter_, address donateRouter_) {
        flashRouter = IJackpotFlashPlayRouter(flashRouter_);
        swapRouter = IPoolSwapTest(swapRouter_);
        donateRouter = IPoolDonateTest(donateRouter_);
    }

    receive() external payable {}

    /// @notice Multi flash in+out. Equal or custom stakes; `boostedSize[i]` scored per target.
    /// @param keys ETH-native Jackpot pools (currency0 = address(0))
    /// @param stakes ETH stake (max cost) per target
    /// @param boostedSizes Flash notional per target (must be > stake typically)
    /// @param beneficiary Scored player (usually msg.sender). Encoded as 20-byte hookData.
    function sprayFlash(
        PoolKey[] calldata keys,
        uint256[] calldata stakes,
        uint256[] calldata boostedSizes,
        address beneficiary
    ) external payable returns (uint256 ethSpent, uint256 ethRefunded) {
        uint256 n = keys.length;
        if (n == 0) revert EmptySpray();
        if (stakes.length != n || boostedSizes.length != n) revert LengthMismatch();

        uint256 need;
        for (uint256 i; i < n; i++) {
            need += stakes[i];
        }
        if (msg.value < need) revert InsufficientValue();

        address player = beneficiary == address(0) ? msg.sender : beneficiary;
        bytes memory hookData = abi.encodePacked(player);
        uint256 before = address(this).balance - msg.value;

        for (uint256 i; i < n; i++) {
            _flashOne(keys[i], stakes[i], boostedSizes[i], hookData, i);
        }

        (ethSpent, ethRefunded) = _settleEth(msg.sender, msg.value, before);
        emit SprayFlash(msg.sender, n, ethSpent, ethRefunded);
    }

    /// @notice Equal-stake convenience: splits `msg.value` across all keys with same boost multiplier.
    function sprayFlashEqual(PoolKey[] calldata keys, uint256 boostX, address beneficiary)
        external
        payable
        returns (uint256 ethSpent, uint256 ethRefunded)
    {
        uint256 n = keys.length;
        if (n == 0) revert EmptySpray();
        if (boostX == 0 || boostX > 100) revert BadBoost();
        uint256 stake = msg.value / n;
        if (stake == 0) revert BadStake();

        uint256[] memory stakes = new uint256[](n);
        uint256[] memory boosts = new uint256[](n);
        for (uint256 i; i < n; i++) {
            stakes[i] = stake;
            boosts[i] = stake * boostX;
        }
        address player = beneficiary == address(0) ? msg.sender : beneficiary;
        bytes memory hookData = abi.encodePacked(player);
        uint256 before = address(this).balance - msg.value;

        for (uint256 i; i < n; i++) {
            _flashOne(keys[i], stakes[i], boosts[i], hookData, i);
        }

        (ethSpent, ethRefunded) = _settleEth(msg.sender, msg.value, before);
        emit SprayFlash(msg.sender, n, ethSpent, ethRefunded);
    }

    function _flashOne(
        PoolKey calldata key,
        uint256 stakeAmt,
        uint256 boosted,
        bytes memory hookData,
        uint256 index
    ) internal {
        if (!key.currency0.isAddressZero()) {
            emit TargetFailed(msg.sender, index, abi.encodeWithSignature("Error(string)", "NativePoolRequired"));
            return;
        }
        if (stakeAmt == 0 || boosted == 0) {
            emit TargetFailed(msg.sender, index, abi.encodeWithSignature("Error(string)", "BadStake"));
            return;
        }
        try flashRouter.flashPlay{value: stakeAmt}(key, boosted, hookData) {}
        catch (bytes memory reason) {
            emit TargetFailed(msg.sender, index, reason);
        }
    }

    /// @notice Multi-hop flash: any Jackpot pool. ETH in → (bridge into quote) → flash in/out → ETH out.
    /// @param keys Target pools (ETH/mint or quote/mint).
    /// @param quoteIsC0 Whether flash funding side is currency0 of keys[i].
    /// @param bridges ETH/quote bridges when quote ≠ ETH; ignored (pass key) when quote is ETH.
    /// @param stakes Max ETH cost per target.
    /// @param boostedSizes Flash size in *quote* units of each key.
    function sprayFlashRouted(
        PoolKey[] calldata keys,
        bool[] calldata quoteIsC0,
        PoolKey[] calldata bridges,
        uint256[] calldata stakes,
        uint256[] calldata boostedSizes,
        address beneficiary
    ) external payable returns (uint256 ethSpent, uint256 ethRefunded) {
        uint256 n = keys.length;
        if (n == 0) revert EmptySpray();
        if (quoteIsC0.length != n || bridges.length != n || stakes.length != n || boostedSizes.length != n) {
            revert LengthMismatch();
        }

        uint256 need;
        for (uint256 i; i < n; i++) {
            need += stakes[i];
        }
        if (msg.value < need) revert InsufficientValue();

        address player = beneficiary == address(0) ? msg.sender : beneficiary;
        bytes memory hookData = abi.encodePacked(player);
        uint256 before = address(this).balance - msg.value;

        for (uint256 i; i < n; i++) {
            _flashOneRouted(keys[i], quoteIsC0[i], bridges[i], stakes[i], boostedSizes[i], hookData, i);
        }

        (ethSpent, ethRefunded) = _settleEth(msg.sender, msg.value, before);
        emit SprayFlash(msg.sender, n, ethSpent, ethRefunded);
    }

    function _flashOneRouted(
        PoolKey calldata key,
        bool quoteIsC0,
        PoolKey calldata bridge,
        uint256 stakeAmt,
        uint256 boosted,
        bytes memory hookData,
        uint256 index
    ) internal {
        if (stakeAmt == 0 || boosted == 0) {
            emit TargetFailed(msg.sender, index, abi.encodeWithSignature("Error(string)", "BadStake"));
            return;
        }
        // Native ETH quote path (currency0 = ETH, quote is c0)
        if (key.currency0.isAddressZero() && quoteIsC0) {
            try flashRouter.flashPlay{value: stakeAmt}(key, boosted, hookData) {}
            catch (bytes memory reason) {
                emit TargetFailed(msg.sender, index, reason);
            }
            return;
        }
        // Multi-hop: ETH → quote (bridge) → flash quote↔mint → pay ETH
        try flashRouter.flashPlayQuoted{value: stakeAmt}(key, quoteIsC0, boosted, bridge, hookData) {}
        catch (bytes memory reason) {
            emit TargetFailed(msg.sender, index, reason);
        }
    }

    function _settleEth(address to, uint256 valueIn, uint256 before)
        internal
        returns (uint256 ethSpent, uint256 ethRefunded)
    {
        uint256 bal = address(this).balance;
        ethRefunded = bal > before ? bal - before : 0;
        ethSpent = valueIn > ethRefunded ? valueIn - ethRefunded : 0;
        if (ethRefunded > 0) _refundEth(to, ethRefunded);
    }

    /// @notice One ETH payment: for each key, buy token with `stakes[i]` ETH then donate ~bps of received.
    /// @param donateBps out of 10_000 (e.g. 9000 = 90%)
    function sprayDonate(
        PoolKey[] calldata keys,
        uint256[] calldata stakes,
        uint16 donateBps,
        address beneficiary
    ) external payable returns (uint256 ethSpent, uint256 ethRefunded) {
        uint256 n = keys.length;
        if (n == 0) revert EmptySpray();
        if (stakes.length != n) revert LengthMismatch();
        if (donateBps == 0 || donateBps > 10_000) revert BadBoost();

        uint256 need;
        for (uint256 i; i < n; i++) {
            need += stakes[i];
        }
        if (msg.value < need) revert InsufficientValue();

        address player = beneficiary == address(0) ? msg.sender : beneficiary;
        bytes memory hookData = abi.encodePacked(player);
        uint256 before = address(this).balance - msg.value;

        for (uint256 i; i < n; i++) {
            _donateOne(keys[i], stakes[i], donateBps, hookData, i);
        }

        _returnTokens(keys, msg.sender);

        uint256 bal = address(this).balance;
        ethRefunded = bal > before ? bal - before : 0;
        ethSpent = msg.value > ethRefunded ? msg.value - ethRefunded : 0;
        if (ethRefunded > 0) _refundEth(msg.sender, ethRefunded);
        emit SprayDonate(msg.sender, n, ethSpent, ethRefunded);
    }

    /// @notice Dump tokens → ETH. User must have approved this contract once (max) per token.
    function sprayDump(PoolKey[] calldata keys, uint256[] calldata amounts, address beneficiary) external {
        uint256 n = keys.length;
        if (n == 0) revert EmptySpray();
        if (amounts.length != n) revert LengthMismatch();

        address player = beneficiary == address(0) ? msg.sender : beneficiary;
        bytes memory hookData = abi.encodePacked(player);

        for (uint256 i; i < n; i++) {
            _dumpOne(keys[i], amounts[i], hookData, i);
        }

        _returnTokens(keys, msg.sender);
        uint256 ethBal = address(this).balance;
        if (ethBal > 0) _refundEth(msg.sender, ethBal);
        emit SprayDump(msg.sender, n);
    }

    function _donateOne(
        PoolKey calldata key,
        uint256 stake,
        uint16 donateBps,
        bytes memory hookData,
        uint256 index
    ) internal {
        if (!key.currency0.isAddressZero()) {
            emit TargetFailed(msg.sender, index, abi.encodeWithSignature("Error(string)", "NativePoolRequired"));
            return;
        }
        if (stake == 0) return;

        address token = Currency.unwrap(key.currency1);
        uint256 balBefore = IERC20Minimal(token).balanceOf(address(this));

        try swapRouter.swap{value: stake}(
            key,
            IPoolManager.SwapParams({
                zeroForOne: true,
                amountSpecified: -int256(stake),
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            IPoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            hookData
        ) {
            uint256 got = IERC20Minimal(token).balanceOf(address(this)) - balBefore;
            uint256 don = (got * uint256(donateBps)) / 10_000;
            if (don == 0) return;
            IERC20Minimal(token).approve(address(donateRouter), don);
            try donateRouter.donate(key, 0, don, hookData) {}
            catch (bytes memory reason) {
                emit TargetFailed(msg.sender, index, reason);
            }
        } catch (bytes memory reason) {
            emit TargetFailed(msg.sender, index, reason);
        }
    }

    function _dumpOne(PoolKey calldata key, uint256 amount, bytes memory hookData, uint256 index) internal {
        if (!key.currency0.isAddressZero()) {
            emit TargetFailed(msg.sender, index, abi.encodeWithSignature("Error(string)", "NativePoolRequired"));
            return;
        }
        if (amount == 0) return;

        address token = Currency.unwrap(key.currency1);
        if (!IERC20Minimal(token).transferFrom(msg.sender, address(this), amount)) {
            emit TargetFailed(msg.sender, index, abi.encodeWithSignature("Error(string)", "TransferFailed"));
            return;
        }
        IERC20Minimal(token).approve(address(swapRouter), amount);
        try swapRouter.swap(
            key,
            IPoolManager.SwapParams({
                zeroForOne: false,
                amountSpecified: -int256(amount),
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            IPoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            hookData
        ) {}
        catch (bytes memory reason) {
            uint256 left = IERC20Minimal(token).balanceOf(address(this));
            if (left > 0) IERC20Minimal(token).transfer(msg.sender, left);
            emit TargetFailed(msg.sender, index, reason);
        }
    }

    function _returnTokens(PoolKey[] calldata keys, address to) internal {
        uint256 n = keys.length;
        for (uint256 i; i < n; i++) {
            address token = Currency.unwrap(keys[i].currency1);
            uint256 left = IERC20Minimal(token).balanceOf(address(this));
            if (left > 0) IERC20Minimal(token).transfer(to, left);
        }
    }

    function _refundEth(address to, uint256 amount) internal {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
