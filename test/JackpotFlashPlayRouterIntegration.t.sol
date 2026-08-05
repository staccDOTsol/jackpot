// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {JackpotHook} from "../src/JackpotHook.sol";
import {JackpotFlashPlayRouter} from "../src/JackpotFlashPlayRouter.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";
import {BurnableMockERC20} from "./utils/BurnableMockERC20.sol";

contract JackpotFlashPlayRouterIntegrationTest is Deployers {
    using CurrencyLibrary for Currency;

    JackpotHook internal hook;
    JackpotFlashPlayRouter internal flashRouter;
    address internal alice = makeAddr("alice");

    uint24 internal constant HOOK_FEE = 10_000; // 1%
    uint64 internal constant DURATION = 1 hours;
    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    PoolKey internal mintQuoteKey; // currency0=quote ERC20, currency1=mint
    PoolKey internal ethQuoteBridge; // currency0=ETH, currency1=quote

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        BurnableMockERC20 burnToken = new BurnableMockERC20();
        bytes memory args =
            abi.encode(manager, HOOK_FEE, DURATION, burnToken, IBurnRouter(address(0xB0B)), address(this), address(0));
        (, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        hook = new JackpotHook{salt: salt}(
            manager, HOOK_FEE, DURATION, address(burnToken), IBurnRouter(address(0xB0B)), address(this)
        , address(0));

        // ETH / mint (native flash path)
        nativeKey = PoolKey(CurrencyLibrary.ADDRESS_ZERO, currency1, 0, 60, IHooks(address(hook)));
        hook.poolCreatorFactory().initializePool(nativeKey, SQRT_PRICE_1_1);
        vm.deal(address(this), 1_000 ether);
        modifyLiquidityRouter.modifyLiquidity{value: 200 ether}(
            nativeKey, IPoolManager.ModifyLiquidityParams(-600, 600, 5e21, 0), ZERO_BYTES
        );

        // quote ERC20 / mint — non-ETH venue
        // currency0 < currency1 by address; Deployers sets currency0, currency1 ordered
        mintQuoteKey = PoolKey(currency0, currency1, 0, 60, IHooks(address(hook)));
        hook.poolCreatorFactory().initializePool(mintQuoteKey, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(
            mintQuoteKey, IPoolManager.ModifyLiquidityParams(-600, 600, 5e21, 0), ZERO_BYTES
        );

        // ETH / quote bridge (swap into quote, then out after flash)
        ethQuoteBridge = PoolKey(CurrencyLibrary.ADDRESS_ZERO, currency0, 0, 60, IHooks(address(hook)));
        hook.poolCreatorFactory().initializePool(ethQuoteBridge, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity{value: 200 ether}(
            ethQuoteBridge, IPoolManager.ModifyLiquidityParams(-600, 600, 5e21, 0), ZERO_BYTES
        );

        flashRouter = new JackpotFlashPlayRouter(manager);
    }

    function testFlashPlaySetsBothRecordsAtBoostedSizeForTinyCost() public {
        uint256 boosted = 1 ether;
        uint256 stake = 0.05 ether; // ~2x fees + impact headroom
        vm.deal(alice, stake);

        vm.prank(alice);
        uint256 cost = flashRouter.flashPlay{value: stake}(nativeKey, boosted, abi.encodePacked(alice));

        (,,, address ethLeader, uint256 ethRecord) = hook.swapGames(address(0));
        (,,, address tokenLeader, uint256 tokenRecord) = hook.swapGames(Currency.unwrap(currency1));

        assertEq(ethLeader, alice, "eth game leader");
        assertEq(tokenLeader, alice, "token game leader");
        assertEq(ethRecord, boosted, "eth record equals boosted size");
        assertGt(tokenRecord, 0, "token record set");
        // cost is fees + impact only: far below the boosted size, refund returned
        assertLt(cost, boosted / 40, "cost under 2.5% of boosted size");
        assertEq(alice.balance, stake - cost, "refund arrived");
    }

    function testFlashPlayRevertsWhenStakeCannotCoverCost() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(JackpotFlashPlayRouter.CostExceedsStake.selector);
        flashRouter.flashPlay{value: 1 wei}(nativeKey, 1 ether, abi.encodePacked(alice));
    }

    function testFlashPlayRequiresNativePool() public {
        PoolKey memory erc20Key = PoolKey(currency0, currency1, 0, 60, IHooks(address(hook)));
        vm.expectRevert(JackpotFlashPlayRouter.NativeCurrencyRequired.selector);
        flashRouter.flashPlay{value: 1 ether}(erc20Key, 1 ether, abi.encodePacked(alice));
    }

    function testFlashPlayBeatingOwnRecordExtendsGame() public {
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        flashRouter.flashPlay{value: 0.2 ether}(nativeKey, 1 ether, abi.encodePacked(alice));
        (, uint64 deadline1,,, uint256 record1) = hook.swapGames(address(0));

        vm.warp(block.timestamp + 10 minutes);
        flashRouter.flashPlay{value: 0.2 ether}(nativeKey, 2 ether, abi.encodePacked(alice));
        vm.stopPrank();

        (, uint64 deadline2,,, uint256 record2) = hook.swapGames(address(0));
        assertEq(record1, 1 ether);
        assertEq(record2, 2 ether);
        assertGt(deadline2, deadline1, "new record resets timer");
    }

    /// @dev Non-ETH venue: swap into quote via ETH/quote bridge, flash quote→mint→quote, settle ETH.
    function testFlashPlayQuotedViaBridge() public {
        uint256 boosted = 1 ether; // quote units
        uint256 stake = 0.2 ether; // ETH max cost
        vm.deal(alice, stake);

        // quote is currency0 of mintQuoteKey
        vm.prank(alice);
        uint256 ethCost = flashRouter.flashPlayQuoted{value: stake}(
            mintQuoteKey, true, boosted, ethQuoteBridge, abi.encodePacked(alice)
        );

        (,,, address mintLeader, uint256 mintRecord) = hook.swapGames(Currency.unwrap(currency1));
        (,,, address quoteLeader, uint256 quoteRecord) = hook.swapGames(Currency.unwrap(currency0));

        assertEq(mintLeader, alice, "mint game leader");
        assertEq(quoteLeader, alice, "quote game leader");
        assertEq(quoteRecord, boosted, "quote record = boosted size");
        assertGt(mintRecord, 0, "mint record set");
        assertGt(ethCost, 0, "paid some ETH via bridge");
        assertLt(ethCost, stake, "under stake");
        assertEq(alice.balance, stake - ethCost, "ETH refund");
    }

    function testFlashPlayQuotedRevertsBadBridge() public {
        vm.deal(alice, 1 ether);
        // bridge currency1 != quote
        PoolKey memory badBridge = PoolKey(CurrencyLibrary.ADDRESS_ZERO, currency1, 0, 60, IHooks(address(hook)));
        vm.prank(alice);
        vm.expectRevert(JackpotFlashPlayRouter.InvalidBridge.selector);
        flashRouter.flashPlayQuoted{value: 0.1 ether}(
            mintQuoteKey, true, 1 ether, badBridge, abi.encodePacked(alice)
        );
    }
}
