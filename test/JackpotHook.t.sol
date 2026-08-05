// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {JackpotHook} from "../src/JackpotHook.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta, toBalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {TestERC20} from "@uniswap/v4-core/src/test/TestERC20.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";
import {IInitializerHook} from "../src/interfaces/IInitializerHook.sol";
import {MockPoolManager} from "./utils/MockPoolManager.sol";

contract JackpotHookTest is Test {
    IPoolManager internal manager;
    JackpotHook internal hook;
    TestERC20 internal token0;
    TestERC20 internal token1;
    TestERC20 internal token2;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal donor = makeAddr("donor");

    uint24 internal constant FEE = 10_000; // 1%
    uint64 internal constant DURATION = 1 hours;
    address internal constant BURN_TOKEN = address(0xB007);
    IBurnRouter internal constant BURN_ROUTER = IBurnRouter(address(0xB008));
    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    function setUp() public {
        manager = IPoolManager(address(new MockPoolManager()));
        bytes memory args = abi.encode(manager, FEE, DURATION, BURN_TOKEN, BURN_ROUTER, address(this), address(0));
        (address expected, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        hook = new JackpotHook{salt: salt}(manager, FEE, DURATION, BURN_TOKEN, BURN_ROUTER, address(this), address(0));
        assertEq(address(hook), expected);
        TestERC20 a = new TestERC20(0);
        TestERC20 b = new TestERC20(0);
        TestERC20 c = new TestERC20(0);
        if (address(a) > address(b)) (a, b) = (b, a);
        if (address(b) > address(c)) (b, c) = (c, b);
        if (address(a) > address(b)) (a, b) = (b, a);
        (token0, token1, token2) = (a, b, c);
        hook.poolCreatorFactory().initializePool(_key(token0, token1), 1 << 96);
        hook.poolCreatorFactory().initializePool(_key(token0, token2), 1 << 96);
    }

    function testUniqueMintSwapGamesAggregateAcrossEveryPoolSide() public {
        _swap(token0, token1, alice, 1_000, 2_000);
        _swap(token0, token2, bob, 3_000, 9_000);

        (,,, address token0Leader, uint256 token0Record) = hook.swapGames(address(token0));
        (,,, address token1Leader, uint256 token1Record) = hook.swapGames(address(token1));
        (,,, address token2Leader, uint256 token2Record) = hook.swapGames(address(token2));
        assertEq(token0Leader, bob);
        assertEq(token0Record, 3_000);
        assertEq(token1Leader, alice);
        assertEq(token1Record, 2_000);
        assertEq(token2Leader, bob);
        assertEq(token2Record, 9_000);
    }

    function testUniqueMintDonationGamesAggregateAcrossEveryPoolSide() public {
        _donate(token0, token1, alice, 500, 700);
        _donate(token0, token2, bob, 600, 400);

        (,,, address token0Leader, uint256 token0Record) = hook.donationGames(address(token0));
        (,,, address token1Leader, uint256 token1Record) = hook.donationGames(address(token1));
        (,,, address token2Leader, uint256 token2Record) = hook.donationGames(address(token2));
        assertEq(token0Leader, bob);
        assertEq(token0Record, 600);
        assertEq(token1Leader, alice);
        assertEq(token1Record, 700);
        assertEq(token2Leader, bob);
        assertEq(token2Record, 400);
    }

    function testSwapAndDonationTimersAreIndependentPerMint() public {
        _swap(token0, token1, alice, 1_000, 2_000);
        (, uint64 swapDeadline,,,) = hook.swapGames(address(token0));

        vm.warp(block.timestamp + 30 minutes);
        _donate(token0, token2, donor, 2_000, 1);
        (, uint64 unchangedSwapDeadline,,,) = hook.swapGames(address(token0));
        (, uint64 donationDeadline,,,) = hook.donationGames(address(token0));

        assertEq(unchangedSwapDeadline, swapDeadline);
        assertEq(donationDeadline, block.timestamp + DURATION);
        assertGt(donationDeadline, swapDeadline);
    }

    function testLargestSingleSwapWinsNotCumulativeVolume() public {
        _swap(token0, token1, alice, 1_000, 2_000);
        _swap(token0, token1, bob, 600, 500);
        _swap(token0, token1, bob, 600, 500);
        (,,, address leader, uint256 record) = hook.swapGames(address(token0));
        assertEq(leader, alice);
        assertEq(record, 1_000);

        _swap(token0, token1, bob, 1_001, 500);
        (,,, leader, record) = hook.swapGames(address(token0));
        assertEq(leader, bob);
        assertEq(record, 1_001);
    }

    function testEachIndependentWinnerBecomesItsGameFeeReceiver() public {
        _swap(token0, token1, alice, 10_000, 20_000); // token1 fee = 200
        uint256 token1Id = uint160(address(token1));
        assertEq(manager.balanceOf(address(this), token1Id), 40);
        assertEq(manager.balanceOf(address(hook), token1Id), 140);

        // Late donation so its timer ends after the swap round
        vm.warp(block.timestamp + DURATION - 1);
        _donate(token0, token1, donor, 0, 100);

        // Swap round ends first (deadline was t0+DURATION)
        vm.warp(block.timestamp + 1);
        hook.settleSwap(address(token1));
        assertEq(hook.swapReceivers(address(token1)), alice);
        assertEq(manager.balanceOf(alice, token1Id), 70);
        assertEq(manager.balanceOf(donor, token1Id), 0);

        // Donation still live (started ~t0+DURATION-1, needs ~t0+2*DURATION-1)
        vm.expectRevert(JackpotHook.RoundActive.selector);
        hook.settleDonation(address(token1));
        vm.warp(block.timestamp + DURATION);
        hook.settleDonation(address(token1));
        assertEq(hook.donationReceivers(address(token1)), donor);
        assertEq(manager.balanceOf(donor, token1Id), 70);
        assertEq(manager.balanceOf(address(hook), token1Id), 0);

        _swap(token0, token1, bob, 5_000, 10_000); // token1 fee = 100
        assertEq(manager.balanceOf(address(this), token1Id), 60); // creator: 40 + 20
        assertEq(manager.balanceOf(alice, token1Id), 105); // incumbent swap receiver: 70 + 35
        assertEq(manager.balanceOf(donor, token1Id), 105); // incumbent donation receiver: 70 + 35
    }

    function testEachMinigameBarResetsAfterItsOwnRound() public {
        _swap(token0, token1, alice, 1_000, 2_000);
        _donate(token0, token1, donor, 500, 700);
        vm.warp(block.timestamp + DURATION);
        hook.settleSwap(address(token0));

        (uint64 swapRound, uint64 swapDeadline,, address swapLeader, uint256 swapRecord) =
            hook.swapGames(address(token0));
        assertEq(swapRound, 2);
        assertEq(swapDeadline, 0);
        assertEq(swapLeader, address(0));
        assertEq(swapRecord, 0);
    }

    function testRejectsNonZeroLPFee() public {
        PoolKey memory key = _key(token0, token1);
        key.fee = 1;
        vm.prank(address(manager));
        vm.expectRevert(JackpotHook.PoolMustHaveZeroLPFee.selector);
        hook.beforeInitialize(address(this), key, 1 << 96);
    }

    function testSupportsInitializerHookInterface() public view {
        // Uniswap MigratorParams.validateHook checks ERC-165 + authorized()
        assertTrue(hook.supportsInterface(type(IInitializerHook).interfaceId));
        assertTrue(hook.supportsInterface(0x01ffc9a7));
        assertEq(hook.authorized(), address(0)); // factory-only in unit tests
    }


    function _swap(TestERC20 a, TestERC20 b, address player, int128 amount0, int128 amount1) internal {
        PoolKey memory key = _key(a, b);
        IPoolManager.SwapParams memory params =
            IPoolManager.SwapParams({zeroForOne: true, amountSpecified: -amount0, sqrtPriceLimitX96: 1});
        BalanceDelta delta = toBalanceDelta(-amount0, amount1);
        b.mint(address(manager), uint256(uint128(amount1)) * FEE / 1_000_000);
        vm.prank(address(manager));
        hook.afterSwap(address(0xCAFE), key, params, delta, abi.encodePacked(player));
    }

    function _donate(TestERC20 a, TestERC20 b, address player, uint256 amount0, uint256 amount1) internal {
        vm.prank(address(manager));
        hook.afterDonate(address(0xCAFE), _key(a, b), amount0, amount1, abi.encodePacked(player));
    }

    function _key(TestERC20 a, TestERC20 b) internal view returns (PoolKey memory) {
        Currency c0 = Currency.wrap(address(a));
        Currency c1 = Currency.wrap(address(b));
        if (address(a) > address(b)) (c0, c1) = (c1, c0);
        return PoolKey({currency0: c0, currency1: c1, fee: 0, tickSpacing: 60, hooks: IHooks(address(hook))});
    }
}
