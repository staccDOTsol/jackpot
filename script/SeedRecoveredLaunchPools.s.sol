// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint96} from "@uniswap/v4-core/src/libraries/FixedPoint96.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {Math} from "openzeppelin-contracts/contracts/utils/math/Math.sol";

interface IERC20Minimal {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function symbol() external view returns (string memory);
}

interface IPoolCreatorFactory {
    function initializePool(PoolKey calldata key, uint160 sqrtPriceX96) external returns (int24);
}

interface IAuctionView {
    function token() external view returns (address);
    function currency() external view returns (address);
    function lbpInitializationParams()
        external
        view
        returns (uint256 initialPriceX96, uint256 tokensSold, uint256 currencyRaised);
}

/// @notice Open Jackpot pools for failed LBP migrates at auction-final price.
/// @dev Bags live on staccoverflow.eth = BAG_HOLDER (FundsRecovered recipient).
///      Key file default: $HOME/staccoverflow.eth (64-hex, optional 0x).
///      NOT the jackpot-crank/operator key.
///
///   PHASE=1 forge script script/SeedRecoveredLaunchPools.s.sol:SeedRecoveredLaunchPools \
///     --rpc-url $ROBINHOOD_RPC_URL --broadcast -vvvv
///   PHASE=2 …  # after price check OK
///
/// Optional: PRIVATE_KEY=0x… overrides the file.
contract SeedRecoveredLaunchPools is Script {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IPoolManager internal constant MANAGER = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    /// New self-serve JackpotHook (prepareFromInitializer)
    address internal constant HOOK = 0x2f518fE10B762998C9894b9137c6EC6BC4016054;
    IPoolCreatorFactory internal constant FACTORY =
        IPoolCreatorFactory(0x6c592465D0168ADB43635Ad5C3F7EC98922CD02e);
    address internal constant LIQ = 0xeb0C3C403A64069659D3Ee39a6fC538351a8c456;
    address internal constant IOU = 0xf391999FACbEE613D4024191Dd31060540BF0bEd;

    address internal constant SHEEESH_INIT = 0x8AA01a8CD663A1976219Fadcd1Fba6100b8f18bb;
    address internal constant FROG_INIT = 0x33C5002B64EFE4E63c7C76b9A1e992d686bD5172;

    /// staccoverflow.eth — FundsRecovered recipient; holds ~500M+ frog2/sheeesh + raised ETH/IOU
    address internal constant BAG_HOLDER = 0x26E8134eCC3af5cCE32f34B03E7BD2f318B25158;

    int24 internal constant SPACING = 60;
    uint256 internal constant Q192 = 1 << 192;

    function run() external {
        uint256 phase = vm.envOr("PHASE", uint256(1));

        // Key: PRIVATE_KEY env OR $HOME/staccoverflow.eth file
        uint256 pk = _loadBagKey();
        address deployer = vm.addr(pk);
        require(deployer == BAG_HOLDER, "wrong key: need staccoverflow.eth 0x26E8... (has mint bags)");

        // Auction final prices (currency-per-token Q96) from CCA lbpInitializationParams
        (uint256 sheeeshPx,, uint256 sheeeshRaised) = IAuctionView(SHEEESH_INIT).lbpInitializationParams();
        address sheeeshTok = IAuctionView(SHEEESH_INIT).token();
        (uint256 frogPx,, uint256 frogRaised) = IAuctionView(FROG_INIT).lbpInitializationParams();
        address frogTok = IAuctionView(FROG_INIT).token();

        // Preflight: bags on this wallet
        uint256 frogBal = IERC20Minimal(frogTok).balanceOf(deployer);
        uint256 sheeBal = IERC20Minimal(sheeeshTok).balanceOf(deployer);
        uint256 iouBal = IERC20Minimal(IOU).balanceOf(deployer);
        console2.log("=== BAG HOLDER staccoverflow.eth ===");
        console2.log("signer", deployer);
        console2.log("frog2 bal", frogBal);
        console2.log("sheeesh bal", sheeBal);
        console2.log("IOU bal", iouBal);
        console2.log("ETH bal", deployer.balance);
        require(frogBal > 1e24 && sheeBal > 1e24, "mint bags missing on signer");
        require(deployer.balance > 0.01 ether, "need ETH for gas + seed");

        // ETH (0) < sheeesh token → currency is currency0 → INVERT for v4
        bool sheeeshCurIs0 = address(0) < sheeeshTok;
        uint160 sheeeshSqrt = _sqrtFromAuctionPrice(sheeeshPx, sheeeshCurIs0);

        // frog2 token < IOU → currency is currency1 → NO invert
        bool frogCurIs0 = IOU < frogTok;
        uint160 frogSqrt = _sqrtFromAuctionPrice(frogPx, frogCurIs0);

        console2.log("=== PRICE SANITY ===");
        console2.log("sheeesh currencyIs0", sheeeshCurIs0);
        console2.log("sheeesh priceX96", sheeeshPx);
        console2.log("sheeesh sqrtPriceX96", uint256(sheeeshSqrt));
        console2.log("sheeesh init tick", int256(TickMath.getTickAtSqrtPrice(sheeeshSqrt)));
        console2.log("sheeesh raised wei", sheeeshRaised);
        console2.log("frog currencyIs0", frogCurIs0);
        console2.log("frog priceX96", frogPx);
        console2.log("frog sqrtPriceX96", uint256(frogSqrt));
        console2.log("frog init tick", int256(TickMath.getTickAtSqrtPrice(frogSqrt)));
        console2.log("frog raised wei", frogRaised);

        // Cross-check: encode back approximate quote-per-token
        _logImpliedQuotePerToken("sheeesh", sheeeshSqrt, sheeeshCurIs0);
        _logImpliedQuotePerToken("frog2", frogSqrt, frogCurIs0);

        PoolModifyLiquidityTest router = PoolModifyLiquidityTest(payable(LIQ));

        // Broadcast AS bag holder (PRIVATE_KEY = staccoverflow.eth)
        vm.startBroadcast(pk);

        // --- SHEEESH / ETH ---
        {
            address c0 = address(0);
            address c1 = sheeeshTok;
            require(c0 < c1, "sheeesh order");
            PoolKey memory key = PoolKey({
                currency0: Currency.wrap(c0),
                currency1: Currency.wrap(c1),
                fee: 0,
                tickSpacing: SPACING,
                hooks: IHooks(HOOK)
            });

            (uint160 existing,,,) = MANAGER.getSlot0(key.toId());
            if (existing == 0) {
                int24 t = FACTORY.initializePool(key, sheeeshSqrt);
                console2.log("sheeesh INIT tick", int256(t));
            } else {
                console2.log("sheeesh already init sqrt", uint256(existing));
                console2.log("sheeesh tick", int256(TickMath.getTickAtSqrtPrice(existing)));
            }

            (uint160 sqrtNow, int24 tickNow,,) = MANAGER.getSlot0(key.toId());
            require(sqrtNow != 0, "sheeesh uninit");
            // price must match auction within ~1 tick band of our target
            int24 want = TickMath.getTickAtSqrtPrice(sheeeshSqrt);
            int24 got = tickNow;
            int24 dt = got > want ? got - want : want - got;
            console2.log("sheeesh tick delta vs auction", int256(dt));
            require(dt <= 120, "sheeesh price off >2 spacings - abort");

            uint256 ethIn;
            uint256 tokIn;
            uint256 balTok = IERC20Minimal(sheeeshTok).balanceOf(deployer);
            if (phase == 1) {
                ethIn = vm.envOr("TINY_ETH_WEI", uint256(1e14)); // 0.0001 ETH
                tokIn = FullMath.mulDiv(ethIn, uint256(1) << 96, sheeeshPx);
                if (tokIn > 1e24) tokIn = 1e24;
                console2.log("PHASE1 sheeesh ethIn", ethIn);
                console2.log("PHASE1 sheeesh tokIn", tokIn);
            } else if (phase == 2) {
                uint256 bps = vm.envOr("SCALE_ETH_BPS", uint256(2500));
                ethIn = sheeeshRaised * bps / 10_000;
                if (ethIn > deployer.balance / 2) ethIn = deployer.balance / 4;
                tokIn = FullMath.mulDiv(ethIn, uint256(1) << 96, sheeeshPx);
                if (tokIn > balTok / 10) tokIn = balTok / 10;
                console2.log("PHASE2 sheeesh ethIn", ethIn);
                console2.log("PHASE2 sheeesh tokIn", tokIn);
            } else {
                // PHASE 3 FULL: rest of raise (wallet ETH - gas) + balanced tokens at auction mid
                // + remaining LP-style supply as token-only BELOW mid (does not move price)
                require(deployer.balance > 0.02 ether, "need ETH");
                ethIn = deployer.balance - 0.02 ether; // leave gas
                // cap at auction raised remaining headroom
                if (ethIn > sheeeshRaised) ethIn = sheeeshRaised;
                tokIn = FullMath.mulDiv(ethIn, uint256(1) << 96, sheeeshPx); // balanced @ mid
                if (tokIn > balTok / 2) tokIn = balTok / 2;
                console2.log("PHASE3 FULL sheeesh ethIn (raise)", ethIn);
                console2.log("PHASE3 FULL sheeesh tokIn balanced", tokIn);
            }

            IERC20Minimal(sheeeshTok).approve(LIQ, type(uint256).max);
            _seedTwoSided(router, key, ethIn, tokIn, true);

            // PHASE 3: dump remaining recovered supply as single-sided token BELOW mid
            if (phase >= 3) {
                uint256 left = IERC20Minimal(sheeeshTok).balanceOf(deployer);
                // keep dust; seed most remaining bag as sell-side depth under mid
                uint256 supplyIn = left > 1e24 ? left - 1e24 : 0;
                if (supplyIn > 0) {
                    console2.log("PHASE3 sheeesh supply-only BELOW mid", supplyIn);
                    _seedTokenBelowMid(router, key, supplyIn, false);
                }
            }
        }

        // --- FROG2 / IOU ---
        {
            address c0 = frogTok < IOU ? frogTok : IOU;
            address c1 = frogTok < IOU ? IOU : frogTok;
            require(c0 < c1, "frog order");
            PoolKey memory key = PoolKey({
                currency0: Currency.wrap(c0),
                currency1: Currency.wrap(c1),
                fee: 0,
                tickSpacing: SPACING,
                hooks: IHooks(HOOK)
            });

            (uint160 existing,,,) = MANAGER.getSlot0(key.toId());
            if (existing == 0) {
                int24 t = FACTORY.initializePool(key, frogSqrt);
                console2.log("frog2 INIT tick", int256(t));
            } else {
                console2.log("frog2 already init sqrt", uint256(existing));
            }

            (uint160 sqrtNow, int24 tickNow,,) = MANAGER.getSlot0(key.toId());
            require(sqrtNow != 0, "frog uninit");
            int24 want = TickMath.getTickAtSqrtPrice(frogSqrt);
            int24 dt = tickNow > want ? tickNow - want : want - tickNow;
            console2.log("frog2 tick delta vs auction", int256(dt));
            require(dt <= 120, "frog2 price off >2 spacings - abort");

            uint256 iouIn;
            uint256 tokIn;
            uint256 balT = IERC20Minimal(frogTok).balanceOf(deployer);
            uint256 balI = IERC20Minimal(IOU).balanceOf(deployer);
            if (phase == 1) {
                iouIn = vm.envOr("TINY_IOU_WEI", uint256(1e16)); // 0.01 IOU
                tokIn = FullMath.mulDiv(iouIn, uint256(1) << 96, frogPx);
                if (tokIn > 1e25) tokIn = 1e25;
                console2.log("PHASE1 frog iouIn", iouIn);
                console2.log("PHASE1 frog tokIn", tokIn);
            } else if (phase == 2) {
                uint256 bps = vm.envOr("SCALE_IOU_BPS", uint256(10_000));
                iouIn = frogRaised * bps / 10_000;
                if (iouIn == 0) iouIn = frogRaised;
                tokIn = FullMath.mulDiv(iouIn, uint256(1) << 96, frogPx);
                if (iouIn > balI / 2) iouIn = balI / 2;
                if (tokIn > balT / 10) tokIn = balT / 10;
                console2.log("PHASE2 frog iouIn", iouIn);
                console2.log("PHASE2 frog tokIn", tokIn);
            } else {
                // PHASE 3 FULL: auction raise IOU (capped by bal) + balanced frog2 @ mid
                // + remaining recovered supply as token-only BELOW mid
                iouIn = frogRaised;
                if (iouIn > balI / 2) iouIn = balI / 2;
                if (iouIn == 0 && balI > 1e18) iouIn = 1e18; // min 1 IOU if raise already seeded
                tokIn = FullMath.mulDiv(iouIn > 0 ? iouIn : uint256(1e18), uint256(1) << 96, frogPx);
                if (tokIn > balT / 2) tokIn = balT / 2;
                console2.log("PHASE3 FULL frog iouIn (raise)", iouIn);
                console2.log("PHASE3 FULL frog tokIn balanced", tokIn);
            }

            IERC20Minimal(frogTok).approve(LIQ, type(uint256).max);
            IERC20Minimal(IOU).approve(LIQ, type(uint256).max);

            // amount0/1 assignment by order
            bool iouIs0 = IOU < frogTok;
            if (iouIn > 0 && tokIn > 0) {
                if (iouIs0) {
                    _seedTwoSided(router, key, iouIn, tokIn, false);
                } else {
                    _seedTwoSided(router, key, tokIn, iouIn, false);
                }
            }

            if (phase >= 3) {
                uint256 left = IERC20Minimal(frogTok).balanceOf(deployer);
                uint256 supplyIn = left > 1e24 ? left - 1e24 : 0;
                if (supplyIn > 0) {
                    console2.log("PHASE3 frog2 supply-only ABOVE mid", supplyIn);
                    // frog is c0: range ABOVE tick => all token0 (frog inventory)
                    _seedTokenAboveMid(router, key, supplyIn, true);
                }
            }
        }

        // Final slot0 report
        _report("sheeesh", address(0), sheeeshTok, sheeeshSqrt);
        _report("frog2", frogTok < IOU ? frogTok : IOU, frogTok < IOU ? IOU : frogTok, frogSqrt);

        vm.stopBroadcast();
    }

    /// @dev Uniswap TokenPricing: auction priceX96 is currency-per-token Q96.
    function _sqrtFromAuctionPrice(uint256 priceX96, bool currencyIsCurrency0)
        internal
        pure
        returns (uint160 sqrtPriceX96)
    {
        require(priceX96 != 0, "price0");
        uint256 priceX192;
        if (currencyIsCurrency0) {
            // invert → currency1/currency0 = token/currency
            priceX192 = FullMath.mulDiv(Q192, FixedPoint96.Q96, priceX96);
        } else {
            priceX192 = priceX96 << FixedPoint96.RESOLUTION;
        }
        sqrtPriceX96 = uint160(Math.sqrt(priceX192));
        require(
            sqrtPriceX96 >= TickMath.MIN_SQRT_PRICE && sqrtPriceX96 <= TickMath.MAX_SQRT_PRICE, "sqrt bounds"
        );
    }

    function _logImpliedQuotePerToken(string memory label, uint160 sqrtP, bool currencyIs0) internal pure {
        // reconstruct rough currency-per-token from sqrt
        // price01 = (sqrtP/2^96)^2 = token1/token0
        uint256 price01X192 = uint256(sqrtP) * uint256(sqrtP); // Q192 of token1/token0
        uint256 quotePerTokenX96;
        if (currencyIs0) {
            // currency=c0, token=c1 → currency/token = c0/c1 = 1/price01
            // as Q96: 2^192 / (price01 as Q192 / 2^96) wait: price01 = price01X192/2^192
            // c0/c1 = 2^192/price01X192 → Q96 form: (2^192/price01X192)*2^96 / 2^96 = 2^288/price01X192... messy
            // quotePerToken ≈ 2^192 / (price01X192 / 2^96) no
            // c0/c1 = 1/(c1/c0) = 2^192/price01X192 (dimensionless), * 1 as absolute
            quotePerTokenX96 = FullMath.mulDiv(uint256(1) << 96, uint256(1) << 192, price01X192);
        } else {
            // currency=c1, token=c0 → currency/token = c1/c0 = price01
            quotePerTokenX96 = price01X192 >> 96; // Q96
        }
        console2.log(label, "implied quote/token Q96", quotePerTokenX96);
    }

    /// @dev Token-only depth BELOW mid: for token as currency1 (ETH/sheeesh), range under tick => all token1.
    function _seedTokenBelowMid(
        PoolModifyLiquidityTest router,
        PoolKey memory key,
        uint256 amount1,
        bool amount0IsNative
    ) internal {
        (uint160 sqrtP, int24 tick,,) = MANAGER.getSlot0(key.toId());
        int24 center = _floorToSpacing(tick);
        int24 upper = center - SPACING;
        int24 lower = upper - SPACING * 500; // wide sell inventory below mid
        int24 minU = _ceilToSpacing(TickMath.MIN_TICK);
        if (lower < minU) lower = minU;
        require(lower < upper, "below range");
        uint128 liq = LiquidityAmounts.getLiquidityForAmount1(
            TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), amount1
        );
        require(liq > 0, "zero L below");
        console2.log("below-mid L", uint256(liq));
        if (amount0IsNative) {
            router.modifyLiquidity{value: 0}(
                key,
                IPoolManager.ModifyLiquidityParams({
                    tickLower: lower, tickUpper: upper, liquidityDelta: int256(uint256(liq)), salt: bytes32(uint256(31))
                }),
                bytes("")
            );
        } else {
            router.modifyLiquidity(
                key,
                IPoolManager.ModifyLiquidityParams({
                    tickLower: lower, tickUpper: upper, liquidityDelta: int256(uint256(liq)), salt: bytes32(uint256(31))
                }),
                bytes("")
            );
        }
        sqrtP; // silence
    }

    /// @dev Token-only depth ABOVE mid: for token as currency0 (frog2/IOU), range above tick => all token0.
    function _seedTokenAboveMid(
        PoolModifyLiquidityTest router,
        PoolKey memory key,
        uint256 amount0,
        bool /* amount0IsToken */
    ) internal {
        (, int24 tick,,) = MANAGER.getSlot0(key.toId());
        int24 center = _floorToSpacing(tick);
        int24 lower = center + SPACING;
        int24 upper = lower + SPACING * 500;
        int24 maxU = TickMath.maxUsableTick(SPACING);
        if (upper > maxU) upper = maxU;
        require(lower < upper, "above range");
        uint128 liq = LiquidityAmounts.getLiquidityForAmount0(
            TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), amount0
        );
        require(liq > 0, "zero L above");
        console2.log("above-mid L", uint256(liq));
        router.modifyLiquidity(
            key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: lower, tickUpper: upper, liquidityDelta: int256(uint256(liq)), salt: bytes32(uint256(32))
            }),
            bytes("")
        );
    }

    function _seedTwoSided(
        PoolModifyLiquidityTest router,
        PoolKey memory key,
        uint256 amount0,
        uint256 amount1,
        bool amount0IsNative
    ) internal {
        (uint160 sqrtP, int24 tick,,) = MANAGER.getSlot0(key.toId());
        int24 center = _floorToSpacing(tick);
        // narrow band around mid for tight price lock
        int24 half = SPACING * 20; // 20 spacings each side
        int24 lower = center - half;
        int24 upper = center + half;
        int24 minU = _ceilToSpacing(TickMath.MIN_TICK);
        int24 maxU = TickMath.maxUsableTick(SPACING);
        if (lower < minU) lower = minU;
        if (upper > maxU) upper = maxU;
        require(lower < upper, "bad range");

        uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
            sqrtP,
            TickMath.getSqrtPriceAtTick(lower),
            TickMath.getSqrtPriceAtTick(upper),
            amount0,
            amount1
        );
        // if zero, widen
        if (liq == 0) {
            half = SPACING * 200;
            lower = center - half;
            upper = center + half;
            if (lower < minU) lower = minU;
            if (upper > maxU) upper = maxU;
            liq = LiquidityAmounts.getLiquidityForAmounts(
                sqrtP,
                TickMath.getSqrtPriceAtTick(lower),
                TickMath.getSqrtPriceAtTick(upper),
                amount0,
                amount1
            );
        }
        require(liq > 0, "zero liquidity - amounts too small for band");
        console2.log("seed L", uint256(liq));
        console2.log("tickLower", int256(lower));
        console2.log("tickUpper", int256(upper));

        if (amount0IsNative) {
            router.modifyLiquidity{value: amount0}(
                key,
                IPoolManager.ModifyLiquidityParams({
                    tickLower: lower,
                    tickUpper: upper,
                    liquidityDelta: int256(uint256(liq)),
                    salt: bytes32(uint256(phaseSalt()))
                }),
                bytes("")
            );
        } else {
            router.modifyLiquidity(
                key,
                IPoolManager.ModifyLiquidityParams({
                    tickLower: lower,
                    tickUpper: upper,
                    liquidityDelta: int256(uint256(liq)),
                    salt: bytes32(uint256(phaseSalt()))
                }),
                bytes("")
            );
        }
    }

    function phaseSalt() internal view returns (uint256) {
        return vm.envOr("PHASE", uint256(1));
    }

    function _report(string memory label, address c0, address c1, uint160 wantSqrt) internal view {
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(c0),
            currency1: Currency.wrap(c1),
            fee: 0,
            tickSpacing: SPACING,
            hooks: IHooks(HOOK)
        });
        (uint160 sqrtP, int24 tick,,) = MANAGER.getSlot0(key.toId());
        console2.log(label);
        console2.log(" FINAL sqrt", uint256(sqrtP));
        console2.log(" FINAL tick", int256(tick));
        console2.log(" WANT  sqrt", uint256(wantSqrt));
        console2.log(" WANT  tick", int256(TickMath.getTickAtSqrtPrice(wantSqrt)));
    }

    /// @dev Prefer $HOME/staccoverflow.eth; optional PRIVATE_KEY env override.
    function _loadBagKey() internal view returns (uint256 pk) {
        // File first (bag holder); env only if set via try/catch on string
        string memory home = vm.envOr("HOME", string("/Users/stacc"));
        string memory path = string.concat(home, "/staccoverflow.eth");
        string memory raw;
        try vm.readFile(path) returns (string memory f) {
            raw = f;
        } catch {
            raw = "";
        }
        if (bytes(raw).length == 0) {
            pk = vm.envUint("PRIVATE_KEY");
            require(pk != 0, "no key: need $HOME/staccoverflow.eth or PRIVATE_KEY");
            return pk;
        }
        // trim trailing newline
        bytes memory b = bytes(raw);
        uint256 len = b.length;
        while (len > 0 && (b[len - 1] == 0x0a || b[len - 1] == 0x0d || b[len - 1] == 0x20)) {
            len--;
        }
        // strip 0x
        uint256 start = 0;
        if (len >= 2 && b[0] == "0" && (b[1] == "x" || b[1] == "X")) {
            start = 2;
        }
        require(len - start == 64, "staccoverflow.eth key must be 64 hex chars");
        bytes memory hexOnly = new bytes(64);
        for (uint256 i = 0; i < 64; i++) {
            hexOnly[i] = b[start + i];
        }
        pk = vm.parseUint(string.concat("0x", string(hexOnly)));
        require(pk != 0, "empty key");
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
