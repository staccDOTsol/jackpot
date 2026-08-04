// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolDonateTest} from "@uniswap/v4-core/src/test/PoolDonateTest.sol";

interface IHookGames {
    function swapGames(address currency)
        external
        view
        returns (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore);
    function donationGames(address currency)
        external
        view
        returns (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore);
}

/// @notice Smoke/crank play on open Jackpot games — tiny ETH→token swaps (+ donate if in-range).
/// @dev Env: DEPLOYER, optional SWAP_ETH (default 0.00005 ether), TOKENS (comma list; default IOU,RH).
contract CrankPlayOpenGames is Script {
    address internal constant HOOK = 0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054;
    address internal constant SWAP_ROUTER = 0x1EeFD34222db4d85b660c6C876526337BE293160;
    address internal constant DONATE_ROUTER = 0x3658f352D2822c11EAb921A62DFdf4EFf0D94478;

    address internal constant IOU = 0xf391999FACbEE613D4024191Dd31060540BF0bEd;
    address internal constant ROBINHOODS = 0xC42cF61C16aaC797b991cf9C1ac8Ae70bA74A286;

    int24 internal constant SPACING = 60;

    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        uint256 swapEth = vm.envOr("SWAP_ETH", uint256(0.00005 ether));
        address[] memory tokens = _tokens();

        PoolSwapTest swapRouter = PoolSwapTest(payable(SWAP_ROUTER));
        PoolDonateTest donateRouter = PoolDonateTest(payable(DONATE_ROUTER));

        vm.startBroadcast(deployer);

        for (uint256 i = 0; i < tokens.length; i++) {
            address token = tokens[i];
            PoolKey memory key = PoolKey({
                currency0: Currency.wrap(address(0)),
                currency1: Currency.wrap(token),
                fee: 0,
                tickSpacing: SPACING,
                hooks: IHooks(HOOK)
            });

            // score swap game: exact-in ETH → token (zeroForOne)
            try swapRouter.swap{value: swapEth}(
                key,
                IPoolManager.SwapParams({
                    zeroForOne: true,
                    amountSpecified: -int256(swapEth),
                    sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
                }),
                PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
                abi.encodePacked(deployer) // hookData = beneficiary
            ) {
                console2.log("swap ok", token, swapEth);
            } catch Error(string memory reason) {
                console2.log("swap fail", token, reason);
            } catch {
                console2.log("swap fail (raw)", token);
            }

            // donation: try dust ETH donate — only works if liquidity is in-range at spot
            uint256 dust = swapEth / 10;
            if (dust == 0) dust = 1 wei;
            try donateRouter.donate{value: dust}(key, dust, 0, abi.encodePacked(deployer)) {
                console2.log("donate ok", token, dust);
            } catch {
                console2.log("donate skip (likely no in-range liq)", token);
            }

            (uint64 sr,, , address sLeader, uint256 sHi) = IHookGames(HOOK).swapGames(token);
            (uint64 dr,, , address dLeader, uint256 dHi) = IHookGames(HOOK).donationGames(token);
            console2.log("swapGame round", uint256(sr));
            console2.log("swap leader", sLeader);
            console2.log("swap high", sHi);
            console2.log("donGame round", uint256(dr));
            console2.log("don leader", dLeader);
            console2.log("don high", dHi);
        }

        vm.stopBroadcast();
    }

    function _tokens() internal view returns (address[] memory out) {
        try vm.envAddress("TOKENS", ",") returns (address[] memory custom) {
            if (custom.length > 0) return custom;
        } catch {}
        out = new address[](2);
        out[0] = IOU;
        out[1] = ROBINHOODS;
    }
}
