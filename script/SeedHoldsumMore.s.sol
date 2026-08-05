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

interface IHook {
    function poolCreators(bytes32) external view returns (address);
}

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface IWETH {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
    function withdraw(uint256) external;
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

/// @notice Dump bags + buy more POS into holdsum ETH pairs. Idempotent init.
contract SeedHoldsumMore is Script {
    using PoolIdLibrary for PoolKey;

    IFactory internal constant FACTORY = IFactory(0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9);
    IHook internal constant HOOK = IHook(0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054);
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

        // Spend spare ETH on buys; keep ~0.0015 for gas
        uint256 eth = deployer.balance;
        uint256 reserve = 0.0015 ether;
        if (eth > reserve + 0.0003 ether) {
            uint256 budget = eth - reserve;
            // 40% IOU (protocol mint book), 30% WALLET, 30% more CASHCAT
            _buy(deployer, IOU, budget * 40 / 100);
            _buy(deployer, WALLET, budget * 30 / 100);
            _buy(deployer, CASHCAT, budget * 30 / 100);
        }

        // Dump almost all bags into ETH pairs
        _seed(deployer, CASHCAT, CASHCAT_SQRT, "CASHCAT");
        _seed(deployer, BRODIE, BRODIE_SQRT, "BRODIE");
        _seed(deployer, IOU, IOU_SQRT, "IOU");
        _seed(deployer, WALLET, WALLET_SQRT, "WALLET");
        // no SINK — product books only (CASHCAT/BRODIE/IOU/WALLET)

        vm.stopBroadcast();
    }

    function _buy(address recipient, address tokenOut, uint256 ethIn) internal {
        if (ethIn < 1e12) return;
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
            console2.log("bought", tokenOut);
            console2.log("out", out);
        } catch {
            console2.log("buy fail", tokenOut);
            // refund WETH to ETH if stuck
            uint256 w = WETH.balanceOf(address(this));
            // WETH is on deployer after deposit from broadcast EOA — approve spent; leftover on deployer
        }
    }

    function _seed(address deployer, address token, uint160 sqrtP, string memory label) internal {
        uint256 bal = IERC20(token).balanceOf(deployer);
        if (bal < 1e15) {
            console2.log(label, "skip dust", bal);
            return;
        }
        // leave tiny dust for future txs
        uint256 amt = bal > 1e16 ? bal - 1e15 : bal;
        _seedAmt(token, sqrtP, amt, label);
    }

    function _seedAmt(address token, uint160 sqrtP, uint256 seedAmt, string memory label) internal {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(token),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(address(HOOK))
        });
        bytes32 pid = PoolId.unwrap(key.toId());

        if (HOOK.poolCreators(pid) == address(0)) {
            try FACTORY.initializePool(key, sqrtP) returns (int24 t) {
                console2.log(label, "init", uint256(int256(t)));
            } catch {
                console2.log(label, "init fail");
                return;
            }
        } else {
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
        // unique salt so re-seeds don't collide
        bytes32 salt = bytes32(uint256(block.timestamp));
        try router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: int256(uint256(liq)),
                salt: salt
            }),
            bytes("")
        ) {
            console2.log(label, "seeded");
            console2.logBytes32(pid);
            console2.log(label, "amt", seedAmt);
            console2.log(label, "L", uint256(liq));
        } catch {
            console2.log(label, "seed fail");
        }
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
