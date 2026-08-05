# Jackpot × Uniswap Liquidity Launchpad (pools.trade / CCA / LBP)

## What we fixed

Jackpot now implements Uniswap’s **`IInitializerHook`** so it can be passed as
`MigratorParameters.poolParameters.hook` for CCA / LBP migrations.

| Requirement | Implementation |
|-------------|----------------|
| ERC-165 `IInitializerHook` | `supportsInterface` + `authorized()` |
| `authorized() == LBPStrategy` | Constructor `authorizedInitializer` (RH: `0x05d552…6000`) |
| `BEFORE_INITIALIZE` flag | Already in `HOOK_FLAGS` |
| `fee == 0` pools | Still enforced (Jackpot charges hook fee) |
| Init only by strategy (or factory) | `beforeInitialize` gates sender |
| Creator 15% stream | `prepareLauncherCreator` before migrate |

## Deploy (new hook — old address cannot add immutables)

```bash
export BURN_OPERATOR=0x2a8196A447D2066e26E96E0528F2458A83A681Ce
export BURN_TOKEN=0xf391999FACbEE613D4024191Dd31060540BF0bEd   # or new sink
export AUTHORIZED_INITIALIZER=0x05d552391067389EE44fec3924157ed33F976000  # RH LBPStrategy v3.1
# + RPC, PK, existing burn router if reusing

forge script script/DeployJackpotHook.s.sol:DeployJackpotHook \
  --rpc-url $RPC --broadcast --private-key $PK
```

Or full stack: `DeployAnonFull.s.sol` / `DeployJackpotV4System.s.sol` (same env).

## Launchpad flow (on-chain — not the teaser UI)

1. Create CCA / distribution with **MigratorParameters**:
   - `poolParameters.fee = 0` (**required**)
   - `poolParameters.tickSpacing = 60` (or valid spacing)
   - `poolParameters.hook = <new JackpotHook>`
2. Before `LBPStrategy.migrate`, call:
   ```solidity
   jackpot.prepareLauncherCreator(poolKey, tokenCreator);
   ```
   (callable by hook `owner` or `authorizedInitializer`)
3. Migrate → strategy `PoolManager.initialize` → Jackpot records creator → LP seeded.
4. Trading scores Jackpot games; 1% hook fee waterfall applies.

## Factory path (unchanged)

`PoolCreatorFactory.initializePool` still works for holdsum.lol / direct launches.

## Uni resubmit notes

- Emphasize: **IInitializerHook**, authorized = RH LBPStrategy, fee 0, game fees via `afterSwap` return delta.
- Hook is CREATE2-mined for flags: `beforeInitialize | afterSwap | afterDonate | afterSwapReturnsDelta`.
- Not InstantLaunch default (hookless presets); use **Crowd / LBP** migrator params.

## Verify

```bash
cast call $HOOK "authorized()(address)" --rpc-url $RPC
cast call $HOOK "supportsInterface(bytes4)(bool)" 0x456cb7c6 --rpc-url $RPC  # IInitializerHook
```
