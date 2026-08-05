// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {JackpotHook} from "../src/JackpotHook.sol";
import {BatchPoolLauncher, IFactory} from "../src/BatchPoolLauncher.sol";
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

contract BatchPoolLauncherIntegrationTest is Deployers {
    using StateLibrary for IPoolManager;

    JackpotHook internal hook;
    BatchPoolLauncher internal launcher;
    BillionToken internal token;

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

        token = new BillionToken("Jackpot Army", "ARMY", address(this));
        launcher = new BatchPoolLauncher(
            manager, IFactory(address(hook.poolCreatorFactory())), address(hook), address(token), address(this)
        );
        token.transfer(address(launcher), 1_000_000 ether); // fund liquidity budget
    }

    function testBatchLaunchesSingleSidedPools() public {
        // three arbitrary pair tokens (deploy real ERC20s so addresses are valid)
        address[] memory pairs = new address[](3);
        pairs[0] = address(new TestERC20(0));
        pairs[1] = address(new TestERC20(0));
        pairs[2] = address(new TestERC20(0));

        uint256 perPool = 1000 ether;
        uint256 created = launcher.launch(pairs, perPool, 60);
        assertEq(created, 3, "all three pools created");

        // each pool exists, single-sided: launcher spent exactly 3 * perPool token
        assertEq(token.balanceOf(address(launcher)), 1_000_000 ether - 3 * perPool, "only single-sided token used");

        // creator-of-record on each pool is the launcher
        for (uint256 i = 0; i < 3; i++) {
            bool t0 = address(token) < pairs[i];
            PoolKey memory key = PoolKey(
                Currency.wrap(t0 ? address(token) : pairs[i]),
                Currency.wrap(t0 ? pairs[i] : address(token)),
                0,
                60,
                IHooks(address(hook))
            );
            assertEq(hook.poolCreators(key.toId()), address(launcher), "launcher is creator");
            (uint160 sp,,,) = manager.getSlot0(key.toId());
            assertGt(sp, 0, "pool initialized");
        }
    }

    function testLaunchSkipsSelfAndZero() public {
        address[] memory pairs = new address[](2);
        pairs[0] = address(token); // self — skipped
        pairs[1] = address(0); // zero — skipped
        assertEq(launcher.launch(pairs, 1000 ether, 60), 0, "no pools from invalid pairs");
    }
}
