// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {BillionToken} from "../src/BillionToken.sol";

interface IFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24);
}

interface IERC20 {
    function approve(address, uint256) external returns (bool);
}

/// @notice Deploys one BillionToken and pairs it single-sided against many pair
///         tokens, creating a JACKPOT hook pool for each. Only OUR token is
///         deposited (single-sided), so no pair-token balance is needed and the
///         pair token is never called during setup.
/// @dev    Env: DEPLOYER, TOKEN_NAME, TOKEN_SYMBOL, PAIRS (comma addresses),
///         PER_POOL (our-token units per pool, default 1000e18), TICK_SPACING (60).
contract BatchLaunch is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    IFactory internal constant FACTORY = IFactory(0x78D9FC172b5937b5236519Fc08A544a0552Ed711);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;

    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 60_000; // single-sided band width in ticks

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        string memory tname = vm.envOr("TOKEN_NAME", string("Jackpot Army"));
        string memory tsym = vm.envOr("TOKEN_SYMBOL", string("ARMY"));
        uint256 perPool = vm.envOr("PER_POOL", uint256(1000 ether));
        address[] memory pairs = vm.envAddress("PAIRS", ",");

        vm.startBroadcast(deployer);
        BillionToken token = new BillionToken(tname, tsym, deployer);
        PoolModifyLiquidityTest router = new PoolModifyLiquidityTest(MANAGER);
        IERC20(address(token)).approve(address(router), type(uint256).max);

        uint256 made;
        for (uint256 i = 0; i < pairs.length; i++) {
            if (pairs[i] == address(token) || pairs[i] == address(0)) continue;
            if (_launchOne(token, router, pairs[i], perPool)) made++;
        }
        vm.stopBroadcast();

        console2.log("token", address(token));
        console2.log("liquidity router", address(router));
        console2.log("pools created", made);
        console2.log("our-token deployed as liquidity", made * perPool);
    }

    function _launchOne(BillionToken token, PoolModifyLiquidityTest router, address pair, uint256 amount)
        internal
        returns (bool)
    {
        bool tokenIs0 = address(token) < pair;
        (Currency c0, Currency c1) = tokenIs0
            ? (Currency.wrap(address(token)), Currency.wrap(pair))
            : (Currency.wrap(pair), Currency.wrap(address(token)));
        PoolKey memory key = PoolKey(c0, c1, 0, SPACING, IHooks(HOOK));

        // place OUR token single-sided; set the init tick just outside the range
        int24 lower;
        int24 upper;
        int24 initTick;
        if (tokenIs0) {
            // token0 provided when price is BELOW range -> range sits above init tick
            lower = 0;
            upper = RANGE;
            initTick = -SPACING; // current tick < lower => all token0 (our token)
        } else {
            // token1 provided when price is ABOVE range -> range sits below init tick
            lower = -RANGE;
            upper = 0;
            initTick = SPACING; // current tick > upper => all token1 (our token)
        }
        uint160 sqrtPrice = TickMath.getSqrtPriceAtTick(initTick);

        try FACTORY.initializePool(key, sqrtPrice) {}
            catch {
            return false;
        }

        uint128 liq = tokenIs0
            ? LiquidityAmounts.getLiquidityForAmount0(
                TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), amount
            )
            : LiquidityAmounts.getLiquidityForAmount1(
                TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), amount
            );
        if (liq == 0) return false;

        try router.modifyLiquidity(
            key, IPoolManager.ModifyLiquidityParams(lower, upper, int256(uint256(liq)), bytes32(0)), bytes("")
        ) {
            return true;
        } catch {
            return false;
        }
    }
}
