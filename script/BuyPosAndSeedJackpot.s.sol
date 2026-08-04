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
    function balanceOf(address) external view returns (uint256);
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

/// @notice Buy CASHCAT + BRODIE on Uni V3, open ETH pairs on holdsum hook, seed token1.
/// @dev Env: DEPLOYER. Spends ~0.014 ETH total on buys; keep gas.
contract BuyPosAndSeedJackpot is Script {
    using PoolIdLibrary for PoolKey;

    IPoolManager internal constant PM = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    IFactory internal constant FACTORY = IFactory(0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9);
    address internal constant HOOK = 0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054;
    address internal constant LIQ = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;
    // Uni V3 SwapRouter on RH
    // SwapRouter wired to factory 0x1f7d… (CASHCAT/WETH v3 lives there)
    ISwapRouter internal constant V3 = ISwapRouter(0xD089eBB5609Dd1FE604E1f8ecd9B88Bd5d128713);
    IWETH internal constant WETH = IWETH(0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73);

    address internal constant CASHCAT = 0x020bfC650A365f8BB26819deAAbF3E21291018b4;
    address internal constant BRODIE = 0x45F82AC5d507e988f7406935da8eEfe495a360e0;

    uint24 internal constant V3_FEE = 10_000; // 1% pool for CASHCAT/WETH
    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 46_080;

    // tokens/ETH mids from Dexscreener (2026-08)
    uint160 internal constant CASHCAT_SQRT = 13459470169386195500996432494592; // ~28860 / ETH
    uint160 internal constant BRODIE_SQRT = 125333406565320682047137619378176; // ~2.5e6 / ETH

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        require(block.chainid == 4663, "not RH");

        vm.startBroadcast(deployer);

        uint256 buyEach = 0.006 ether;
        _buyV3(deployer, CASHCAT, buyEach, V3_FEE);
        // BRODIE WETH pool fee 10000 on dexscreener
        _buyV3(deployer, BRODIE, buyEach, V3_FEE);

        uint256 catBal = IERC20(CASHCAT).balanceOf(deployer);
        uint256 broBal = IERC20(BRODIE).balanceOf(deployer);
        console2.log("CASHCAT bal", catBal);
        console2.log("BRODIE bal", broBal);

        if (catBal > 0) {
            _openAndSeed(deployer, CASHCAT, CASHCAT_SQRT, catBal * 95 / 100, "CASHCAT");
        }
        if (broBal > 0) {
            _openAndSeed(deployer, BRODIE, BRODIE_SQRT, broBal * 95 / 100, "BRODIE");
        }

        vm.stopBroadcast();
    }

    function _buyV3(address recipient, address tokenOut, uint256 ethIn, uint24 fee) internal {
        WETH.deposit{value: ethIn}();
        WETH.approve(address(V3), ethIn);
        uint256 out = V3.exactInputSingle(
            ISwapRouter.ExactInputSingleParams({
                tokenIn: address(WETH),
                tokenOut: tokenOut,
                fee: fee,
                recipient: recipient,
                deadline: block.timestamp + 600,
                amountIn: ethIn,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: 0
            })
        );
        console2.log("bought", tokenOut);
        console2.log("amountOut", out);
    }

    function _openAndSeed(address deployer, address token, uint160 sqrtP, uint256 seedAmt, string memory label)
        internal
    {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(token),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(HOOK)
        });

        try FACTORY.initializePool(key, sqrtP) returns (int24 t) {
            console2.log(label, "init tick", uint256(int256(t)));
        } catch {
            console2.log(label, "already init or init fail - still seed");
        }

        int24 initTick = TickMath.getTickAtSqrtPrice(sqrtP);
        int24 tickUpper = _floorToSpacing(initTick) - SPACING;
        int24 tickLower = tickUpper - RANGE;
        int24 minU = _ceilToSpacing(TickMath.MIN_TICK);
        if (tickLower < minU) tickLower = minU;

        if (seedAmt == 0) {
            console2.log(label, "no seed");
            return;
        }

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(LIQ));
        IERC20(token).approve(address(router), seedAmt);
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

        PoolId id = key.toId();
        console2.log(label, "poolId");
        console2.logBytes32(PoolId.unwrap(id));
        console2.log(label, "seeded", seedAmt);
        console2.log(label, "liq", uint256(liq));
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
