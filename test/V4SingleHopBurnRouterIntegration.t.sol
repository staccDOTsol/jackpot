// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {JackpotHook} from "../src/JackpotHook.sol";
import {V4SingleHopBurnRouter} from "../src/V4SingleHopBurnRouter.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {BurnableMockERC20} from "./utils/BurnableMockERC20.sol";

contract V4SingleHopBurnRouterIntegrationTest is Deployers {
    using CurrencyLibrary for Currency;

    JackpotHook internal hook;
    V4SingleHopBurnRouter internal burnRouter;
    BurnableMockERC20 internal projectToken;
    Currency internal projectCurrency;
    Currency internal inputMint;
    PoolKey internal burnPoolKey;
    address internal alice = makeAddr("alice");
    address internal stranger = makeAddr("stranger");

    uint24 internal constant HOOK_FEE = 10_000;
    uint64 internal constant DURATION = 1 hours;
    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    function setUp() public {
        deployFreshManagerAndRouters();
        projectToken = new BurnableMockERC20();
        MockERC20 inputToken = new MockERC20("Input Token", "INPUT", 18);
        projectToken.mint(address(this), 2 ** 255);
        inputToken.mint(address(this), 2 ** 255);
        _approveRouters(projectToken);
        _approveRouters(inputToken);
        projectCurrency = Currency.wrap(address(projectToken));
        inputMint = Currency.wrap(address(inputToken));
        (currency0, currency1) =
            projectCurrency < inputMint ? (projectCurrency, inputMint) : (inputMint, projectCurrency);

        burnRouter = new V4SingleHopBurnRouter(manager, address(projectToken), address(this));
        bytes memory args = abi.encode(manager, HOOK_FEE, DURATION, address(projectToken), burnRouter, address(this), address(0));
        (, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        hook =
            new JackpotHook{salt: salt}(manager, HOOK_FEE, DURATION, address(projectToken), burnRouter, address(this), address(0));
        burnRouter.bindHook(address(hook));

        key = PoolKey(currency0, currency1, 0, 60, IHooks(address(hook)));
        hook.poolCreatorFactory().initializePool(key, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(key, LIQUIDITY_PARAMS, ZERO_BYTES);

        (burnPoolKey,) = initPool(currency0, currency1, IHooks(address(0)), 3_000, 60, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(burnPoolKey, LIQUIDITY_PARAMS, ZERO_BYTES);
    }

    function testAnyMatchingV4PoolConvertsProtocolInventoryWithoutAllowlist() public {
        (address inputCurrency, uint256 reserved) = _collectProtocolFees(1e15);

        uint256 supplyBefore = projectToken.totalSupply();
        uint256 burned = hook.burnProtocolFees(inputCurrency, reserved, 1, _routeData());

        assertGt(burned, 0);
        assertEq(hook.protocolFees(inputCurrency), 0);
        assertEq(supplyBefore - projectToken.totalSupply(), burned);
        assertEq(projectCurrency.balanceOf(address(hook)), 0);
        assertEq(inputMint.balanceOf(address(burnRouter)), 0);
        assertEq(projectCurrency.balanceOf(address(burnRouter)), 0);
    }

    function testFuzzRealV4BurnCannotTouchCreatorOrWinnerCredits(uint96 rawExactInput) public {
        uint256 exactInput = bound(uint256(rawExactInput), 1e9, 1e15);
        (address inputCurrency, uint256 reserved) = _collectProtocolFees(exactInput);

        uint256 id = inputMint.toId();
        uint256 hookCredits = manager.balanceOf(address(hook), id);
        uint256 creatorCredits = manager.balanceOf(address(this), id);
        uint256 supplyBefore = projectToken.totalSupply();

        uint256 burned = hook.burnProtocolFees(inputCurrency, reserved, 1, _routeData());

        assertEq(hook.protocolFees(inputCurrency), 0);
        assertEq(inputMint.balanceOf(address(hook)), 0);
        assertEq(manager.balanceOf(address(hook), id), hookCredits);
        assertEq(manager.balanceOf(address(this), id), creatorCredits);
        assertEq(inputMint.balanceOf(address(burnRouter)), 0);
        assertEq(supplyBefore - projectToken.totalSupply(), burned);
    }

    function testWrongPairRevertsAndRestoresAllProtocolInventory() public {
        (address inputCurrency, uint256 reserved) = _collectProtocolFees(1e15);
        uint256 hookInputBefore = inputMint.balanceOf(address(hook));
        PoolKey memory wrongPair = burnPoolKey;
        wrongPair.currency0 = Currency.wrap(address(0xBADC0DE));
        bytes memory wrongRoute =
            abi.encode(V4SingleHopBurnRouter.Route({key: wrongPair, sqrtPriceLimitX96: _widePriceLimit()}));

        vm.expectRevert(V4SingleHopBurnRouter.InvalidRoute.selector);
        hook.burnProtocolFees(inputCurrency, reserved, 1, wrongRoute);

        assertEq(hook.protocolFees(inputCurrency), reserved);
        assertEq(inputMint.balanceOf(address(hook)), hookInputBefore);
        assertEq(inputMint.balanceOf(address(burnRouter)), 0);
    }

    function testUninitializedMatchingPoolRevertsAndRestoresAllProtocolInventory() public {
        (address inputCurrency, uint256 reserved) = _collectProtocolFees(1e15);
        uint256 hookInputBefore = inputMint.balanceOf(address(hook));
        PoolKey memory missingPool = burnPoolKey;
        missingPool.tickSpacing = 120;
        bytes memory missingRoute =
            abi.encode(V4SingleHopBurnRouter.Route({key: missingPool, sqrtPriceLimitX96: _widePriceLimit()}));

        vm.expectRevert();
        hook.burnProtocolFees(inputCurrency, reserved, 1, missingRoute);

        assertEq(hook.protocolFees(inputCurrency), reserved);
        assertEq(inputMint.balanceOf(address(hook)), hookInputBefore);
        assertEq(inputMint.balanceOf(address(burnRouter)), 0);
    }

    function testExcessiveMinimumOutputRevertsAtomically() public {
        (address inputCurrency, uint256 reserved) = _collectProtocolFees(1e15);
        uint256 hookInputBefore = inputMint.balanceOf(address(hook));
        uint256 supplyBefore = projectToken.totalSupply();

        vm.expectRevert();
        hook.burnProtocolFees(inputCurrency, reserved, type(uint128).max, _routeData());

        assertEq(hook.protocolFees(inputCurrency), reserved);
        assertEq(inputMint.balanceOf(address(hook)), hookInputBefore);
        assertEq(projectToken.totalSupply(), supplyBefore);
    }

    function testZeroMinimumOutputIsRejectedAndInventoryIsRestored() public {
        (address inputCurrency, uint256 reserved) = _collectProtocolFees(1e15);

        vm.expectRevert(V4SingleHopBurnRouter.ZeroMinimumOutput.selector);
        hook.burnProtocolFees(inputCurrency, reserved, 0, _routeData());

        assertEq(hook.protocolFees(inputCurrency), reserved);
        assertEq(inputMint.balanceOf(address(burnRouter)), 0);
    }

    function testPriceLimitPartialFillRevertsAndInventoryIsRestored() public {
        (address inputCurrency, uint256 reserved) = _collectProtocolFees(1e15);
        bytes memory tightRoute =
            abi.encode(V4SingleHopBurnRouter.Route({key: burnPoolKey, sqrtPriceLimitX96: _tightPriceLimit()}));

        vm.expectRevert();
        hook.burnProtocolFees(inputCurrency, reserved, 1, tightRoute);

        assertEq(hook.protocolFees(inputCurrency), reserved);
        assertEq(inputMint.balanceOf(address(burnRouter)), 0);
    }

    function testAdapterRejectsDirectCallersAndCannotBeRebound() public {
        vm.prank(stranger);
        vm.expectRevert(V4SingleHopBurnRouter.OnlyHook.selector);
        burnRouter.swapToBurnToken(Currency.unwrap(inputMint), address(projectToken), 1, 0, _routeData(), address(hook));

        vm.expectRevert(V4SingleHopBurnRouter.HookAlreadyBound.selector);
        burnRouter.bindHook(address(hook));
    }

    function testAdapterCannotPermanentlyBindToAnIncompatibleContract() public {
        V4SingleHopBurnRouter unbound = new V4SingleHopBurnRouter(manager, address(projectToken), address(this));
        address incompatible = address(hook.poolCreatorFactory());
        vm.expectRevert();
        unbound.bindHook(incompatible);
        assertEq(unbound.jackpotHook(), address(0));
    }

    function _routeData() internal view returns (bytes memory) {
        return abi.encode(V4SingleHopBurnRouter.Route({key: burnPoolKey, sqrtPriceLimitX96: _widePriceLimit()}));
    }

    function _collectProtocolFees(uint256 exactInput) internal returns (address inputCurrency, uint256 reserved) {
        bool projectIsCurrency0 = key.currency0 == projectCurrency;
        swap(key, projectIsCurrency0, -int256(exactInput), abi.encodePacked(alice));
        inputCurrency = Currency.unwrap(inputMint);
        reserved = hook.protocolFees(inputCurrency);
        assertGt(reserved, 0);
    }

    function _widePriceLimit() internal view returns (uint160) {
        return burnPoolKey.currency0 == inputMint ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
    }

    function _tightPriceLimit() internal view returns (uint160) {
        return burnPoolKey.currency0 == inputMint ? SQRT_PRICE_1_1 - 1 : SQRT_PRICE_1_1 + 1;
    }

    function _approveRouters(MockERC20 token) internal {
        token.approve(address(swapRouter), type(uint256).max);
        token.approve(address(modifyLiquidityRouter), type(uint256).max);
    }
}
