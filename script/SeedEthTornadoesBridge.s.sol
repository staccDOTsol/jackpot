// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24);
}

interface IHook {
    function poolCreators(bytes32) external view returns (address);
}

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice Open + seed ETH/TORNADOES on the jackpot hook so multi-hop flash unlocks
///         every mint that only pairs with TORNADOES (the hub for ~60 books).
/// @dev Flow: ETH→CASHCAT→TORNADOES, init ETH/TORNADOES, seed token1 single-sided.
contract SeedEthTornadoesBridge is Script {
    using PoolIdLibrary for PoolKey;

    IFactory internal constant FACTORY = IFactory(0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9);
    IHook internal constant HOOK = IHook(0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054);
    address internal constant LIQ = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;
    address internal constant SWAP = 0x1EeFD34222db4d85b660c6C876526337BE293160;

    address internal constant CASHCAT = 0x020bfC650A365f8BB26819deAAbF3E21291018b4;
    address internal constant TORNADOES = 0x807533834164B770Fc5150DFF67a7392c717cd1E;

    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 46_080;

    /// @dev ~same ballpark as other meme books; adjust if needed after first swaps.
    uint160 internal constant TORNADOES_SQRT = 13459470169386195500996432494592;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        require(block.chainid == 4663, "not RH");
        vm.startBroadcast(pk);

        uint256 ethBal = deployer.balance;
        console2.log("ETH bal", ethBal);
        // keep gas; spend rest on bridge seed
        uint256 reserve = 0.003 ether;
        require(ethBal > reserve + 0.002 ether, "need more ETH");
        uint256 budget = ethBal - reserve;

        // 1) ETH → CASHCAT
        PoolKey memory ethCash = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(CASHCAT),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(address(HOOK))
        });
        uint256 buyEth = budget * 70 / 100;
        _swapEthIn(ethCash, buyEth);
        uint256 cashBal = IERC20(CASHCAT).balanceOf(deployer);
        console2.log("CASHCAT got", cashBal);

        // 2) CASHCAT → TORNADOES (cashcat is c0)
        if (cashBal > 0) {
            PoolKey memory cashTorn = PoolKey({
                currency0: Currency.wrap(CASHCAT),
                currency1: Currency.wrap(TORNADOES),
                fee: 0,
                tickSpacing: SPACING,
                hooks: IHooks(address(HOOK))
            });
            _swapTokenIn(cashTorn, true, cashBal);
        }
        uint256 tornBal = IERC20(TORNADOES).balanceOf(deployer);
        console2.log("TORNADOES got", tornBal);

        // 3) Init ETH/TORNADOES + seed single-sided TORNADOES (enables ETH→TORN multi-hop)
        PoolKey memory ethTorn = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(TORNADOES),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(address(HOOK))
        });
        bytes32 pid = PoolId.unwrap(ethTorn.toId());
        if (HOOK.poolCreators(pid) == address(0)) {
            int24 t = FACTORY.initializePool(ethTorn, TORNADOES_SQRT);
            console2.log("ETH/TORNADOES init tick", uint256(int256(t)));
        } else {
            console2.log("ETH/TORNADOES already exists");
        }

        if (tornBal > 1e15) {
            uint256 seedAmt = tornBal * 95 / 100;
            _seedToken1(ethTorn, TORNADOES_SQRT, seedAmt);
        }

        // 4) Also put remaining ETH as single-sided amount0 above mid for extra ETH→token depth
        uint256 ethLeft = deployer.balance;
        if (ethLeft > reserve + 0.0005 ether) {
            uint256 ethSeed = ethLeft - reserve;
            _seedEth0(ethTorn, TORNADOES_SQRT, ethSeed);
        }

        console2.log("done. poolId");
        console2.logBytes32(pid);
        console2.log("final TORNADOES", IERC20(TORNADOES).balanceOf(deployer));
        console2.log("final ETH", deployer.balance);

        vm.stopBroadcast();
    }

    function _swapEthIn(PoolKey memory key, uint256 ethIn) internal {
        if (ethIn == 0) return;
        PoolSwapTest router = PoolSwapTest(payable(SWAP));
        try router.swap{value: ethIn}(
            key,
            IPoolManager.SwapParams({
                zeroForOne: true,
                amountSpecified: -int256(ethIn),
                sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            bytes("")
        ) {
            console2.log("swap ETH ok", ethIn);
        } catch {
            console2.log("swap ETH fail", ethIn);
        }
    }

    function _swapTokenIn(PoolKey memory key, bool zeroForOne, uint256 amountIn) internal {
        if (amountIn == 0) return;
        address tokenIn = zeroForOne ? Currency.unwrap(key.currency0) : Currency.unwrap(key.currency1);
        IERC20(tokenIn).approve(SWAP, amountIn);
        PoolSwapTest router = PoolSwapTest(payable(SWAP));
        try router.swap(
            key,
            IPoolManager.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            bytes("")
        ) {
            console2.log("swap token ok", amountIn);
        } catch {
            console2.log("swap token fail", amountIn);
        }
    }

    function _seedToken1(PoolKey memory key, uint160 sqrtP, uint256 seedAmt) internal {
        int24 initTick = TickMath.getTickAtSqrtPrice(sqrtP);
        int24 tickUpper = _floor(initTick) - SPACING;
        int24 tickLower = tickUpper - RANGE;
        int24 minU = _ceil(TickMath.MIN_TICK);
        if (tickLower < minU) tickLower = minU;

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(LIQ));
        address token = Currency.unwrap(key.currency1);
        IERC20(token).approve(LIQ, seedAmt);
        uint128 liq = LiquidityAmounts.getLiquidityForAmount1(
            TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), seedAmt
        );
        if (liq == 0) {
            console2.log("token1 liq0");
            return;
        }
        try router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: int256(uint256(liq)),
                salt: bytes32(uint256(block.timestamp))
            }),
            bytes("")
        ) {
            console2.log("seeded TORNADOES", seedAmt);
            console2.log("L", uint256(liq));
        } catch {
            console2.log("seed TORNADOES fail");
        }
    }

    function _seedEth0(PoolKey memory key, uint160 sqrtP, uint256 ethAmt) internal {
        int24 initTick = TickMath.getTickAtSqrtPrice(sqrtP);
        int24 tickLower = _ceil(initTick) + SPACING;
        int24 tickUpper = tickLower + RANGE;
        int24 maxU = _floor(TickMath.MAX_TICK);
        if (tickUpper > maxU) tickUpper = maxU;

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(LIQ));
        uint128 liq = LiquidityAmounts.getLiquidityForAmount0(
            TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), ethAmt
        );
        if (liq == 0) {
            console2.log("eth0 liq0");
            return;
        }
        try router.modifyLiquidity{value: ethAmt}(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: int256(uint256(liq)),
                salt: bytes32(uint256(block.timestamp + 1))
            }),
            bytes("")
        ) {
            console2.log("seeded ETH", ethAmt);
            console2.log("L", uint256(liq));
        } catch {
            console2.log("seed ETH fail");
        }
    }

    function _floor(int24 tick) internal pure returns (int24) {
        int24 c = tick / SPACING;
        if (tick < 0 && tick % SPACING != 0) c--;
        return c * SPACING;
    }

    function _ceil(int24 tick) internal pure returns (int24) {
        int24 f = _floor(tick);
        return f == tick ? f : f + SPACING;
    }
}
