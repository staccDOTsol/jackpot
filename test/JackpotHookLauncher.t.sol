// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {JackpotHook} from "../src/JackpotHook.sol";
import {IInitializerHook} from "../src/interfaces/IInitializerHook.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TestERC20} from "@uniswap/v4-core/src/test/TestERC20.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";
import {MockPoolManager} from "./utils/MockPoolManager.sol";

/// @notice LBPStrategy-style init: prepareLauncherCreator then strategy calls initialize.
contract JackpotHookLauncherTest is Test {
    IPoolManager internal manager;
    JackpotHook internal hook;
    address internal strategy = makeAddr("lbpStrategy");
    address internal creator = makeAddr("tokenCreator");
    TestERC20 internal token0;
    TestERC20 internal token1;

    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    function setUp() public {
        manager = IPoolManager(address(new MockPoolManager()));
        bytes memory args = abi.encode(
            manager, uint24(10_000), uint64(1 hours), address(0xB007), IBurnRouter(address(0xB008)), address(this), strategy
        );
        (address expected, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        hook = new JackpotHook{salt: salt}(
            manager, 10_000, 1 hours, address(0xB007), IBurnRouter(address(0xB008)), address(this), strategy
        );
        assertEq(address(hook), expected);
        TestERC20 a = new TestERC20(0);
        TestERC20 b = new TestERC20(0);
        if (address(a) > address(b)) (a, b) = (b, a);
        (token0, token1) = (a, b);
    }

    function testAuthorizedIsStrategy() public view {
        assertEq(hook.authorized(), strategy);
        assertTrue(hook.supportsInterface(type(IInitializerHook).interfaceId));
    }

    function testLauncherInitPath() public {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        hook.prepareLauncherCreator(key, creator);
        // strategy calls PoolManager.initialize → mock passes msg.sender as sender
        vm.prank(strategy);
        manager.initialize(key, 1 << 96);
        assertEq(hook.poolCreators(key.toId()), creator);
    }

    function testRandomCannotInitEvenIfPrepared() public {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 0,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        hook.prepareLauncherCreator(key, creator);
        vm.prank(makeAddr("rando"));
        vm.expectRevert();
        manager.initialize(key, 1 << 96);
    }

    function testFactoryPathStillWorks() public {
        hook.poolCreatorFactory().initializePool(
            PoolKey({
                currency0: Currency.wrap(address(token0)),
                currency1: Currency.wrap(address(token1)),
                fee: 0,
                tickSpacing: 60,
                hooks: IHooks(address(hook))
            }),
            1 << 96
        );
        // creator = test contract (factory msg.sender)
        assertEq(
            hook.poolCreators(
                PoolKey({
                    currency0: Currency.wrap(address(token0)),
                    currency1: Currency.wrap(address(token1)),
                    fee: 0,
                    tickSpacing: 60,
                    hooks: IHooks(address(hook))
                }).toId()
            ),
            address(this)
        );
    }
}
