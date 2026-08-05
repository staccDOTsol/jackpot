// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface IFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24);
}

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function symbol() external view returns (string memory);
}

interface IWETH {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

interface ISwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice Buy POS + deepen holdsum ETH pairs (real single-sided liq).
contract BatchSeedHoldsum is Script {
    using PoolIdLibrary for PoolKey;

    IFactory internal constant FACTORY = IFactory(0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9);
    address internal constant HOOK = 0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054;
    address internal constant LIQ = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;
    ISwapRouter internal constant V3 = ISwapRouter(0xD089eBB5609Dd1FE604E1f8ecd9B88Bd5d128713);
    IWETH internal constant WETH = IWETH(0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73);

    address internal constant CASHCAT = 0x020bfC650A365f8BB26819deAAbF3E21291018b4;
    address internal constant BRODIE = 0x45F82AC5d507e988f7406935da8eEfe495a360e0;
    address internal constant IOU = 0xf391999FACbEE613D4024191Dd31060540BF0bEd;
    address internal constant WALLET = 0x0339f5459FC690aC85F1782e15782A151b4A9E1b;
    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 46_080;
    uint24 internal constant V3_FEE = 10_000;

    uint160 internal constant CASHCAT_SQRT = 13459470169386195500996432494592;
    uint160 internal constant BRODIE_SQRT = 125333406565320682047137619378176;
    uint160 internal constant IOU_SQRT = 853199102779016749018269972601239;
    uint160 internal constant WALLET_SQRT = 52820823955384106964681552373760;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        require(block.chainid == 4663, "not RH");
        vm.startBroadcast(deployer);

        // spend most spare ETH on buys; leave ~0.002 for gas
        uint256 eth = deployer.balance;
        uint256 reserve = 0.002 ether;
        if (eth > reserve + 0.001 ether) {
            uint256 budget = eth - reserve;
            uint256 per = budget / 3;
            if (per > 0) {
                _buy(deployer, IOU, per);
                _buy(deployer, WALLET, per);
                _buy(deployer, CASHCAT, per);
            }
        }

        _seedAll(deployer, CASHCAT, CASHCAT_SQRT, "CASHCAT");
        _seedAll(deployer, BRODIE, BRODIE_SQRT, "BRODIE");
        _seedAll(deployer, IOU, IOU_SQRT, "IOU");
        _seedAll(deployer, WALLET, WALLET_SQRT, "WALLET");
        // no SINK — product books only

        vm.stopBroadcast();
    }

    function _buy(address recipient, address tokenOut, uint256 ethIn) internal {
        if (ethIn == 0) return;
        WETH.deposit{value: ethIn}();
        WETH.approve(address(V3), ethIn);
        try V3.exactInputSingle(
            ISwapRouter.ExactInputSingleParams({
                tokenIn: address(WETH),
                tokenOut: tokenOut,
                fee: V3_FEE,
                recipient: recipient,
                deadline: block.timestamp + 600,
                amountIn: ethIn,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: 0
            })
        ) returns (uint256 out) {
            console2.log("bought", tokenOut, out);
        } catch {
            console2.log("buy failed", tokenOut);
        }
    }

    function _seedAll(address deployer, address token, uint160 sqrtP, string memory label) internal {
        uint256 bal = IERC20(token).balanceOf(deployer);
        if (bal < 1e15) {
            console2.log(label, "skip dust");
            return;
        }
        _openAndSeed(token, sqrtP, bal * 98 / 100, label);
    }

    function _openAndSeed(address token, uint160 sqrtP, uint256 seedAmt, string memory label) internal {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(token),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(HOOK)
        });
        try FACTORY.initializePool(key, sqrtP) returns (int24 t) {
            console2.log(label, "init", uint256(int256(t)));
        } catch {
            console2.log(label, "exists");
        }

        int24 initTick = TickMath.getTickAtSqrtPrice(sqrtP);
        int24 tickUpper = _floor(initTick) - SPACING;
        int24 tickLower = tickUpper - RANGE;
        int24 minU = _ceil(TickMath.MIN_TICK);
        if (tickLower < minU) tickLower = minU;

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(LIQ));
        IERC20(token).approve(address(router), seedAmt);
        uint128 liq = LiquidityAmounts.getLiquidityForAmount1(
            TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), seedAmt
        );
        if (liq == 0) {
            console2.log(label, "liq0");
            return;
        }
        router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: int256(uint256(liq)),
                salt: bytes32(uint256(1))
            }),
            bytes("")
        );
        console2.log(label, "seeded");
        console2.logBytes32(PoolId.unwrap(key.toId()));
        console2.log(label, "amt", seedAmt);
        console2.log(label, "L", uint256(liq));
    }

    function _floor(int24 tick) internal pure returns (int24) {
        int24 c = tick / SPACING;
        if (tick < 0 && tick % SPACING != 0) c--;
        return c * SPACING;
    }

    function _ceil(int24 tick) internal pure returns (int24) {
        int24 f = _floor(tick);
        return f == tick ? tick : f + SPACING;
    }
}
