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

interface IFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24);
}

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function symbol() external view returns (string memory);
}

/// @notice Open the missing Jackpot books: IOU/RH, WETH/IOU, WETH/RH, USDG/IOU, USDG/RH.
///         Init via factory (creator = deployer). Seed single-sided token1 when bag allows.
/// @dev Env: DEPLOYER. Optional LIQ_ROUTER.
contract LaunchMissingJackpotPairs is Script {
    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    // IOU-burnToken system (2026-08-03)
    IFactory internal constant FACTORY = IFactory(0xa23499C6e678956B222F032f99B88d80F1BA16F7);
    address internal constant HOOK = 0x3745B34D2AAE36258758FA3A0021c7eC406E6054;
    address internal constant DEFAULT_LIQ_ROUTER = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;

    address internal constant IOU = 0xf391999FACbEE613D4024191Dd31060540BF0bEd;
    address internal constant RH = 0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;

    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 46_080;

    // mids from Dexscreener 2026-08-03 (atomic currency1/currency0)
    // WETH/IOU: ~1.1078e8 IOU per WETH (18/18)
    uint160 internal constant WETH_IOU_SQRT = 833888265571547672537844201767710;
    // WETH/RH: ~3.13e7 RH per WETH
    uint160 internal constant WETH_RH_SQRT = 443245313560474507578056246950817;
    // RH/IOU: ~3.54 IOU per RH (18/18), c0=RH c1=IOU
    uint160 internal constant RH_IOU_SQRT = 149053882809810330044943962434;
    // USDG(6)/IOU(18): ~59347 IOU per USDG
    uint160 internal constant USDG_IOU_SQRT = 19300992018579943998034961270582990517;
    // USDG(6)/RH(18): ~16764 RH per USDG
    uint160 internal constant USDG_RH_SQRT = 10258275530261611055603564573775181555;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        address routerAddr = vm.envOr("LIQ_ROUTER", DEFAULT_LIQ_ROUTER);

        vm.startBroadcast(deployer);

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(routerAddr));
        if (address(router).code.length == 0) {
            router = new PoolModifyLiquidityTest(MANAGER);
            console2.log("deployed liq router", address(router));
        }

        // seed budgets: leave dust; use most of bag across token1 legs
        uint256 iouBal = IERC20Minimal(IOU).balanceOf(deployer);
        uint256 rhBal = IERC20Minimal(RH).balanceOf(deployer);
        uint256 wethBal = IERC20Minimal(WETH).balanceOf(deployer);

        // approve once
        if (iouBal > 0) IERC20Minimal(IOU).approve(address(router), type(uint256).max);
        if (rhBal > 0) IERC20Minimal(RH).approve(address(router), type(uint256).max);
        if (wethBal > 0) IERC20Minimal(WETH).approve(address(router), type(uint256).max);

        // 1) WETH / IOU  (c0=WETH, c1=IOU)
        _open(router, WETH, IOU, WETH_IOU_SQRT, iouBal / 3, "WETH/IOU");

        // 2) WETH / RH
        _open(router, WETH, RH, WETH_RH_SQRT, rhBal / 3, "WETH/RH");

        // 3) RH / IOU  (c0=RH, c1=IOU) — seed IOU as token1
        _open(router, RH, IOU, RH_IOU_SQRT, iouBal / 3, "RH/IOU");

        // 4) USDG / IOU  (init + seed IOU; no USDG bag)
        _open(router, USDG, IOU, USDG_IOU_SQRT, iouBal / 3, "USDG/IOU");

        // 5) USDG / RH
        _open(router, USDG, RH, USDG_RH_SQRT, rhBal / 3, "USDG/RH");

        vm.stopBroadcast();

        console2.log("remaining IOU", IERC20Minimal(IOU).balanceOf(deployer));
        console2.log("remaining RH", IERC20Minimal(RH).balanceOf(deployer));
        console2.log("remaining WETH", IERC20Minimal(WETH).balanceOf(deployer));
    }

    function _open(
        PoolModifyLiquidityTest router,
        address c0,
        address c1,
        uint160 sqrtPriceX96,
        uint256 seedAmount1,
        string memory label
    ) internal {
        require(c0 < c1, "unsorted pair");
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(c0),
            currency1: Currency.wrap(c1),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(HOOK)
        });

        try FACTORY.initializePool(key, sqrtPriceX96) returns (int24 t) {
            console2.log(label, "init tick", uint256(int256(t)));
        } catch {
            console2.log(label, "init skipped (exists or fail)");
        }

        if (seedAmount1 < 1e15) {
            // skip dust seeds for 18-dec tokens; still allow if USDG were c1 (not our case)
            console2.log(label, "seed skipped (amount too small)");
            return;
        }

        int24 initTick = TickMath.getTickAtSqrtPrice(sqrtPriceX96);
        int24 tickUpper = _floorToSpacing(initTick) - SPACING;
        int24 tickLower = tickUpper - RANGE;
        int24 minUsable = _ceilToSpacing(TickMath.MIN_TICK);
        if (tickLower < minUsable) tickLower = minUsable;

        uint128 liq = LiquidityAmounts.getLiquidityForAmount1(
            TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), seedAmount1
        );
        if (liq == 0) {
            console2.log(label, "seed zero liq");
            return;
        }

        try router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: int256(uint256(liq)),
                salt: bytes32(0)
            }),
            bytes("")
        ) {
            console2.log(label, "seeded amount1", seedAmount1);
            console2.log(label, "liquidity", uint256(liq));
        } catch {
            console2.log(label, "seed failed");
        }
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
