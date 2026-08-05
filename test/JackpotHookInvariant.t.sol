// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {JackpotHook} from "../src/JackpotHook.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {toBalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";
import {MockPoolManager} from "./utils/MockPoolManager.sol";
import {PoolCreatorFactory} from "../src/PoolCreatorFactory.sol";
import {BurnableMockERC20} from "./utils/BurnableMockERC20.sol";

contract JackpotHandler is Test {
    JackpotHook public immutable hook;
    IPoolManager public immutable manager;
    BurnableMockERC20 public immutable token0;
    BurnableMockERC20 public immutable token1;
    PoolKey internal key;

    address[3] internal players = [address(0xA11CE), address(0xB0B), address(0xCA401)];
    uint256 public totalFees0;
    uint256 public totalFees1;
    uint256 public totalBurned1;

    constructor(JackpotHook hook_, IPoolManager manager_, BurnableMockERC20 token0_, BurnableMockERC20 token1_) {
        hook = hook_;
        manager = manager_;
        token0 = token0_;
        token1 = token1_;
        key = PoolKey({
            currency0: Currency.wrap(address(token0_)),
            currency1: Currency.wrap(address(token1_)),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(address(hook_))
        });
    }

    function actor(uint256 index) public view returns (address) {
        return players[index % players.length];
    }

    function swap(uint96 raw0, uint96 raw1, uint8 mode, uint8 actorSeed) external {
        int128 amount0 = int128(uint128(bound(uint256(raw0), 1, 1e24)));
        int128 amount1 = int128(uint128(bound(uint256(raw1), 1, 1e24)));
        address player = actor(actorSeed);
        bool zeroForOne;
        int256 specified;
        uint256 fee;

        mode %= 4;
        if (mode == 0) {
            zeroForOne = true;
            specified = -1;
            fee = uint256(uint128(amount1)) * hook.hookFee() / 1_000_000;
            token1.mint(address(manager), fee);
            totalFees1 += fee;
            amount0 = -amount0;
        } else if (mode == 1) {
            zeroForOne = true;
            specified = 1;
            fee = uint256(uint128(amount0)) * hook.hookFee() / 1_000_000;
            token0.mint(address(manager), fee);
            totalFees0 += fee;
            amount0 = -amount0;
        } else if (mode == 2) {
            zeroForOne = false;
            specified = -1;
            fee = uint256(uint128(amount0)) * hook.hookFee() / 1_000_000;
            token0.mint(address(manager), fee);
            totalFees0 += fee;
            amount1 = -amount1;
        } else {
            zeroForOne = false;
            specified = 1;
            fee = uint256(uint128(amount1)) * hook.hookFee() / 1_000_000;
            token1.mint(address(manager), fee);
            totalFees1 += fee;
            amount1 = -amount1;
        }

        vm.prank(address(manager));
        hook.afterSwap(
            player,
            key,
            IPoolManager.SwapParams({zeroForOne: zeroForOne, amountSpecified: specified, sqrtPriceLimitX96: 1}),
            toBalanceDelta(amount0, amount1),
            abi.encodePacked(player)
        );
    }

    function donate(uint96 raw0, uint96 raw1, uint8 actorSeed) external {
        uint256 amount0 = bound(uint256(raw0), 0, 1e24);
        uint256 amount1 = bound(uint256(raw1), 0, 1e24);
        address player = actor(actorSeed);
        vm.prank(address(manager));
        hook.afterDonate(player, key, amount0, amount1, abi.encodePacked(player));
    }

    function advanceTime(uint32 rawSeconds) external {
        vm.warp(block.timestamp + bound(uint256(rawSeconds), 0, 2 hours));
    }

    function settle(uint8 gameSeed, uint8 currencySeed) external {
        address currency = currencySeed % 2 == 0 ? address(token0) : address(token1);
        if (gameSeed % 2 == 0) {
            try hook.settleSwap(currency) {} catch {}
        } else {
            try hook.settleDonation(currency) {} catch {}
        }
    }

    function burnToken1Fees() external {
        uint256 supplyBefore = token1.totalSupply();
        vm.prank(players[0]);
        try hook.burnProtocolFees(address(token1), 0, 0, "") {} catch {}
        totalBurned1 += supplyBefore - token1.totalSupply();
    }
}

contract JackpotHookInvariantTest is StdInvariant, Test {
    IPoolManager internal manager;
    JackpotHook internal hook;
    BurnableMockERC20 internal token0;
    BurnableMockERC20 internal token1;
    JackpotHandler internal handler;

    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;
    IBurnRouter internal constant BURN_ROUTER = IBurnRouter(address(0xB008));

    function setUp() public {
        manager = IPoolManager(address(new MockPoolManager()));
        BurnableMockERC20 a = new BurnableMockERC20();
        BurnableMockERC20 b = new BurnableMockERC20();
        (token0, token1) = address(a) < address(b) ? (a, b) : (b, a);
        bytes memory args =
            abi.encode(manager, uint24(10_000), uint64(1 hours), address(token1), BURN_ROUTER, address(0xA11CE), address(0));
        (, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        hook = new JackpotHook{salt: salt}(manager, 10_000, 1 hours, address(token1), BURN_ROUTER, address(0xA11CE), address(0));
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        PoolCreatorFactory creatorFactory = hook.poolCreatorFactory();
        vm.prank(address(0xA11CE));
        creatorFactory.initializePool(key, 1 << 96);
        handler = new JackpotHandler(hook, manager, token0, token1);

        bytes4[] memory selectors = new bytes4[](5);
        selectors[0] = JackpotHandler.swap.selector;
        selectors[1] = JackpotHandler.donate.selector;
        selectors[2] = JackpotHandler.advanceTime.selector;
        selectors[3] = JackpotHandler.settle.selector;
        selectors[4] = JackpotHandler.burnToken1Fees.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariantEveryTokenIsFullySolvent() public view {
        _assertSolvent(token0);
        _assertSolvent(token1);
    }

    function invariantFeeUnitsAreNeverCreatedOrDestroyed() public view {
        assertEq(_totalHeld(token0), handler.totalFees0());
        assertEq(_totalHeld(token1) + handler.totalBurned1(), handler.totalFees1());
        assertEq(_totalHeld(token0), token0.totalSupply());
        assertEq(_totalHeld(token1), token1.totalSupply());
    }

    function invariantCurrentRecordsEqualLargestSinglePlayerAttempt() public view {
        _assertSwapRecord(address(token0));
        _assertSwapRecord(address(token1));
        _assertDonationRecord(address(token0));
        _assertDonationRecord(address(token1));
    }

    function invariantEmptyLeaderMeansEmptyRecordAndDeadline() public view {
        _assertGameShape(true, address(token0));
        _assertGameShape(true, address(token1));
        _assertGameShape(false, address(token0));
        _assertGameShape(false, address(token1));
    }

    function _assertSolvent(BurnableMockERC20 token) internal view {
        address currency = address(token);
        (,, uint256 swapUnassigned,,) = hook.swapGames(currency);
        (,, uint256 donationUnassigned,,) = hook.donationGames(currency);
        uint256 id = uint160(currency);
        assertEq(token.balanceOf(address(hook)), hook.protocolFees(currency));
        assertEq(manager.balanceOf(address(hook), id), swapUnassigned + donationUnassigned);
        assertEq(token.balanceOf(address(manager)), MockPoolManager(address(manager)).totalSupply(id));
    }

    function _totalHeld(BurnableMockERC20 token) internal view returns (uint256 total) {
        total = token.balanceOf(address(hook));
        total += token.balanceOf(address(manager));
    }

    function _assertSwapRecord(address currency) internal view {
        (uint64 round,,, address leader, uint256 record) = hook.swapGames(currency);
        uint256 maxAttempt;
        for (uint256 i; i < 3; ++i) {
            uint256 attempt = hook.largestSwaps(currency, round, handler.actor(i));
            if (attempt > maxAttempt) maxAttempt = attempt;
        }
        assertEq(record, maxAttempt);
        if (record != 0) assertEq(hook.largestSwaps(currency, round, leader), record);
    }

    function _assertDonationRecord(address currency) internal view {
        (uint64 round,,, address leader, uint256 record) = hook.donationGames(currency);
        uint256 maxAttempt;
        for (uint256 i; i < 3; ++i) {
            uint256 attempt = hook.largestDonations(currency, round, handler.actor(i));
            if (attempt > maxAttempt) maxAttempt = attempt;
        }
        assertEq(record, maxAttempt);
        if (record != 0) assertEq(hook.largestDonations(currency, round, leader), record);
    }

    function _assertGameShape(bool isSwap, address currency) internal view {
        uint64 deadline;
        address leader;
        uint256 record;
        if (isSwap) (,, deadline, leader, record) = _gameParts(true, currency);
        else (,, deadline, leader, record) = _gameParts(false, currency);
        if (leader == address(0)) {
            assertEq(record, 0);
            assertEq(deadline, 0);
        } else {
            assertGt(record, 0);
            assertGt(deadline, 0);
        }
    }

    function _gameParts(bool isSwap, address currency)
        internal
        view
        returns (uint64 round, uint256 unassigned, uint64 deadline, address leader, uint256 record)
    {
        if (isSwap) {
            (round, deadline, unassigned, leader, record) = hook.swapGames(currency);
        } else {
            (round, deadline, unassigned, leader, record) = hook.donationGames(currency);
        }
    }
}
