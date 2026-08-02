# JACKPOT Hook — Launchpad Integration Spec & Reasoning

**Audience:** this document is written to be handed to a launchpad developer (or pasted into their AI assistant) as the single source of truth for integrating the JACKPOT Uniswap v4 hook. It is self-contained: mechanism, exact call surface, end-to-end flows, failure modes, and the reasoning behind each design decision. Where behavior is enforced on-chain, the enforcing revert is named.

**Repository ground truth:** `src/JackpotHook.sol`, `src/PoolCreatorFactory.sol`, `src/V4SingleHopBurnRouter.sol`, `src/interfaces/IBurnRouter.sol`, `src/interfaces/IBurnableERC20.sol`. Solidity 0.8.26, Uniswap v4 core/periphery vendored as submodules.

---

## 1. What this system is

JACKPOT is a Uniswap v4 hook that turns every currency traded through its pools into **two independent, cross-pool competitive games**:

1. **Swap game** — largest *single* in-kind swap amount of that currency wins.
2. **Donation game** — largest *single* native Uniswap v4 donation of that currency wins.

"Cross-pool" means the game key is the **currency address**, not the pool. A swap of 1,000 TOKEN in pool A and a swap of 900 TOKEN in pool B compete in the *same* TOKEN swap game. Every swap competes simultaneously in **both** of its pool's currency games (currency0's game with `|amount0|`, currency1's game with `|amount1|`).

Winning is not a one-time payout. The winner of a round becomes the game's **incumbent receiver** and collects a share of **every subsequent hook fee in that currency, on every pool, in real time**, until someone else wins a later round and rotates them out.

### 1.1 The fee waterfall (exact integer math)

The hook charges `hookFee` (Uniswap fee units, `1_000_000` = 100%; deployment default `10_000` = 1%) on the **unspecified side** of every swap, in that side's currency. Each collected fee `F` splits:

```text
creatorAmount   = F * 20 / 100                       (floor)
protocolAmount  = F * 10 / 100                       (floor)
gameAmount      = F - creatorAmount - protocolAmount (all remaining units)
swapAmount      = gameAmount / 2                     (floor)
donationAmount  = gameAmount - swapAmount            (gets the dust)
```

Every integer unit is conserved; rounding dust lands in the donation share. `creatorAmount` goes to the immutable creator of the *exact pool* the swap used; `swapAmount`/`donationAmount` go to the *currency's* current incumbent receivers regardless of pool.

### 1.2 How payouts are delivered

Creator and winner revenue is **minted as PoolManager ERC-6909 currency credits** (`poolManager.mint(receiver, currency.toId(), amount)`) inside the same swap transaction. There is **no `claim()` function on the hook** and no raw-token push to receivers. The 10% protocol share is the only portion the hook takes into its own custody (`poolManager.take`), where it sits as burn inventory.

Before a game has its first winner, that game's share is minted to the hook itself and tracked in `MiniGame.unassigned` (a `uint256`); the first settlement transfers the whole bootstrap credit to the first winner automatically.

### 1.3 Rounds, timers, incumbents

Each `(currency, game)` pair has: `round`, `deadline`, `leader`, `highScore`, `unassigned`.

- A play that strictly beats `highScore` makes the player the **provisional leader** and resets `deadline = block.timestamp + roundDuration` (default 1 hour). Ties do **not** steal leadership or extend time.
- While a challenger is provisional, the **previous round's incumbent keeps receiving** its per-trade share. Provisional leadership pays nothing by itself.
- When `block.timestamp >= deadline`, the round is settleable: the provisional leader becomes the new incumbent receiver, bootstrap credits (if any) transfer to them, the round increments, and the record/leader/deadline reset to zero.
- Settlement is **permissionless** (`settleSwap(currency)` / `settleDonation(currency)`) and also happens **lazily**: any scoring or fee-allocating touch of an expired game settles it first, so a swap that arrives after expiry is scored in the *new* round and pays the *new* incumbent.
- A leader change in one game never touches the other game or any other currency.

---

## 2. Deployed components and trust topology

| Contract | Role | Trust notes |
|---|---|---|
| `JackpotHook` | The v4 hook; all game state, fee waterfall, burn inventory, burn execution | Immutable config; no owner, no upgrade, no pause. Address is CREATE2-mined for permission bits `beforeInitialize + afterSwap + afterDonate + afterSwapReturnsDelta` |
| `PoolCreatorFactory` | The **only** way to initialize a JACKPOT pool; binds creator identity atomically | Deployed by the hook's constructor; immutable; permissionless |
| `V4SingleHopBurnRouter` | Operator-driven exact-input v4 swap adapter converting burn inventory → project token | Owned by `BURN_OPERATOR`; permanently bound to one hook; only callable by the hook |
| `PoolManager` (canonical Uniswap v4) | Custody, accounting, ERC-6909 credit ledger | Explicit trust boundary; verify the canonical address per chain |

Constructor immutables on the hook: `poolManager`, `hookFee` (must satisfy `0 < fee < 1_000_000`), `roundDuration` (> 0), `burnToken`, `burnRouter`, `burnOperator`. None can change post-deploy. The burn operator's **only** powers are choosing when/how to convert protocol inventory; it has zero power over creators, games, or receivers.

---

## 3. End-to-end flows

### 3.1 Launchpad launches a token with a JACKPOT pool

1. **Deploy the token.** Any standard ERC-20 (or use native currency as one side). It does *not* need `burn()` — only the protocol-wide project/burn token needs that. **Do not use fee-on-transfer, rebasing, or callback-enabled tokens** (untested, unsupported; see §5).
2. **Build the `PoolKey`:** `{currency0, currency1, fee: 0, tickSpacing: <choice>, hooks: <JackpotHook address>}`. Currencies sorted ascending, as v4 requires. **`fee` must be `0`** — nonzero native LP fee reverts `PoolMustHaveZeroLPFee`. Hook mismatch reverts `InvalidPoolHook`.
3. **Initialize through the factory, never directly:**
   ```solidity
   PoolCreatorFactory(factory).initializePool(key, sqrtPriceX96);
   ```
   The factory records `msg.sender` as the pool's creator, calls `PoolManager.initialize` in the same transaction, and verifies the finalized mapping. Calling `PoolManager.initialize` directly reverts inside `beforeInitialize` with `PoolCreatorNotRegistered`. After initialization the creator is immutable — the launchpad contract that calls `initializePool` **is** the creator, so if you want fees routed to the token deployer, have the launchpad call from a per-launch contract or forward the credits.
4. **Add liquidity normally** with the standard v4 PositionManager. The hook has no liquidity permissions, so LP operations are untouched.
5. **Record the `PoolId`** and the creator address for your indexer.

> **Race warning (unfixed by design):** pool creation is first-transaction-wins on a public `PoolKey`. A griefer who front-runs `initializePool` with the same key becomes the permanent creator. Use private submission (bundle RPC) for valuable launches, or vary `tickSpacing` to make the key unpredictable until inclusion.

### 3.2 Swapper plays the game

Any swap through a JACKPOT pool is a play; no special calldata is required.

- **Scoring:** both `|amount0|` and `|amount1|` from the swap's `BalanceDelta` are scored in their currencies' swap games. Largest *single* swap wins — volume does not accumulate.
- **Fee:** charged on the **unspecified** side. Exact-input swaps pay the fee out of the output (user receives less); exact-output swaps pay it on top of the input (user pays more). Routers quoting JACKPOT pools must add `hookFee` on the unspecified amount or their quotes will be wrong.
- **Beneficiary attribution via `hookData`:** the hook accepts exactly three encodings, all else reverts `InvalidHookData`:
  - empty (`""`) → the player is the callback `sender` (i.e., your router contract — usually **not** what you want),
  - 20 bytes → `address(bytes20(hookData))`,
  - 32 bytes → `abi.decode(hookData, (address))`.
  Zero address reverts `InvalidRecipient`. **Launchpad frontends must pass the end user's address in `hookData`**, otherwise the router itself becomes the leader/receiver.
  `hookData` is attribution, not authentication — never present it as proof the beneficiary signed anything.

### 3.3 Donor plays the donation game

`PoolManager.donate(key, amount0, amount1, hookData)` (via a router that settles the donation) distributes the donated amounts to **in-range LPs** — the hook only *observes* and scores the gross amounts in each currency's donation game. Same `hookData` rules. A donation into a pool with zero active liquidity reverts inside v4 core; the leaderboard is untouched.

> **Known economic gap (P1, by design for MVP):** a donor who owns the dominant in-range liquidity recaptures most of their own donation while the leaderboard credits the gross amount. If your product needs "net value given to others", this scoring rule is wrong for you — raise it before integrating the donation game prominently.

### 3.4 Settlement & rotation

Anyone (your keeper, a bot, any user) can call `settleSwap(currency)` / `settleDonation(currency)` once `deadline` has passed (`RoundActive` otherwise, including when no round is live, `deadline == 0`). Lazy settlement means rounds also roll on the next touch, so a keeper is a UX nicety (prompt payout of bootstrap credits, prompt receiver rotation), not a liveness requirement.

### 3.5 Winner/creator redeems value

Credits are PoolManager **ERC-6909** balances with `tokenId = uint256(uint160(currencyAddress))`. The receiver owns them immediately and can:
- transfer them like any ERC-6909 balance (`PoolManager.transfer`), or
- redeem to raw tokens by burning the claim inside a `PoolManager.unlock` callback and `take`-ing the currency out — standard v4 periphery routers and position managers expose this; a launchpad can ship a ~30-line "redeem" helper contract.

**Wallet UX consequence:** winners will *not* see an ERC-20 balance until redemption. Your frontend must read `PoolManager.balanceOf(user, currencyId)` and offer a redeem action, or the mechanism looks broken to users.

### 3.6 Protocol buy-and-burn (operator flow)

The 10% share accumulates per-currency in `protocolFees[currency]` as raw hook custody. `burnProtocolFees(inputCurrency, amount, minAmountOut, routeData)` — `burnOperator` only (`OnlyOperator`):

- `amount = 0` means "all available"; `amount > available` reverts `InvalidBurnAmount`.
- If `inputCurrency == burnToken`, routing is skipped; the reserved amount must itself satisfy `minAmountOut`.
- Otherwise the input is handed to the bound `V4SingleHopBurnRouter` with `routeData = abi.encode(Route({key: <PoolKey>, sqrtPriceLimitX96: <limit>}))`. The route pool must (a) live on the same PoolManager and (b) have currencies exactly `{inputCurrency, burnToken}` (`InvalidRoute` otherwise); any matching pool is accepted — **no allowlist**, the operator is the safeguard.
- Hard checks, all reverting atomically with inventory restored: `minAmountOut > 0` (`ZeroMinimumOutput`), full exact-input fill (`PartialFill`), output ≥ min at both adapter and hook (`InsufficientOutput`/`InsufficientBurnOutput`), settlement paid == spent (`SettlementMismatch`), reported == actually-received measured by hook balance delta (`BurnRouterOutputMismatch`).
- **The burn is a verified supply reduction.** The hook calls `IBurnableERC20(burnToken).burn(burnAmount)` and then requires its own balance **and** the token's `totalSupply` to have decreased by exactly `burnAmount` — else `BurnBalanceMismatch` / `BurnSupplyMismatch`. No dEaD-address transfers. The project token must therefore expose a standard `burn(uint256)`.

Conversions are operator-triggered batches, **never** run inside user swaps.

---

## 4. Reasoning — why it is built this way

| Decision | Why |
|---|---|
| **Incumbent fee-stream instead of prize pots + `claim()`** | A pot pays a new winner for fees generated *before* they won and requires winners to poll/claim. Rotating a per-trade receiver makes winning mean "you now earn the stream", aligns payouts with when leadership was actually held, and deletes an entire claim ledger attack/DoS surface. (Red-team RT-01.) |
| **ERC-6909 credits instead of token pushes** | A malicious/reverting receiver contract could otherwise freeze every swap in every pool (fee allocation runs inside `afterSwap`). Minting a PoolManager credit cannot be blocked by the receiver and costs no external call into unknown code. |
| **Atomic creator factory instead of "initializer = creator"** | The raw initializer is often a router/PositionManager, and initialization can be submitted by a non-creator. The factory binds `msg.sender` → creator → `initialize` in one transaction, and direct initialization is rejected, making attribution operator-independent and immutable. (RT-02.) |
| **Fee on the unspecified side** | The specified amount is the user's fixed intent; taxing the unspecified side lets the hook return a clean positive `int128` delta v4 can settle without perturbing the user's specified quantity. |
| **`0 < hookFee < 1_000_000` constructor bound** | At 100%, `abs(type(int128).min) = 2^127` cannot be returned as a positive `int128` hook delta — configuration-dependent revert at the boundary. (RT-06.) |
| **Zero native LP fee required** | The hook fee is the *only* fee, making game economics and quoting deterministic; LP compensation is the donation channel and (by policy) creator/protocol behavior. |
| **Burn batched behind the operator, never in `afterSwap`** | External routing inside the swap path imports reentrancy, slippage, and router-failure DoS into every trade. Reserving 10% and converting later bounds the critical path to PoolManager-only calls. (RT-04.) |
| **Supply-verified `burn(uint256)` instead of dEaD transfer** | A dEaD transfer does not reduce `totalSupply` and lets a nonstandard token fake a burn. The hook now proves balance and supply both fell by exactly the burn amount, atomically reverting otherwise. |
| **`uint256` bootstrap accounting** | A narrow unassigned counter could overflow and permanently revert swaps; tests grow combined bootstrap credits past `type(uint128).max`. (RT-07.) |
| **Strict-inequality leadership, ties lose** | Prevents zero-cost deadline extension by replaying the current record. |
| **Cross-pool per-currency games** | Makes the game about the *asset*, concentrating attention across venues instead of fragmenting per pool — and accepts (deliberately) that players may seek cheap thin-pool venues; see risks. |

---

## 5. Risk register the launchpad must own

These are **not bugs**; they are open design/ops items (full detail in `RED_TEAM_REPORT.md`):

1. **Creator race (P2):** first-transaction-wins on `initializePool`. Mitigate with private submission.
2. **Donation self-recapture (P1):** gross scoring lets an LP-donor recycle their own donation.
3. **Endgame MEV (P2):** the final blocks before a deadline are an observable auction; reordering/censorship applies.
4. **Wash/thin-pool records (P2):** cross-pool aggregation lets players set records against self-owned liquidity cheaply. Intentional only if gross in-kind size is truly the game.
5. **Token admission (P2):** no support for fee-on-transfer/rebasing/callback tokens — gate at the launchpad layer.
6. **Burn-route governance (P1/P2):** the operator picks the pool, min-out, and price limit; contracts can't prove economic fairness. Put the operator behind a multisig/timelock with monitored execution policy.
7. **Credit UX (P2):** ERC-6909 balances are invisible to vanilla wallets; ship redemption UX or users will believe payouts are missing.
8. **`hookData` is unauthenticated attribution (P3).**

Status: 62 tests pass (unit/adversarial/integration/invariant, including two hostile fake-burn tokens), 40k extended fuzz cases, ~1M extended stateful invariant actions, real-PoolManager integration, and Slither triage. **No independent audit yet — do not put mainnet value at risk before one.**

---

## 6. Indexing / frontend event surface

```solidity
event PoolCreatorRegistered(PoolId indexed poolId, address indexed creator);
event FeeCollected(address indexed currency, address indexed player, address indexed creator,
                   uint256 amount, uint256 creatorShare, uint256 protocolShare,
                   uint256 swapShare, uint256 donationShare);
event SwapLeaderChanged(address indexed currency, uint64 indexed round, address indexed player,
                        uint256 score, uint64 deadline);
event DonationScored(address indexed currency, uint64 indexed round, address indexed player, uint256 amount);
event DonationLeaderChanged(address indexed currency, uint64 indexed round, address indexed player,
                            uint256 score, uint64 deadline);
event SwapReceiverChanged(address indexed currency, uint64 indexed round, address indexed receiver,
                          uint256 bootstrapCredit);
event DonationReceiverChanged(address indexed currency, uint64 indexed round, address indexed receiver,
                              uint256 bootstrapCredit);
event ProtocolFeesBurned(address indexed inputCurrency, uint256 amountIn, uint256 burnAmount);
```

Leaderboard = latest `*LeaderChanged` per currency + countdown to its `deadline`. Current earners = `swapReceivers(currency)` / `donationReceivers(currency)` views. Earnings = sum of `FeeCollected` shares (or read `PoolManager.balanceOf`). A `*ReceiverChanged` with `receiver == address(0)` means the round expired with no leader — shares resume accruing as bootstrap credit for the next round's winner.

---

## 7. Deployment & verification runbook

### 7.1 Prerequisites

- Foundry installed; repo submodules initialized (`git submodule update --init --recursive`).
- Target chain (Robinhood Chain mainnet): chain ID `4663`, public RPC `https://rpc.mainnet.chain.robinhood.com`, Blockscout `https://robinhoodchain.blockscout.com`. The public RPC is rate-limited; use a production provider for launch traffic.
- Canonical Robinhood Chain v4 `PoolManager`: `0x8366a39cc670b4001a1121b8f6a443a643e40951`. Reconfirm it against Uniswap's deployment registry and verify nonempty bytecode immediately before broadcast.
- Canonical CREATE2 deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C` must exist on the chain — check `cast code 0x4e59b44847b379578588920cA78FbF26c0B4956C --rpc-url $RPC`. If empty, deploy it first (presigned one-time deployment, see Arachnid/deterministic-deployment-proxy).
- Verify the canonical v4 `PoolManager` address for the chain — do not trust a copied value without checking both the current Uniswap registry and `cast code`.
- The project/burn token must already exist and expose supply-reducing `burn(uint256)`. Dry-run it: `cast call $BURN_TOKEN "totalSupply()"`, then simulate a `burn` from a funded account with `cast call --from`.

### 7.2 Deploy

```sh
export POOL_MANAGER=0x…      # verified canonical v4 PoolManager
export EXPECTED_CHAIN_ID=4663
export ROBINHOOD_RPC_URL=https://rpc.mainnet.chain.robinhood.com
read -rs PRIVATE_KEY && export PRIVATE_KEY
export DEPLOYER=0x…          # address of PRIVATE_KEY
export BURN_TOKEN=0x…        # project token with burn(uint256)
export BURN_OPERATOR=0x…     # multisig strongly recommended
export HOOK_FEE=10000        # optional, 1% default
export ROUND_DURATION=3600   # optional, 1h default

cast chain-id --rpc-url "$ROBINHOOD_RPC_URL"                         # must print 4663
cast code "$POOL_MANAGER" --rpc-url "$ROBINHOOD_RPC_URL"            # must not be 0x
cast code 0x4e59b44847b379578588920cA78FbF26c0B4956C \
  --rpc-url "$ROBINHOOD_RPC_URL"                                    # must not be 0x
cast call "$BURN_TOKEN" "totalSupply()(uint256)" \
  --rpc-url "$ROBINHOOD_RPC_URL"                                    # must succeed

# Simulate first. This sends nothing.
forge script script/DeployJackpotV4System.s.sol:DeployJackpotV4System \
  --rpc-url "$ROBINHOOD_RPC_URL" --private-key "$PRIVATE_KEY"

# Broadcast only after the simulation output is reviewed.
forge script script/DeployJackpotV4System.s.sol:DeployJackpotV4System \
  --rpc-url "$ROBINHOOD_RPC_URL" --private-key "$PRIVATE_KEY" --broadcast
```

The script: deploys `V4SingleHopBurnRouter` (owner = deployer) → CREATE2-mines the hook salt for the permission bits → deploys `JackpotHook` (which self-deploys its `PoolCreatorFactory`) → `bindHook` (permanent) → transfers router ownership to `BURN_OPERATOR` → asserts the mined address matched. Record the three logged addresses + salt.

**The hook address depends on all constructor args** — changing fee/duration/token/operator/router changes the mined address; never reuse a salt across configs.

### 7.3 Verify on the explorer

Robinhood's official Blockscout verifier endpoint is `https://robinhoodchain.blockscout.com/api/`. Populate the addresses printed by the deployment script:

```sh
export VERIFIER_URL=https://robinhoodchain.blockscout.com/api/
export HOOK=0x…
export POOL_CREATOR_FACTORY=0x…
export BURN_ROUTER=0x…

# Hook (CREATE2 via 0x4e59…956C)
forge verify-contract "$HOOK" src/JackpotHook.sol:JackpotHook \
  --chain-id 4663 --rpc-url "$ROBINHOOD_RPC_URL" \
  --verifier blockscout --verifier-url "$VERIFIER_URL" \
  --constructor-args "$(cast abi-encode \
    'constructor(address,uint24,uint64,address,address,address)' \
    "$POOL_MANAGER" "$HOOK_FEE" "$ROUND_DURATION" "$BURN_TOKEN" "$BURN_ROUTER" "$BURN_OPERATOR")"

# Factory (deployed by the hook's constructor)
forge verify-contract "$POOL_CREATOR_FACTORY" src/PoolCreatorFactory.sol:PoolCreatorFactory \
  --chain-id 4663 --rpc-url "$ROBINHOOD_RPC_URL" \
  --verifier blockscout --verifier-url "$VERIFIER_URL" \
  --constructor-args "$(cast abi-encode 'constructor(address,address)' \
    "$POOL_MANAGER" "$HOOK")"

# Burn router
forge verify-contract "$BURN_ROUTER" src/V4SingleHopBurnRouter.sol:V4SingleHopBurnRouter \
  --chain-id 4663 --rpc-url "$ROBINHOOD_RPC_URL" \
  --verifier blockscout --verifier-url "$VERIFIER_URL" \
  --constructor-args "$(cast abi-encode 'constructor(address,address,address)' \
    "$POOL_MANAGER" "$BURN_TOKEN" "$DEPLOYER")"
```

The router's constructor owner is `DEPLOYER`, even though deployment later transfers live ownership to `BURN_OPERATOR`; using `BURN_OPERATOR` in the router constructor arguments will fail source verification. Verification must use the exact reviewed compiler config (Solidity 0.8.26 pinned in `foundry.toml`); `forge verify-contract` reads it automatically.

### 7.4 Post-deploy acceptance checks

```sh
# Run every immutable, binding, owner, bytecode and hook-bit assertion at once.
forge script script/VerifyJackpotDeployment.s.sol:VerifyJackpotDeployment \
  --rpc-url "$ROBINHOOD_RPC_URL"

# The script must print: JACKPOT deployment checks passed
```

Finally run one live smoke test: factory-initialize a throwaway pool with reviewed tokens, add liquidity, swap, confirm `FeeCollected` and `PoolManager.balanceOf(creator, currencyId)` growth, let one short test round expire, settle it, and execute one small buy-and-burn. Record `totalSupply` immediately before and after and require `before - after == ProtocolFeesBurned.burnAmount`. A successful explorer verification or `ProtocolFeesBurned` event alone is not proof of supply destruction.
