// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {JackpotHook} from "../src/JackpotHook.sol";
import {OneTxLauncher, IFactory} from "../src/OneTxLauncher.sol";
import {BillionToken} from "../src/BillionToken.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {Deployers} from "@uniswap/v4-core/test/utils/Deployers.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IBurnRouter} from "../src/interfaces/IBurnRouter.sol";
import {BurnableMockERC20} from "./utils/BurnableMockERC20.sol";
import {TestERC20} from "@uniswap/v4-core/src/test/TestERC20.sol";

contract OneTxLauncherIntegrationTest is Deployers {
    using StateLibrary for IPoolManager;

    JackpotHook internal hook;
    OneTxLauncher internal launcher;
    address internal creator = makeAddr("creator");

    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    function setUp() public {
        deployFreshManagerAndRouters();
        BurnableMockERC20 burn = new BurnableMockERC20();
        bytes memory args =
            abi.encode(manager, uint24(10_000), uint64(3600), burn, IBurnRouter(address(0xB0B)), address(this), address(0));
        (, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(JackpotHook).creationCode, args);
        hook = new JackpotHook{salt: salt}(
            manager, 10_000, 3600, address(burn), IBurnRouter(address(0xB0B)), address(this)
        , address(0));
        launcher = new OneTxLauncher(manager, IFactory(address(hook.poolCreatorFactory())), address(hook));
    }

    function testSingleTxDeploysTokenAndAllPools() public {
        address[] memory pairs = new address[](8);
        for (uint256 i = 0; i < 8; i++) {
            pairs[i] = address(new TestERC20(0));
        }

        uint256 perPool = 1000 ether;
        // ONE call from the creator's wallet does everything
        vm.prank(creator);
        (address token, uint256 created) = launcher.launch("monye", "monye", pairs, perPool, 60);

        assertEq(created, 8, "8 pools in one tx");
        BillionToken t = BillionToken(token);
        assertEq(t.name(), "monye");
        assertEq(t.symbol(), "monye");
        assertEq(t.totalSupply(), 1_000_000_000 ether);
        // creator holds supply minus what seeded the pools
        assertEq(t.balanceOf(creator), 1_000_000_000 ether - 8 * perPool, "leftover to creator");
        assertEq(launcher.tokenCreator(token), creator);

        // every pool initialized with the launcher as creator-of-record
        for (uint256 i = 0; i < 8; i++) {
            bool t0 = token < pairs[i];
            PoolKey memory key = PoolKey(
                Currency.wrap(t0 ? token : pairs[i]), Currency.wrap(t0 ? pairs[i] : token), 0, 60, IHooks(address(hook))
            );
            assertEq(hook.poolCreators(key.toId()), address(launcher), "launcher is creator");
            (uint160 sp,,,) = manager.getSlot0(key.toId());
            assertGt(sp, 0, "initialized");
        }
    }

    function testGasFor20PoolsInOneTx() public {
        address[] memory pairs = new address[](20);
        for (uint256 i = 0; i < 20; i++) {
            pairs[i] = address(new TestERC20(0));
        }
        vm.prank(creator);
        uint256 g = gasleft();
        launcher.launch("monye", "monye", pairs, 1000 ether, 60);
        emit log_named_uint("gas for 20-pool one-tx launch", g - gasleft());
    }
}
