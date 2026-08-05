// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;
import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";

contract CheckPools is Script {
  using StateLibrary for IPoolManager;
  using PoolIdLibrary for PoolKey;
  function run() external view {
    IPoolManager m = IPoolManager(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    address NEW = 0x2f518fE10B762998C9894b9137c6EC6BC4016054;
    address OLD = 0x063b4B73db79eB83aC15C6F120f8c5990310E054;
    address SHEE = 0x3aE1D96ccB0c99fd92066d855072a8eF3b1b8313;
    address FROG = 0x29C4112AC8d650d58E6070da81C08ef911131024;
    address IOU = 0xf391999FACbEE613D4024191Dd31060540BF0bEd;

    PoolKey memory ks = PoolKey(Currency.wrap(address(0)), Currency.wrap(SHEE), 0, 60, IHooks(NEW));
    (uint160 sSqrt, int24 sTick,,) = m.getSlot0(ks.toId());
    console2.log("SHEE NEW nonzero", sSqrt != 0);
    console2.log("SHEE NEW tick", int256(sTick));

    PoolKey memory kso = PoolKey(Currency.wrap(address(0)), Currency.wrap(SHEE), 0, 60, IHooks(OLD));
    (uint160 soSqrt, int24 soTick,,) = m.getSlot0(kso.toId());
    console2.log("SHEE OLD nonzero", soSqrt != 0);
    console2.log("SHEE OLD tick", int256(soTick));

    PoolKey memory kf = PoolKey(Currency.wrap(FROG), Currency.wrap(IOU), 0, 60, IHooks(NEW));
    (uint160 fSqrt, int24 fTick,,) = m.getSlot0(kf.toId());
    console2.log("FROG NEW nonzero", fSqrt != 0);
    console2.log("FROG NEW tick", int256(fTick));

    PoolKey memory kfo = PoolKey(Currency.wrap(FROG), Currency.wrap(IOU), 0, 60, IHooks(OLD));
    (uint160 foSqrt, int24 foTick,,) = m.getSlot0(kfo.toId());
    console2.log("FROG OLD nonzero", foSqrt != 0);
    console2.log("FROG OLD tick", int256(foTick));

    console2.log("WANT sheeesh", int256(200311));
    console2.log("WANT frog2", int256(-198572));
    console2.log("shee delta", int256(sTick) - int256(200311));
    console2.log("frog delta", int256(fTick) - int256(-198572));
  }
}
