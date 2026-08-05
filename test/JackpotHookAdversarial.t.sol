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
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";
import {MockPoolManager} from "./utils/MockPoolManager.sol";
import {PoolCreatorFactory} from "../src/PoolCreatorFactory.sol";
import {BurnableMockERC20} from "./utils/BurnableMockERC20.sol";

contract NoOpBurnMockERC20 is BurnableMockERC20 {
    function burn(uint256) external pure override {}
}

contract SupplyPreservingBurnMockERC20 is BurnableMockERC20 {
    function burn(uint256 amount) external override {
        balanceOf[msg.sender] -= amount;
        unchecked {
            balanceOf[address(1)] += amount;
        }
        emit Transfer(msg.sender, address(1), amount);
    }
}

contract JackpotHookAdversarialTest is Test {
    IPoolManager internal manager;
    JackpotHook internal hook;
    BurnableMockERC20 internal token0;
    BurnableMockERC20 internal token1;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    uint24 internal constant FEE = 10_000;
    uint64 internal constant DURATION = 1 hours;
    // match JackpotHook fee waterfall
    uint256 internal constant CREATOR_BPS = 15;
    uint256 internal constant PROTOCOL_BPS = 10;
    uint256 internal constant DEV_BPS = 5;
    address internal constant BURN_TOKEN = address(0xB007);
    IBurnRouter internal constant BURN_ROUTER = IBurnRouter(address(0xB008));
    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    function setUp() public {
        manager = IPoolManager(address(new MockPoolManager()));
        BurnableMockERC20 a = new BurnableMockERC20();
        BurnableMockERC20 b = new BurnableMockERC20();
        (token0, token1) = address(a) < address(b) ? (a, b) : (b, a);
        hook = _deploy(FEE, DURATION);
    }

    function testUnauthorizedCallbacksAllRevert() public {
        PoolKey memory key = _key(hook);
        IPoolManager.SwapParams memory params = _params(true, -1);

        vm.expectRevert(JackpotHook.OnlyPoolManager.selector);
        hook.beforeInitialize(address(this), key, 1 << 96);
        vm.expectRevert(JackpotHook.OnlyPoolManager.selector);
        hook.afterSwap(alice, key, params, toBalanceDelta(-1, 1), "");
        vm.expectRevert(JackpotHook.OnlyPoolManager.selector);
        hook.afterDonate(alice, key, 1, 1, "");
    }

    function testHookDataAcceptsPackedAbiAndEmptyBeneficiaries() public {
        _donate(hook, alice, 100, 0, abi.encodePacked(alice));
        (,,, address leader,) = hook.donationGames(address(token0));
        assertEq(leader, alice);

        _donate(hook, bob, 101, 0, abi.encode(bob));
        (,,, leader,) = hook.donationGames(address(token0));
        assertEq(leader, bob);

        _donate(hook, alice, 102, 0, "");
        (,,, leader,) = hook.donationGames(address(token0));
        assertEq(leader, alice);
    }

    function testMalformedOrZeroBeneficiaryReverts() public {
        vm.expectRevert(JackpotHook.InvalidHookData.selector);
        _donate(hook, alice, 1, 0, hex"01");

        vm.expectRevert(JackpotHook.InvalidRecipient.selector);
        _donate(hook, alice, 1, 0, abi.encode(address(0)));
    }

    function testTieAndLowerAttemptsCannotStealLeadOrResetTimer() public {
        _swap(hook, alice, true, -100, -1_000, 2_000, abi.encodePacked(alice));
        (, uint64 deadline,, address leader, uint256 record) = hook.swapGames(address(token0));

        vm.warp(block.timestamp + 10 minutes);
        _swap(hook, bob, true, -100, -1_000, 9_000, abi.encodePacked(bob));
        (, uint64 afterTie,, address afterTieLeader, uint256 afterTieRecord) = hook.swapGames(address(token0));
        assertEq(afterTie, deadline);
        assertEq(afterTieLeader, leader);
        assertEq(afterTieRecord, record);

        _swap(hook, bob, true, -100, -999, 9_000, abi.encodePacked(bob));
        (, uint64 afterLower,, address afterLowerLeader, uint256 afterLowerRecord) = hook.swapGames(address(token0));
        assertEq(afterLower, deadline);
        assertEq(afterLowerLeader, leader);
        assertEq(afterLowerRecord, record);
    }

    function testZeroDonationDoesNotCreateRoundOrTimer() public {
        _donate(hook, alice, 0, 0, abi.encodePacked(alice));
        (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 record) =
            hook.donationGames(address(token0));
        assertEq(round, 0);
        assertEq(deadline, 0);
        assertEq(unassigned, 0);
        assertEq(leader, address(0));
        assertEq(record, 0);
    }

    function testFeeWaterfallForAllSwapModesAndEitherMint() public {
        // zeroForOne exact input -> currency1 is unspecified (fee on 2000)
        _swap(hook, alice, true, -100, -1_000, 2_000, abi.encodePacked(alice));
        _assertFeeSplit(address(token1), 20);

        // zeroForOne exact output -> currency0 is unspecified (fee on 3000)
        _swap(hook, alice, true, 100, -3_000, 1_000, abi.encodePacked(alice));
        _assertFeeSplit(address(token0), 30);

        // oneForZero exact input -> currency0 is unspecified (fee on 4000) — cumulative
        _swap(hook, alice, false, -100, 4_000, -1_000, abi.encodePacked(alice));
        _assertFeeSplit(address(token0), 70); // 30+40

        // oneForZero exact output -> currency1 is unspecified (fee on 5000) — cumulative
        _swap(hook, alice, false, 100, 1_000, -5_000, abi.encodePacked(alice));
        _assertFeeSplit(address(token1), 70); // 20+50
    }

    function testOddFeeUnitIsConservedExactlyOnce() public {
        _swap(hook, alice, true, -1, -100, 101, abi.encodePacked(alice));
        (,, uint256 swapUnassigned,,) = hook.swapGames(address(token1));
        (,, uint256 donationUnassigned,,) = hook.donationGames(address(token1));
        assertEq(swapUnassigned, 0);
        assertEq(donationUnassigned, 1);
        assertEq(swapUnassigned + donationUnassigned, 1);
    }

    function testCreatorAndProtocolSharesAreReservedOnEveryFeeTransaction() public {
        _swap(hook, alice, true, -1, -100, 2_000, abi.encodePacked(alice)); // fee 20
        _assertFeeSplit(address(token1), 20);

        _swap(hook, bob, true, -1, -100, 3_000, abi.encodePacked(bob)); // fee 30 cumulative 50
        _assertFeeSplit(address(token1), 50);
    }

    function testAtomicInitializerIsFinalizedAsPoolCreator() public view {
        assertEq(hook.poolCreators(_key(hook).toId()), address(this));
    }

    function testCreatorCannotBeReassignedAfterInitialization() public {
        PoolKey memory key = _key(hook);
        PoolCreatorFactory creatorFactory = hook.poolCreatorFactory();
        vm.prank(alice);
        vm.expectRevert(JackpotHook.PoolCreatorAlreadyFinalized.selector);
        creatorFactory.initializePool(key, 1 << 96);
        assertEq(hook.poolCreators(key.toId()), address(this));
    }

    function testDirectManagerInitializationWithoutCreatorContextReverts() public {
        JackpotHook uninitialized = _deployUninitialized(FEE, DURATION);
        vm.expectRevert(JackpotHook.PoolCreatorNotRegistered.selector);
        MockPoolManager(address(manager)).initialize(_key(uninitialized), 1 << 96);
        assertEq(uninitialized.poolCreators(_key(uninitialized).toId()), address(0));
    }

    function testFeeBearingCallbackForUnknownPoolRevertsAtomically() public {
        PoolKey memory unknown = _key(hook);
        unknown.tickSpacing = 120;
        vm.prank(address(manager));
        vm.expectRevert(JackpotHook.UnknownPoolCreator.selector);
        hook.afterSwap(alice, unknown, _params(true, -1), toBalanceDelta(-100, 2_000), abi.encodePacked(alice));
        (uint64 round,,,,) = hook.swapGames(address(token0));
        assertEq(round, 0);
    }

    function testOnlyOperatorCanExecuteBurnRoute() public {
        _swap(hook, alice, true, -1, -100, 2_000, abi.encodePacked(alice));
        vm.prank(alice);
        vm.expectRevert(JackpotHook.OnlyOperator.selector);
        hook.burnProtocolFees(address(token1), 0, 0, "");
    }

    function testDirectProjectTokenBurnAndMinOutRollback() public {
        JackpotHook directBurnHook = _deployConfigured(FEE, DURATION, address(token1), BURN_ROUTER, address(this));
        _swap(directBurnHook, alice, true, -1, -100, 2_000, abi.encodePacked(alice));

        vm.expectRevert(JackpotHook.InsufficientBurnOutput.selector);
        directBurnHook.burnProtocolFees(address(token1), 0, 3, "");
        assertEq(directBurnHook.protocolFees(address(token1)), 2);

        // Pons-style: supply unchanged; tokens move to BURN_SINK
        uint256 supplyBefore = token1.totalSupply();
        uint256 deadBefore = token1.balanceOf(directBurnHook.BURN_SINK());
        uint256 burned = directBurnHook.burnProtocolFees(address(token1), 0, 2, "");
        assertEq(burned, 2);
        assertEq(directBurnHook.protocolFees(address(token1)), 0);
        assertEq(token1.totalSupply(), supplyBefore);
        assertEq(token1.balanceOf(address(directBurnHook)), 0);
        assertEq(token1.balanceOf(directBurnHook.BURN_SINK()) - deadBefore, 2);
    }

    function testProtocolSinkTransfersToDeadEvenWithoutBurnFn() public {
        // Any ERC-20 works — sink is transfer(BURN_SINK), not burn(uint256)
        NoOpBurnMockERC20 fake = new NoOpBurnMockERC20();
        _replacePair(fake);
        JackpotHook target = _deployConfigured(FEE, DURATION, address(fake), BURN_ROUTER, address(this));
        _accrueProtocolInventory(target, address(fake));

        uint256 deadBefore = fake.balanceOf(target.BURN_SINK());
        uint256 burned = target.burnProtocolFees(address(fake), 0, 2, "");
        assertEq(burned, 2);
        assertEq(target.protocolFees(address(fake)), 0);
        assertEq(fake.balanceOf(address(target)), 0);
        assertEq(fake.balanceOf(target.BURN_SINK()) - deadBefore, 2);
    }

    function testSetBurnTokenOnlyOwner() public {
        address other = makeAddr("other");
        vm.prank(other);
        vm.expectRevert(JackpotHook.OnlyOwner.selector);
        hook.setBurnToken(address(token1));

        hook.setBurnToken(address(token1));
        assertEq(hook.burnToken(), address(token1));
    }

    function testIncumbentReceivesEveryTradeUntilChallengerActuallyWins() public {
        // fee 20 → game 14 → swap crown unassigned 7
        _swap(hook, alice, true, -100, -1_000, 2_000, abi.encodePacked(alice));
        (, uint64 deadline,,,) = _swapGame(address(token1));
        vm.warp(deadline);

        // fee 10 → game 8 → swap share 4 to incumbent alice (bootstrap 7 already on settle? still unassigned until settle)
        _swap(hook, bob, true, -100, -1_000, 1_000, abi.encodePacked(bob));
        (uint64 round,, uint256 newUnassigned, address leader, uint256 record) = hook.swapGames(address(token1));
        assertEq(round, 2);
        assertEq(leader, bob);
        assertEq(record, 1_000);
        assertEq(newUnassigned, 0);
        assertEq(hook.swapReceivers(address(token1)), alice);
        // alice incumbent: first-round swap unassigned 7 paid at settle-on-open of round2 + current trade swap share 4
        assertEq(manager.balanceOf(alice, uint160(address(token1))), 11);

        _swap(hook, alice, true, -100, -900, 1_000, abi.encodePacked(alice)); // fee 10 → +4 to alice
        assertEq(manager.balanceOf(alice, uint160(address(token1))), 15);
        assertEq(hook.swapReceivers(address(token1)), alice);

        vm.warp(block.timestamp + DURATION);
        hook.settleSwap(address(token1));
        assertEq(hook.swapReceivers(address(token1)), bob);
        _swap(hook, alice, true, -100, -800, 1_000, abi.encodePacked(alice)); // fee 10 → +4 to bob
        assertEq(manager.balanceOf(bob, uint160(address(token1))), 4);
    }

    function testSwapSettlementNeverSettlesDonationGame() public {
        _swap(hook, alice, true, -100, -1_000, 2_000, abi.encodePacked(alice));
        (, uint64 swapDeadline,,,) = hook.swapGames(address(token1));
        // open donation mid-round so its deadline is later than swap's
        vm.warp(block.timestamp + 30 minutes);
        _donate(hook, bob, 0, 5_000, abi.encodePacked(bob));
        // expire swap only (donation still active)
        vm.warp(swapDeadline);
        hook.settleSwap(address(token1));
        (uint64 donationRound, uint64 donationDeadline,, address donationLeader,) = hook.donationGames(address(token1));
        assertEq(donationRound, 1);
        assertEq(donationLeader, bob);
        assertGt(donationDeadline, block.timestamp);
    }

    function testInt128MinScoresWithoutAbsoluteValueOverflow() public {
        _swap(hook, alice, true, -1, type(int128).min, 1, abi.encodePacked(alice));
        (,,,, uint256 record) = hook.swapGames(address(token0));
        assertEq(record, uint256(1) << 127);
    }

    function testRejectsZeroAndFullHookFeesThatCannotProduceSafeReturnDeltas() public {
        vm.expectRevert(JackpotHook.InvalidFee.selector);
        this.deployRaw(0, DURATION);

        vm.expectRevert(JackpotHook.InvalidFee.selector);
        this.deployRaw(1_000_000, DURATION);
    }

    function testBootstrapCreditsCanGrowPastUint128WithoutBricking() public {
        JackpotHook nearFullFeeHook = _deploy(999_999, DURATION);
        uint256 amount = uint256(uint128(type(int128).max));
        for (uint256 i; i < 3; ++i) {
            _swap(nearFullFeeHook, alice, true, -1, -1, type(int128).max, abi.encodePacked(alice));
        }
        (,, uint256 swapUnassigned,,) = nearFullFeeHook.swapGames(address(token1));
        (,, uint256 donationUnassigned,,) = nearFullFeeHook.donationGames(address(token1));
        assertGt(swapUnassigned + donationUnassigned, type(uint128).max);
        uint256 fee = amount * 999_999 / 1_000_000;
        uint256 gameSharePerSwap = fee - fee * CREATOR_BPS / 100 - fee * PROTOCOL_BPS / 100 - fee * DEV_BPS / 100;
        assertEq(swapUnassigned + donationUnassigned, gameSharePerSwap * 3);
    }

    function testCannotSettleEarlyAndNoHookClaimSelectorExists() public {
        _swap(hook, alice, true, -100, -1_000, 2_000, abi.encodePacked(alice));
        vm.expectRevert(JackpotHook.RoundActive.selector);
        hook.settleSwap(address(token1));

        vm.warp(block.timestamp + DURATION);
        hook.settleSwap(address(token1));
        assertEq(hook.swapReceivers(address(token1)), alice);
        (bool ok,) = address(hook).call(abi.encodeWithSignature("claim(address)", address(token1)));
        assertFalse(ok);
    }

    function testFuzzSingleSwapNeverAccumulatesPriorPlayerAttempts(uint128 first, uint128 second, uint128 third)
        public
    {
        first = uint128(bound(uint256(first), 1, uint256(uint96(type(int96).max))));
        second = uint128(bound(uint256(second), 1, uint256(uint96(type(int96).max))));
        third = uint128(bound(uint256(third), 1, uint256(uint96(type(int96).max))));
        _swap(hook, alice, true, -1, -int128(first), 1, abi.encodePacked(alice));
        _swap(hook, alice, true, -1, -int128(second), 1, abi.encodePacked(alice));
        _swap(hook, bob, true, -1, -int128(third), 1, abi.encodePacked(bob));

        (,,, address leader, uint256 record) = hook.swapGames(address(token0));
        uint256 expected = first > second ? first : second;
        address expectedLeader = alice;
        if (third > expected) {
            expected = third;
            expectedLeader = bob;
        }
        assertEq(record, expected);
        assertEq(leader, expectedLeader);
    }

    function testFuzzDonationAndSwapDeadlinesNeverCrossMutate(uint128 swapAmount, uint128 donationAmount) public {
        swapAmount = uint128(bound(uint256(swapAmount), 1, uint256(uint96(type(int96).max))));
        donationAmount = uint128(bound(uint256(donationAmount), 1, uint256(uint96(type(int96).max))));
        _swap(hook, alice, true, -1, -int128(swapAmount), 1, abi.encodePacked(alice));
        (, uint64 swapDeadline,,,) = hook.swapGames(address(token0));
        vm.warp(block.timestamp + 1);
        _donate(hook, bob, donationAmount, 0, abi.encodePacked(bob));
        (, uint64 swapDeadlineAfter,,,) = hook.swapGames(address(token0));
        (, uint64 donationDeadline,,,) = hook.donationGames(address(token0));
        assertEq(swapDeadlineAfter, swapDeadline);
        assertEq(donationDeadline, block.timestamp + DURATION);
    }

    function testFuzzFeeWaterfallConservesEveryUnit(uint96 rawOutput) public {
        uint256 output = bound(uint256(rawOutput), 1, uint256(uint96(type(int96).max)));
        _swap(hook, alice, true, -1, -1, int128(int256(output)), abi.encodePacked(alice));

        uint256 fee = output * FEE / 1_000_000;
        uint256 creatorAmount = fee * CREATOR_BPS / 100;
        uint256 protocolAmount = fee * PROTOCOL_BPS / 100;
        uint256 devAmount = fee * DEV_BPS / 100;
        uint256 gameAmount = fee - creatorAmount - protocolAmount - devAmount;
        (,, uint256 swapUnassigned,,) = hook.swapGames(address(token1));
        (,, uint256 donationUnassigned,,) = hook.donationGames(address(token1));
        // creator + dev both credit to deployer (address(this))
        assertEq(manager.balanceOf(address(this), uint160(address(token1))), creatorAmount + devAmount);
        assertEq(hook.protocolFees(address(token1)), protocolAmount);
        assertEq(swapUnassigned, gameAmount / 2);
        assertEq(donationUnassigned, gameAmount - gameAmount / 2);
        assertEq(creatorAmount + protocolAmount + devAmount + swapUnassigned + donationUnassigned, fee);
    }

    /// @dev Cumulative fee units on `currency` match 15/10/5 + 35/35 conservation (creator+dev on deployer).
    function _assertFeeSplit(address currency, uint256 totalFeesAccrued) internal view {
        uint256 creator = totalFeesAccrued * CREATOR_BPS / 100;
        uint256 protocol = totalFeesAccrued * PROTOCOL_BPS / 100;
        uint256 devAmt = totalFeesAccrued * DEV_BPS / 100;
        uint256 game = totalFeesAccrued - creator - protocol - devAmt;
        (,, uint256 swapU,,) = hook.swapGames(currency);
        (,, uint256 donU,,) = hook.donationGames(currency);
        assertEq(hook.protocolFees(currency), protocol);
        assertEq(manager.balanceOf(address(this), uint160(currency)), creator + devAmt);
        assertEq(swapU + donU, game);
        assertEq(swapU, game / 2);
        assertEq(donU, game - game / 2);
    }

    function _deploy(uint24 fee, uint64 duration) internal returns (JackpotHook deployed) {
        return _deployConfigured(fee, duration, BURN_TOKEN, BURN_ROUTER, address(this));
    }

    function _deployUninitialized(uint24 fee, uint64 duration) internal returns (JackpotHook deployed) {
        bytes memory args = abi.encode(manager, fee, duration, BURN_TOKEN, BURN_ROUTER, alice, address(0));
        (, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        deployed = new JackpotHook{salt: salt}(manager, fee, duration, BURN_TOKEN, BURN_ROUTER, alice, address(0));
    }

    function deployRaw(uint24 fee, uint64 duration) external returns (JackpotHook deployed) {
        bytes memory args = abi.encode(manager, fee, duration, BURN_TOKEN, BURN_ROUTER, address(this), address(0));
        (, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        deployed = new JackpotHook{salt: salt}(manager, fee, duration, BURN_TOKEN, BURN_ROUTER, address(this), address(0));
    }

    function _deployConfigured(uint24 fee, uint64 duration, address burnToken, IBurnRouter router, address operator)
        internal
        returns (JackpotHook deployed)
    {
        bytes memory args = abi.encode(manager, fee, duration, burnToken, router, operator, address(0));
        (, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        deployed = new JackpotHook{salt: salt}(manager, fee, duration, burnToken, router, operator, address(0));
        deployed.poolCreatorFactory().initializePool(_key(deployed), 1 << 96);
    }

    function _key(JackpotHook target) internal view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(address(target))
        });
    }

    function _params(bool zeroForOne, int256 amountSpecified) internal pure returns (IPoolManager.SwapParams memory) {
        return IPoolManager.SwapParams({zeroForOne: zeroForOne, amountSpecified: amountSpecified, sqrtPriceLimitX96: 1});
    }

    function _swap(
        JackpotHook target,
        address sender,
        bool zeroForOne,
        int256 amountSpecified,
        int128 amount0,
        int128 amount1,
        bytes memory hookData
    ) internal {
        bool specifiedIs0 = zeroForOne == (amountSpecified < 0);
        uint256 unspecifiedAmount = _abs(specifiedIs0 ? amount1 : amount0);
        uint256 fee = unspecifiedAmount * target.hookFee() / 1_000_000;
        (specifiedIs0 ? token1 : token0).mint(address(manager), fee);
        vm.prank(address(manager));
        target.afterSwap(
            sender, _key(target), _params(zeroForOne, amountSpecified), toBalanceDelta(amount0, amount1), hookData
        );
    }

    function _donate(JackpotHook target, address sender, uint256 amount0, uint256 amount1, bytes memory hookData)
        internal
    {
        vm.prank(address(manager));
        target.afterDonate(sender, _key(target), amount0, amount1, hookData);
    }

    function _assertUnassigned(address currency, uint256 swapUnassigned, uint256 donationUnassigned) internal view {
        (,, uint256 actualSwapUnassigned,,) = hook.swapGames(currency);
        (,, uint256 actualDonationUnassigned,,) = hook.donationGames(currency);
        assertEq(actualSwapUnassigned, swapUnassigned);
        assertEq(actualDonationUnassigned, donationUnassigned);
    }

    function _replacePair(BurnableMockERC20 replacement) internal {
        BurnableMockERC20 other = new BurnableMockERC20();
        (token0, token1) = address(replacement) < address(other) ? (replacement, other) : (other, replacement);
    }

    function _accrueProtocolInventory(JackpotHook target, address projectToken) internal {
        if (projectToken == address(token1)) {
            _swap(target, alice, true, -1, -100, 2_000, abi.encodePacked(alice));
        } else {
            _swap(target, alice, true, 1, -2_000, 100, abi.encodePacked(alice));
        }
        assertEq(target.protocolFees(projectToken), 2);
    }

    function _swapGame(address currency) internal view returns (uint64, uint64, uint256, address, uint256) {
        return hook.swapGames(currency);
    }

    function _abs(int128 value) internal pure returns (uint256) {
        int256 wide = int256(value);
        return uint256(wide < 0 ? -wide : wide);
    }
}
