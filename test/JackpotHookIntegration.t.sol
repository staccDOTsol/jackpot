// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {JackpotHook} from "../src/JackpotHook.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {Pool} from "@uniswap/v4-core/src/libraries/Pool.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TestERC20} from "@uniswap/v4-core/src/test/TestERC20.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";
import {PoolCreatorFactory} from "../src/PoolCreatorFactory.sol";
import {BurnableMockERC20} from "./utils/BurnableMockERC20.sol";

contract MockBurnRouter is IBurnRouter {
    BurnableMockERC20 public immutable output;

    constructor(BurnableMockERC20 output_) {
        output = output_;
    }

    function swapToBurnToken(
        address inputCurrency,
        address burnToken,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes calldata,
        address recipient
    ) external payable returns (uint256 amountOut) {
        require(burnToken == address(output));
        if (inputCurrency == address(0)) require(msg.value == amountIn);
        else require(msg.value == 0);
        amountOut = amountIn * 2;
        require(amountOut >= minAmountOut);
        output.transfer(recipient, amountOut);
    }
}

contract JackpotHookIntegrationTest is Deployers {
    using BalanceDeltaLibrary for BalanceDelta;
    using CurrencyLibrary for Currency;
    using StateLibrary for IPoolManager;

    JackpotHook internal hook;
    BurnableMockERC20 internal burnToken;
    MockBurnRouter internal burnRouter;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    uint24 internal constant HOOK_FEE = 10_000;
    uint64 internal constant DURATION = 1 hours;
    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    function setUp() public {
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        burnToken = new BurnableMockERC20();
        burnRouter = new MockBurnRouter(burnToken);
        burnToken.mint(address(burnRouter), 1e30);
        bytes memory args = abi.encode(manager, HOOK_FEE, DURATION, burnToken, burnRouter, address(this), address(0));
        (, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        hook = new JackpotHook{salt: salt}(manager, HOOK_FEE, DURATION, address(burnToken), burnRouter, address(this), address(0));
        key = PoolKey(currency0, currency1, 0, 60, IHooks(address(hook)));
        hook.poolCreatorFactory().initializePool(key, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(key, LIQUIDITY_PARAMS, ZERO_BYTES);
    }

    function testRealPoolManagerSwapTakesFeeAndBalancesHookDelta() public {
        uint256 exactInput = 1e15;
        BalanceDelta callerDelta = swap(key, true, -int256(exactInput), abi.encodePacked(alice));

        (,,, address leader0, uint256 record0) = hook.swapGames(Currency.unwrap(currency0));
        (,,, address leader1, uint256 record1) = hook.swapGames(Currency.unwrap(currency1));
        uint256 hookBalance = currency1.balanceOf(address(hook));
        uint256 expectedFee = record1 * HOOK_FEE / 1_000_000;
        uint256 currencyId = currency1.toId();

        assertEq(leader0, alice);
        assertEq(leader1, alice);
        assertEq(record0, exactInput);
        assertEq(hookBalance, expectedFee * 10 / 100); // protocol only on hook as ERC20
        assertEq(uint256(uint128(callerDelta.amount1())) + expectedFee, record1);

        (,, uint256 swapUnassigned,,) = hook.swapGames(Currency.unwrap(currency1));
        (,, uint256 donationUnassigned,,) = hook.donationGames(Currency.unwrap(currency1));
        // deploy test is creator + immutable dev (same address) → 15% + 5%
        uint256 creatorAndDev = manager.balanceOf(address(this), currencyId);
        uint256 protocolShare = hook.protocolFees(Currency.unwrap(currency1));
        assertEq(creatorAndDev, expectedFee * 20 / 100);
        assertEq(protocolShare, expectedFee * 10 / 100);
        assertEq(swapUnassigned + donationUnassigned + creatorAndDev + protocolShare, expectedFee);
        assertEq(manager.balanceOf(address(hook), currencyId), swapUnassigned + donationUnassigned);
    }

    function testRealV4DonationRewardsLPsAndOnlyScoresJackpot() public {
        PoolId id = key.toId();
        (uint256 growth0Before, uint256 growth1Before) = manager.getFeeGrowthGlobals(id);
        uint256 hookBalance0Before = currency0.balanceOf(address(hook));
        uint256 hookBalance1Before = currency1.balanceOf(address(hook));

        donateRouter.donate(key, 1_000, 2_000, abi.encodePacked(bob));

        (uint256 growth0After, uint256 growth1After) = manager.getFeeGrowthGlobals(id);
        (,,, address leader0, uint256 record0) = hook.donationGames(Currency.unwrap(currency0));
        (,,, address leader1, uint256 record1) = hook.donationGames(Currency.unwrap(currency1));
        assertGt(growth0After, growth0Before);
        assertGt(growth1After, growth1Before);
        assertEq(leader0, bob);
        assertEq(leader1, bob);
        assertEq(record0, 1_000);
        assertEq(record1, 2_000);
        assertEq(currency0.balanceOf(address(hook)), hookBalance0Before);
        assertEq(currency1.balanceOf(address(hook)), hookBalance1Before);
    }

    function testRealManagerSettlementRotatesERC6909FeeReceivers() public {
        swap(key, true, -int256(1e15), abi.encodePacked(alice));
        (, uint64 swapDeadline,,,) = hook.swapGames(Currency.unwrap(currency1));
        (,,,, uint256 outputAmount) = hook.swapGames(Currency.unwrap(currency1));
        uint256 totalFees = outputAmount * HOOK_FEE / 1_000_000;
        vm.warp(block.timestamp + 30 minutes);
        donateRouter.donate(key, 0, 2_000, abi.encodePacked(bob));
        (, uint64 donationDeadline,,,) = hook.donationGames(Currency.unwrap(currency1));

        vm.warp(swapDeadline);
        hook.settleSwap(Currency.unwrap(currency1));
        // match hook: subtract shares (not totalFees * 70/100) to avoid truncation drift
        uint256 protocolShare = totalFees * 10 / 100;
        uint256 gameShare =
            totalFees - totalFees * 15 / 100 - protocolShare - totalFees * 5 / 100;
        uint256 currencyId = currency1.toId();
        assertEq(hook.swapReceivers(Currency.unwrap(currency1)), alice);
        assertEq(manager.balanceOf(alice, currencyId), gameShare / 2);
        assertEq(manager.balanceOf(bob, currencyId), 0);

        vm.expectRevert(JackpotHook.RoundActive.selector);
        hook.settleDonation(Currency.unwrap(currency1));
        vm.warp(donationDeadline);
        hook.settleDonation(Currency.unwrap(currency1));
        assertEq(hook.donationReceivers(Currency.unwrap(currency1)), bob);
        // donation unassigned only (donate doesn't add swap game fees) — still bootstrap from first swap's donation half
        assertEq(manager.balanceOf(bob, currencyId), gameShare - gameShare / 2);
        assertEq(manager.balanceOf(address(hook), currencyId), 0);
        assertEq(currency1.balanceOf(address(hook)), protocolShare);

        uint256 aliceBefore = manager.balanceOf(alice, currencyId);
        uint256 bobBefore = manager.balanceOf(bob, currencyId);
        swap(key, true, -int256(1e14), abi.encodePacked(bob));
        assertGt(manager.balanceOf(alice, currencyId), aliceBefore);
        assertGt(manager.balanceOf(bob, currencyId), bobBefore);
    }

    function testRealManagerSameMintAggregatesAcrossTwoPools() public {
        Currency currency2 = deployMintAndApproveCurrency();
        Currency shared = currency0;
        (Currency a, Currency b) = shared < currency2 ? (shared, currency2) : (currency2, shared);
        PoolKey memory secondKey = PoolKey(a, b, 0, 60, IHooks(address(hook)));
        PoolCreatorFactory creatorFactory = hook.poolCreatorFactory();
        vm.prank(bob);
        creatorFactory.initializePool(secondKey, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(secondKey, LIQUIDITY_PARAMS, ZERO_BYTES);

        swap(key, true, -int256(1e12), abi.encodePacked(alice));
        bool sharedIs0 = secondKey.currency0 == shared;
        Currency secondPoolFeeCurrency = sharedIs0 ? secondKey.currency1 : secondKey.currency0;
        uint256 creatorCreditBefore = manager.balanceOf(bob, secondPoolFeeCurrency.toId());
        uint256 protocolBefore = hook.protocolFees(Currency.unwrap(secondPoolFeeCurrency));
        swap(secondKey, sharedIs0, -int256(2e12), abi.encodePacked(bob));

        (,,, address leader, uint256 record) = hook.swapGames(Currency.unwrap(shared));
        assertEq(leader, bob);
        assertEq(record, 2e12);
        assertEq(hook.poolCreators(secondKey.toId()), bob);
        uint256 protocolDelta = hook.protocolFees(Currency.unwrap(secondPoolFeeCurrency)) - protocolBefore;
        // creator 15% vs protocol 10% → creator credit = protocol * 15/10 = protocol * 3/2
        assertEq(
            manager.balanceOf(bob, secondPoolFeeCurrency.toId()) - creatorCreditBefore, protocolDelta * 3 / 2
        );
    }

    function testActualPoolInitializationRejectsNonzeroLPFee() public {
        // PoolManager wraps hook reverts with its hook-call context.
        vm.expectRevert();
        initPool(currency0, currency1, IHooks(address(hook)), 500, 10, SQRT_PRICE_1_1);
    }

    function testActualPoolInitializationRejectsMissingCreatorRegistration() public {
        Currency currency2 = deployMintAndApproveCurrency();
        (Currency a, Currency b) = currency0 < currency2 ? (currency0, currency2) : (currency2, currency0);
        PoolKey memory unregistered = PoolKey(a, b, 0, 60, IHooks(address(hook)));
        vm.expectRevert(); // PoolManager wraps PoolCreatorNotRegistered.
        manager.initialize(unregistered, SQRT_PRICE_1_1);
        assertEq(hook.poolCreators(unregistered.toId()), address(0));
    }

    function testDonationWithoutLiquidityRevertCannotChangeLeaderboard() public {
        Currency currency2 = deployMintAndApproveCurrency();
        (Currency a, Currency b) = currency0 < currency2 ? (currency0, currency2) : (currency2, currency0);
        PoolKey memory emptyKey = PoolKey(a, b, 0, 60, IHooks(address(hook)));
        PoolCreatorFactory creatorFactory = hook.poolCreatorFactory();
        vm.prank(bob);
        creatorFactory.initializePool(emptyKey, SQRT_PRICE_1_1);

        vm.expectRevert(Pool.NoLiquidityToReceiveFees.selector);
        donateRouter.donate(emptyKey, 1_000, 2_000, abi.encodePacked(bob));
        (uint64 round,,,,) = hook.donationGames(Currency.unwrap(currency2));
        assertEq(round, 0);
    }

    function testRealManagerNativeFeeCreditsDoNotPushNativeValue() public {
        vm.deal(address(this), 100 ether);
        PoolKey memory ethKey = PoolKey(CurrencyLibrary.ADDRESS_ZERO, currency1, 0, 60, IHooks(address(hook)));
        hook.poolCreatorFactory().initializePool(ethKey, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity{value: 2 ether}(ethKey, LIQUIDITY_PARAMS, ZERO_BYTES);

        // Exact-input token1 -> ETH makes native ETH the unspecified fee currency.
        swap(ethKey, false, -int256(1e15), abi.encodePacked(alice));
        uint256 protocolShare = hook.protocolFees(address(0));
        assertGt(protocolShare, 0);
        (,, uint256 swapUnassigned,,) = hook.swapGames(address(0));
        (,, uint256 donationUnassigned,,) = hook.donationGames(address(0));
        uint256 creatorShare = manager.balanceOf(address(this), 0);
        assertGt(creatorShare, 0);
        assertEq(address(hook).balance, protocolShare);
        assertEq(manager.balanceOf(address(hook), 0), swapUnassigned + donationUnassigned);

        vm.warp(block.timestamp + DURATION);
        hook.settleSwap(address(0));
        assertEq(hook.swapReceivers(address(0)), alice);
        assertEq(manager.balanceOf(alice, 0), swapUnassigned);
        assertEq(alice.balance, 0);
    }

    function testProtocolShareRoutesToProjectTokenAndSinksToDead() public {
        swap(key, true, -int256(1e15), abi.encodePacked(alice));
        address inputCurrency = Currency.unwrap(currency1);
        uint256 reserved = hook.protocolFees(inputCurrency);
        assertGt(reserved, 0);

        uint256 supplyBefore = burnToken.totalSupply();
        uint256 deadBefore = burnToken.balanceOf(hook.BURN_SINK());
        uint256 burned = hook.burnProtocolFees(inputCurrency, 0, reserved * 2, hex"1234");
        assertEq(burned, reserved * 2);
        assertEq(hook.protocolFees(inputCurrency), 0);
        // Pons-style: totalSupply unchanged; inventory sits at dead
        assertEq(burnToken.totalSupply(), supplyBefore);
        assertEq(burnToken.balanceOf(address(hook)), 0);
        assertEq(burnToken.balanceOf(hook.BURN_SINK()) - deadBefore, burned);
        assertEq(currency1.balanceOf(address(burnRouter)), reserved);
    }
}
