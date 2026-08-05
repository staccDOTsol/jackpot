# JACKPOT — Integration Reference (Robinhood Chain)

Network: **Robinhood Chain**, chainId **4663**, RPC `https://rpc.mainnet.chain.robinhood.com/`.

## Addresses

| Contract | Address |
|---|---|
| JackpotHook | `0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054` |
| PoolCreatorFactory | `0x78D9FC172b5937b5236519Fc08A544a0552Ed711` |
| JackpotFlashPlayRouter | `0x3d140ac51367A1dd7fAa2b1c3b552ced2D9D3E58` (quote→mint→quote + ETH bridge; legacy ETH-only `0x39718fe6…`) |
| SwapRouter (PoolSwapTest) | `0x1EeFD34222db4d85b660c6C876526337BE293160` |
| DonateRouter (PoolDonateTest) | `0x3658f352D2822c11EAb921A62DFdf4EFf0D94478` |
| V4SingleHopBurnRouter | `0x70589a03af838D33ED26e87A14D85Be6DF1a3fD0` |
| PoolManager (canonical v4) | `0x8366a39CC670B4001A1121B8F6A443A643e40951` |
| JACKPOT token (burn token) | `0x7211e60E1496B6b35df0C1F00327cB153862Cafe` |
| Burn operator / owner | `0x26E8134eCC3af5cCE32f34B03E7BD2f318B25158` |
| ETH/JACKPOT poolId | `0x3a423e7d8e910ed762b89c7a58d2b23ed3037358185f8aedd9ed8a0c463fbea8` |

`PoolKey`: `{ currency0, currency1, fee, tickSpacing, hooks }` — `currency0` is the lower-sorted
address (native ETH `0x0` always first), **`fee` must be `0`**, `tickSpacing` usually `60`,
`hooks` = JackpotHook. `poolId = keccak256(abi.encode(poolKey))`.

`MiniGame` tuple returned by `swapGames`/`donationGames`:
`(uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore)`.

## ABIs (viem `parseAbi` / human-readable)

### PoolCreatorFactory — create a pool (caller becomes permanent creator, 20% of fees)
```ts
const factoryAbi = parseAbi([
  "function initializePool((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24 tick)",
  "function jackpotHook() view returns (address)",
  "function poolManager() view returns (address)",
]);
```

### JackpotHook — reads, settlement, events
```ts
const hookAbi = parseAbi([
  // game state (currency-keyed, cross-pool)
  "function swapGames(address currency) view returns (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore)",
  "function donationGames(address currency) view returns (uint64 round, uint64 deadline, uint256 unassigned, address leader, uint256 highScore)",
  "function swapReceivers(address currency) view returns (address)",
  "function donationReceivers(address currency) view returns (address)",
  "function largestSwaps(address currency, uint64 round, address player) view returns (uint256)",
  "function largestDonations(address currency, uint64 round, address player) view returns (uint256)",
  "function poolCreators(bytes32 poolId) view returns (address)",
  "function protocolFees(address currency) view returns (uint256)",
  // config
  "function hookFee() view returns (uint24)",             // 10000 = 1%
  "function roundDuration() view returns (uint64)",        // 3600s
  "function burnToken() view returns (address)",
  "function burnOperator() view returns (address)",
  "function poolManager() view returns (address)",
  "function poolCreatorFactory() view returns (address)",
  // permissionless settlement (anyone can call once deadline passes)
  "function settleSwap(address currency)",
  "function settleDonation(address currency)",
  // operator-only buy-and-burn
  "function burnProtocolFees(address inputCurrency, uint256 amount, uint256 minAmountOut, bytes routeData) returns (uint256 burnAmount)",
  // events
  "event FeeCollected(address indexed currency, address indexed player, address indexed creator, uint256 amount, uint256 creatorShare, uint256 protocolShare, uint256 swapShare, uint256 donationShare)",
  "event SwapLeaderChanged(address indexed currency, uint64 indexed round, address indexed player, uint256 score, uint64 deadline)",
  "event DonationLeaderChanged(address indexed currency, uint64 indexed round, address indexed player, uint256 score, uint64 deadline)",
  "event DonationScored(address indexed currency, uint64 indexed round, address indexed player, uint256 amount)",
  "event SwapReceiverChanged(address indexed currency, uint64 indexed round, address indexed receiver, uint256 bootstrapCredit)",
  "event DonationReceiverChanged(address indexed currency, uint64 indexed round, address indexed receiver, uint256 bootstrapCredit)",
  "event PoolCreatorRegistered(bytes32 indexed poolId, address indexed creator)",
  "event ProtocolFeesBurned(address indexed inputCurrency, uint256 amountIn, uint256 burnAmount)",
]);
```

### JackpotFlashPlayRouter — flash-boosted record attempt on an ETH-paired pool
```ts
const flashAbi = parseAbi([
  "function flashPlay((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint256 boostedSize, bytes hookData) payable returns (uint256 cost)",
  "event FlashPlay(bytes32 indexed poolId, address indexed beneficiary, uint256 boostedSize, uint256 tokenScored, uint256 cost)",
]);
// msg.value = max cost you accept; unused stake refunds. hookData = 20- or 32-byte player address.
```

### SwapRouter (PoolSwapTest) — plain scored swap
```ts
const swapRouterAbi = parseAbi([
  "function swap((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)",
]);
// exact-input: amountSpecified negative. sqrtPriceLimit: zeroForOne -> 4295128740, else 1461446703485210103287273052203988822378723970341.
```

### DonateRouter (PoolDonateTest) — native v4 donation (scored)
```ts
const donateRouterAbi = parseAbi([
  "function donate((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint256 amount0, uint256 amount1, bytes hookData) payable returns (int256)",
]);
// reverts unless the pool has in-range liquidity at the current price.
```

### V4SingleHopBurnRouter — operator buy-and-burn adapter (routeData = abi.encode(Route))
```ts
const burnRouterAbi = parseAbi([
  "function swapToBurnToken(address inputCurrency, address burnToken, uint256 amountIn, uint256 minAmountOut, bytes routeData, address recipient) payable returns (uint256 amountOut)",
  "function jackpotHook() view returns (address)",
  "function owner() view returns (address)",
]);
// Route = abi.encode(((address,address,uint24,int24,address) key, uint160 sqrtPriceLimitX96))
```

## Fee waterfall (per fee-bearing swap, in the fee currency)
```
20%  -> pool creator (immutable, set at initializePool)
10%  -> protocol buy-and-burn inventory (operator-triggered, verified totalSupply reduction)
35%  -> incumbent swap-game winner (largest single swap of that currency, cross-pool)
35%  -> incumbent donation-game winner (largest single v4 donation of that currency)
```
All shares are minted as PoolManager ERC-6909 credits (tokenId = uint256(uint160(currency))).
No claim function; winnings are native v4 balances. Rounds are 1 hour; a new record resets that
game's timer; the incumbent keeps earning until a challenger's timer expires and settlement rotates it.
