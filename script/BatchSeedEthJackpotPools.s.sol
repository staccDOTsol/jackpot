// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function symbol() external view returns (string memory);
}

/// @notice Seed many ETH/<token> Jackpot pools:
///   1) single-sided ETH above mid (sell inventory / flash fuel) — ETH_BUDGET split
///   2) if deployer holds the token, also single-sided token1 below mid (buy inventory)
/// @dev Env: DEPLOYER, PAIRS (comma token addresses), ETH_BUDGET (default 0.03 ether),
///      LIQ_ROUTER (optional), ETH_BAND_TICKS (default 12000), TOKEN_BAND_TICKS (default 46080).
contract BatchSeedEthJackpotPools is Script {
    using StateLibrary for IPoolManager;

    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    address internal constant DEFAULT_LIQ = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;

    int24 internal constant SPACING = 60;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        address[] memory pairs = vm.envAddress("PAIRS", ",");
        uint256 ethBudget = vm.envOr("ETH_BUDGET", uint256(0.03 ether));
        address routerAddr = vm.envOr("LIQ_ROUTER", DEFAULT_LIQ);
        int24 ethBand = int24(int256(vm.envOr("ETH_BAND_TICKS", uint256(12_000))));
        int24 tokenBand = int24(int256(vm.envOr("TOKEN_BAND_TICKS", uint256(46_080))));

        require(pairs.length > 0, "no pairs");
        // leave a little gas cushion if budget is whole balance
        uint256 bal = deployer.balance;
        if (ethBudget + 0.002 ether > bal) {
            require(bal > 0.003 ether, "ETH too low");
            ethBudget = bal - 0.002 ether;
        }
        uint256 per = ethBudget / pairs.length;
        require(per > 0, "per-pool ETH 0");

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(routerAddr));

        vm.startBroadcast(deployer);

        uint256 ethOk;
        uint256 tokOk;
        for (uint256 i = 0; i < pairs.length; i++) {
            address token = pairs[i];
            if (token == address(0)) continue;

            PoolKey memory key = PoolKey({
                currency0: Currency.wrap(address(0)),
                currency1: Currency.wrap(token),
                fee: 0,
                tickSpacing: SPACING,
                hooks: IHooks(HOOK)
            });

            // Library read — uninit pools return sqrtP=0 (no revert).
            (uint160 sqrtP, int24 tick,,) = MANAGER.getSlot0(key.toId());
            if (sqrtP == 0) {
                console2.log("skip uninit", token);
                continue;
            }

            // --- ETH single-sided ABOVE mid (adaptive band if wide range → L=0) ---
            int24 center = _floorToSpacing(tick);
            int24 maxU = TickMath.maxUsableTick(SPACING);
            bool ethDone = false;
            // Prefer tight bands first so small ETH budgets still produce L > 0 at wild mids.
            int24[4] memory bands = [int24(1_200), int24(3_600), int24(12_000), ethBand];
            for (uint256 b = 0; b < bands.length && !ethDone; b++) {
                int24 band = bands[b];
                if (band <= 0) continue;
                int24 ethLower = center + SPACING;
                int24 ethUpper = ethLower + band;
                if (ethUpper > maxU) ethUpper = maxU;
                // If no room above mid (tick near ceiling), put ETH BELOW mid instead
                // (price above range ⇒ all token0 still holds when range is above… wait:
                //  price BELOW range ⇒ all currency0. So range must sit above current tick.)
                if (ethLower >= ethUpper) {
                    // try just under max: still need ethLower > tick
                    ethLower = _floorToSpacing(maxU - band);
                    if (ethLower <= center) ethLower = center + SPACING;
                    ethUpper = ethLower + band;
                    if (ethUpper > maxU) ethUpper = maxU;
                }
                if (ethLower >= ethUpper || ethLower <= center) continue;

                uint128 liq0 = LiquidityAmounts.getLiquidityForAmount0(
                    TickMath.getSqrtPriceAtTick(ethLower),
                    TickMath.getSqrtPriceAtTick(ethUpper),
                    per
                );
                if (liq0 == 0) continue;

                try router.modifyLiquidity{value: per}(
                    key,
                    IPoolManager.ModifyLiquidityParams({
                        tickLower: ethLower,
                        tickUpper: ethUpper,
                        liquidityDelta: int256(uint256(liq0)),
                        salt: bytes32(uint256(2 + b))
                    }),
                    bytes("")
                ) {
                    ethOk++;
                    ethDone = true;
                    console2.log("ETH seeded", token, per);
                } catch {
                    console2.log("ETH seed fail band", token, uint256(int256(band)));
                }
            }
            if (!ethDone) console2.log("skip eth no L", token);

            // --- token1 single-sided BELOW mid if bag ---
            uint256 tbal = IERC20Minimal(token).balanceOf(deployer);
            // leave dust; seed up to 90% of bag
            uint256 seedAmt = (tbal * 90) / 100;
            if (seedAmt > 0) {
                int24 tokUpper = center - SPACING;
                int24 tokLower = tokUpper - tokenBand;
                int24 minL = TickMath.minUsableTick(SPACING);
                if (tokLower < minL) tokLower = minL;
                if (tokLower < tokUpper) {
                    uint128 liq1 = LiquidityAmounts.getLiquidityForAmount1(
                        TickMath.getSqrtPriceAtTick(tokLower),
                        TickMath.getSqrtPriceAtTick(tokUpper),
                        seedAmt
                    );
                    if (liq1 > 0) {
                        IERC20Minimal(token).approve(address(router), seedAmt);
                        try router.modifyLiquidity(
                            key,
                            IPoolManager.ModifyLiquidityParams({
                                tickLower: tokLower,
                                tickUpper: tokUpper,
                                liquidityDelta: int256(uint256(liq1)),
                                salt: bytes32(uint256(3))
                            }),
                            bytes("")
                        ) {
                            tokOk++;
                            console2.log("token seeded", token, seedAmt);
                        } catch {
                            console2.log("token seed fail", token);
                        }
                    }
                }
            }
        }

        vm.stopBroadcast();
        console2.log("ETH seeds ok", ethOk);
        console2.log("token seeds ok", tokOk);
        console2.log("per-pool ETH", per);
        console2.log("remaining ETH", deployer.balance);
    }

    function _floorToSpacing(int24 tick) internal pure returns (int24) {
        int24 c = tick / SPACING;
        if (tick < 0 && tick % SPACING != 0) c -= 1;
        return c * SPACING;
    }
}
