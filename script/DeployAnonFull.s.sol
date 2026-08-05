// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JackpotHook} from "../src/JackpotHook.sol";
import {V4SingleHopBurnRouter} from "../src/V4SingleHopBurnRouter.sol";
import {OneTxLauncher, IFactory} from "../src/OneTxLauncher.sol";
import {JackpotSprayBatch} from "../src/JackpotSprayBatch.sol";
import {BillionToken} from "../src/BillionToken.sol";
import {HookMiner} from "../lib/v4-periphery/test/shared/HookMiner.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

/// @notice Full anon deploy: BillionToken + hook (15/10/5, setBurnToken, dead sink) + periphery + ETH seed pool.
/// @dev Env: DEPLOYER (= broadcaster). Optional HOOK_FEE, ROUND_DURATION, POOL_MANAGER.
contract DeployAnonFull is Script {
    using PoolIdLibrary for PoolKey;

    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    IPoolManager internal constant PM = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address internal constant LIQ = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;
    address internal constant FLASH = 0x39718fe6340b8531b955847C4585a42ec8545B1D;
    address internal constant SWAP = 0x1EeFD34222db4d85b660c6C876526337BE293160;
    address internal constant DONATE = 0x3658f352D2822c11EAb921A62DFdf4EFf0D94478;

    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 46_080;
    // ~1e6 tokens per ETH mid (arbitrary seed price for fresh mint)
    uint160 internal constant SQRT_PRICE = 79228162514264337593543950336; // 1:1 in Q64.96-ish TickMath 0

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        uint24 fee = uint24(vm.envOr("HOOK_FEE", uint256(10_000)));
        uint64 duration = uint64(vm.envOr("ROUND_DURATION", uint256(1 hours)));
        require(block.chainid == 4663, "not RH");
        require(deployer != address(0), "no deployer");

        vm.startBroadcast(deployer);

        // 1) Protocol sink mint (real burn() optional; hook sinks via 0xdead transfer)
        BillionToken sink = new BillionToken("Protocol Sink", "SINK", deployer);
        console2.log("SINK token", address(sink));

        // 2) Burn router + CREATE2 hook (Foundry salts via CREATE2 proxy; owner/dev = burnOperator)
        V4SingleHopBurnRouter burnRouter = new V4SingleHopBurnRouter(PM, address(sink), deployer);
        address authorizedInitializer = vm.envOr("AUTHORIZED_INITIALIZER", address(0x05d552391067389EE44fec3924157ed33F976000));
        bytes memory args = abi.encode(PM, fee, duration, address(sink), burnRouter, deployer, authorizedInitializer);
        (address expected, bytes32 salt) =
            HookMiner.find(CREATE2_DEPLOYER, FLAGS, type(JackpotHook).creationCode, args);
        JackpotHook hook = new JackpotHook{salt: salt}(PM, fee, duration, address(sink), burnRouter, deployer, authorizedInitializer);
        require(address(hook) == expected, "hook addr mismatch");
        require(hook.owner() == deployer && hook.dev() == deployer, "owner/dev not deployer");

        burnRouter.bindHook(address(hook));

        address factory = address(hook.poolCreatorFactory());
        console2.log("JackpotHook", address(hook));
        console2.log("Factory", factory);
        console2.log("BurnRouter", address(burnRouter));
        console2.log("dev", hook.dev());
        console2.log("owner", hook.owner());
        console2.log("CREATOR_SHARE", hook.CREATOR_SHARE());
        console2.log("PROTOCOL_SHARE", hook.PROTOCOL_SHARE());
        console2.log("DEV_SHARE", hook.DEV_SHARE());
        console2.log("BURN_SINK", hook.BURN_SINK());

        // 3) Periphery
        OneTxLauncher launcher = new OneTxLauncher(PM, IFactory(factory), address(hook));
        JackpotSprayBatch spray = new JackpotSprayBatch(FLASH, SWAP, DONATE);
        console2.log("OneTxLauncher", address(launcher));
        console2.log("SprayBatch", address(spray));

        // 4) ETH / SINK pool + single-sided SINK liquidity (Uniswap form pool)
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(sink)),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(address(hook))
        });
        // price: 1e6 SINK per ETH → tick ~138162; use TickMath for ~1e6
        uint160 sqrtP = 79228162514264337593543950336000; // sqrt(1e6)*2^96 approx
        // safer: tickSpacing-aligned mid via getSqrtPriceAtTick
        int24 midTick = 138180; // ~1.0001^138180 ≈ 1e6
        midTick = (midTick / SPACING) * SPACING;
        sqrtP = TickMath.getSqrtPriceAtTick(midTick);

        int24 initTick = IFactory(factory).initializePool(key, sqrtP);
        console2.log("init tick", uint256(int256(initTick)));

        int24 tickUpper = _floorToSpacing(initTick) - SPACING;
        int24 tickLower = tickUpper - RANGE;
        int24 minU = _ceilToSpacing(TickMath.MIN_TICK);
        if (tickLower < minU) tickLower = minU;

        // seed most of bag as single-sided token1 (leave 1e18 dust)
        uint256 bal = sink.balanceOf(deployer);
        uint256 seedAmt = bal > 1e21 ? bal / 2 : bal * 9 / 10; // half of 1B or 90%
        require(seedAmt > 0, "no seed");

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(LIQ));
        sink.approve(address(router), seedAmt);
        uint128 liq = LiquidityAmounts.getLiquidityForAmount1(
            TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), seedAmt
        );
        require(liq > 0, "liq0");
        router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: int256(uint256(liq)),
                salt: bytes32(0)
            }),
            bytes("")
        );

        PoolId poolId = key.toId();
        console2.log("PoolId ETH/SINK");
        console2.logBytes32(PoolId.unwrap(poolId));
        console2.log("seed amount", seedAmt);
        console2.log("liquidity", uint256(liq));
        console2.log("creator", hook.poolCreators(poolId));

        vm.stopBroadcast();
    }

    function _floorToSpacing(int24 tick) internal pure returns (int24) {
        int24 compressed = tick / SPACING;
        if (tick < 0 && tick % SPACING != 0) compressed--;
        return compressed * SPACING;
    }

    function _ceilToSpacing(int24 tick) internal pure returns (int24) {
        int24 floored = _floorToSpacing(tick);
        return floored == tick ? tick : floored + SPACING;
    }
}
