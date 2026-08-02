# JACKPOT

## Per-Mint, Cross-Pool Games for Uniswap v4

**Draft v0.2 — July 2026**

> Every mint is a game. Every pool is an arena. Win the crown, inherit the fee stream.

---

## Pitch

JACKPOT turns a Uniswap v4 ecosystem into a network of token-native, real-time games.

Every unique mint appearing on either side of any JACKPOT pool receives two independent games:

1. **Largest Swap** — won by the player who executes the largest single trade in that mint.
2. **Largest Donation** — won by the player who makes the largest single Uniswap v4 donation in that mint.

The games exist at the mint level, not the pool level. ETH/USDC and ETH/USDT feed the same ETH games. ETH/USDC and USDT/USDC feed the same USDC games. It does not matter whether a mint appears as quote, base, token0, or token1.

Taking the lead resets that specific mint game’s timer to one hour. If nobody breaks the record before time expires, the leader becomes that game’s active fee receiver for the mint. The receiver earns that game’s share of every later fee-bearing trade until a future challenger completes a timer and replaces them.

Every fee-bearing transaction credits 20% to the immutable factory-recorded creator of the specific pool that produced it and reserves 10% for protocol buy-and-burn. The active swap and donation receivers split the remaining 70% equally on that same transaction.

Regular LP swap fees are zero. Instead, v4 donations flow directly to active in-range LPs, creating a second competitive pathway that explicitly rewards liquidity while competing for the donation crown.

The result is an oracle-free, cross-pool game where trading, routing, flash liquidity, LP positioning, donation strategy, and timer competition all meet in one mechanism.

---

## TL;DR

- Every unique mint across all JACKPOT pools has **two independent games**.
- One game tracks the **largest single in-kind swap**.
- The other tracks the **largest single in-kind v4 donation**.
- Both games aggregate activity across every pool containing that mint.
- Each game has its own provisional leader, record, one-hour timer, incumbent fee receiver, round, and reset.
- A new record resets only that mint’s relevant game timer.
- Every hook fee follows a `20 / 10 / 35 / 35` waterfall: pool creator, protocol buy-and-burn, swap game, donation game.
- The creator share belongs to the immutable creator recorded when the exact pool is atomically initialized through the hook's factory.
- Protocol inventory can be batch-routed through any matching v4 pool on the configured PoolManager, with minimum-output and full-fill protection, then burned.
- At expiry, each leader becomes that game’s active 35% fee receiver.
- The incumbent keeps earning during the next challenge; a provisional leader receives nothing until its timer expires.
- Creator and winner shares are credited per trade as PoolManager ERC-6909 currency balances. The hook has no `claim()` function.
- Native v4 donations are paid to in-range LPs; they do not enter the jackpot.
- Pools charge no ordinary LP swap fee.
- Flash-loan and multi-pool strategies are intended gameplay, not automatically treated as exploits.
- No price oracle is required: every score and fee credit stays denominated in the mint being played.

---

## ELI5

Every kind of coin has two crowns, and each crown controls part of that coin’s fee stream.

- One crown belongs to whoever makes the biggest trade using that coin.
- The other belongs to whoever gives the biggest gift to liquidity providers using that coin.

If someone takes a crown, that crown’s one-hour clock starts over. The other crown’s clock does not change.

If nobody beats the current record-setter before their clock reaches zero, that record-setter takes the crown. From then on, every fee-paying trade credits that crown’s share to its holder. The old crown-holder keeps earning until the new challenger actually finishes the clock.

The same coin keeps the same crowns across every market where it appears. ETH in ETH/USDC and ETH in ETH/USDT is still the same ETH game.

Whenever the game collects a fee, 20 cents of each dollar is credited to that market’s factory-recorded creator, 10 cents buys and burns the project token, 35 cents is credited to the current swap-crown holder, and 35 cents is credited to the current donation-crown holder.

---

## ELI18

JACKPOT is a singleton Uniswap v4 hook whose state is keyed by currency address rather than `PoolId`.

For each mint `m`, the hook maintains two independent state machines:

- `SwapGame[m]`
- `DonationGame[m]`

A swap in any attached pool submits the absolute amount of token0 to token0’s swap game and the absolute amount of token1 to token1’s swap game. These are separate, in-kind measurements. A trade exchanging `40 ETH` for `100,000 USDC` submits a `40 ETH` attempt and a `100,000 USDC` attempt; neither value is converted into the other.

A native Uniswap v4 donation similarly submits `amount0` and `amount1` to the respective donation games. The donated assets are distributed by the PoolManager to active in-range LPs under v4’s normal donation semantics. The hook observes and scores the donation but does not seize it.

Only a strictly larger single event replaces a leader. A new leader sets that one minigame’s deadline to `block.timestamp + 1 hour`. Swap and donation deadlines remain independent, even for the same mint.

Pools use a zero native LP fee. The hook charges a separate fee through v4 hook accounting. Each fee is allocated immediately: 20% to that pool’s factory-recorded creator, 10% to protocol burn inventory, 35% to the fee mint’s active swap receiver, and 35% to its active donation receiver. Settlement promotes a provisional leader into the receiver role, resets only that contest, and begins the next challenge round. The PoolManager mints ERC-6909 currency credits directly to creators and receivers on each trade, so ownership is immediate and the hook exposes no prize-claim path. Before the first receiver exists, only that game’s share is temporarily credited to the hook and automatically transferred to the first finalized winner.

---

## 1. Motivation

AMM incentives normally reward passive capital according to liquidity ownership and trading activity. JACKPOT replaces ordinary swap-fee distribution with a competitive mechanism built around two economically distinct actions:

- **Swapping**, which generates hook fees and market activity.
- **Donating**, which transfers value directly to active in-range LPs.

The mechanism links these actions without collapsing them into one leaderboard. Traders compete against traders. Donors compete against donors. Each mint’s community gets its own games, while pools act only as venues through which the shared games are played.

This produces five core properties:

1. **Cross-pool aggregation.** Fragmented markets contribute to one mint-level competition.
2. **Token-native accounting.** No USD conversion or oracle is necessary.
3. **Explicit LP rewards.** LP compensation arrives through strategically timed v4 donations rather than passive swap fees.
4. **Pool creation rewards.** The factory-recorded creator of a venue earns a perpetual share of its hook fees.
5. **Protocol value sink.** A fixed fee share purchases and burns the project token.

---

## 2. System Model

Let `P` be the set of Uniswap v4 pools attached to the hook. Each pool `p` contains two currencies:

```text
p = (currency0, currency1)
```

Let `M` be the set of every unique mint appearing in any pool:

```text
M = union of {currency0(p), currency1(p)} for every p in P
```

For each mint `m`:

```text
Pools(m) = { p in P | m is currency0(p) or currency1(p) }
```

JACKPOT creates exactly two games for `m`, regardless of how many pools are in `Pools(m)`:

```text
Mint m
├── SwapGame[m]
└── DonationGame[m]
```

Pool identity, pair ordering, and quote/base convention never create a new mint game. There is no gameplay pool allowlist: any permissionlessly initialized pool using this singleton hook contributes automatically.

The hook boundary is unavoidable. Pools created without this hook—and pools on unrelated AMMs—do not invoke its callbacks and therefore cannot be observed or scored by the hook alone.

Pool identity still matters for creator rewards. Each pool has one immutable creator recorded by the hook's factory during atomic initialization, while its two currencies continue feeding their shared mint-level games.

### Example ecosystem

Given these pools:

```text
ETH / USDC
ETH / USDG
ETH / USDT
USDT / USDC
```

The system creates eight minigames:

| Mint | Swap game | Donation game | Contributing pools |
|---|---:|---:|---|
| ETH | 1 | 1 | ETH/USDC, ETH/USDG, ETH/USDT |
| USDC | 1 | 1 | ETH/USDC, USDT/USDC |
| USDG | 1 | 1 | ETH/USDG |
| USDT | 1 | 1 | ETH/USDT, USDT/USDC |

---

## 3. The Swap Game

### 3.1 Scoring

Every swap creates one score attempt for each mint in the pool.

If a swap exchanges amounts `q0` and `q1`, then:

```text
attempt(currency0) = abs(q0)
attempt(currency1) = abs(q1)
```

Scores are:

- Measured in the mint itself.
- Based on one transaction’s single swap event.
- Not cumulative across multiple swaps.
- Aggregated across all pools containing the mint.

Two `30 ETH` trades do not beat one `40 ETH` trade.

### 3.2 Leadership

A player becomes the swap leader for mint `m` only if:

```text
attempt > SwapGame[m].highScore
```

Ties do not replace the incumbent. The first player to establish a record keeps it until a strictly larger trade occurs.

### 3.3 Timer

On a new record:

```text
SwapGame[m].deadline = now + 1 hour
```

Activity that does not break the record does not extend the timer.

---

## 4. The Donation Game

### 4.1 Native v4 donation

The donation game uses Uniswap v4’s actual `PoolManager.donate` mechanism. A donation transfers token0 and/or token1 to the pool’s active in-range liquidity providers.

The hook’s `afterDonate` callback observes:

```text
amount0
amount1
```

and submits each nonzero amount to its mint’s donation game.

The jackpot does **not** receive the donated assets. LPs do.

### 4.2 Scoring

Donation scoring mirrors swap scoring:

- The largest single donation in the mint wins.
- Donations are measured in-kind.
- Donations are not summed across transactions.
- Donations aggregate across every pool containing the mint.

For example, donating `25 ETH` in ETH/USDC competes against donating `30 ETH` in ETH/USDT because both actions target the one ETH donation game.

### 4.3 Independent timer

A new donation record resets only the donation deadline:

```text
DonationGame[m].deadline = now + 1 hour
```

It does not change `SwapGame[m].deadline`.

---

## 5. Fee and Receiver Flow

### 5.1 Zero ordinary LP fee

JACKPOT pools are initialized with a zero native LP swap fee. Ordinary swaps therefore do not generate the standard passive LP fee stream.

### 5.2 Hook fee

The hook charges a configurable fee through Uniswap v4 hook accounting. In the current implementation, the fee is collected in the swap’s unspecified currency.

For a collected fee `f` denominated in mint `m`, generated by pool `p`:

```text
creatorShare  = floor(f × 20 / 100)
protocolShare = floor(f × 10 / 100)
gameShare     = f - creatorShare - protocolShare
swapShare     = floor(gameShare / 2)
donationShare = gameShare - swapShare

PoolManagerCredit[PoolCreator[p], m] += creatorShare
ProtocolFees[m]                      += protocolShare
PoolManagerCredit[SwapReceiver[m], m]     += swapShare
PoolManagerCredit[DonationReceiver[m], m] += donationShare
```

Rounding dust remains inside the waterfall and is assigned exactly once:

```text
creatorShare + protocolShare + swapShare + donationShare = f
```

Creator and receiver credits remain in the fee mint. A fee collected in ETH creates ETH-denominated PoolManager balances; a USDC fee creates USDC balances. These are Uniswap v4 ERC-6909 claims on PoolManager custody, not balances in a JACKPOT withdrawal ledger.

If a mint game has never finalized a winner, that game has no active receiver. Its initial shares are minted as ERC-6909 credits to the hook and tracked as `unassigned`. The first settlement transfers those credits automatically to the first receiver. After bootstrap, each later trade credits the incumbent receiver directly.

### 5.3 Pool creator registration

The raw caller observed during `PoolManager.initialize` may be a PositionManager or another router rather than the economic creator. It may also be front-run. JACKPOT therefore does not infer creator ownership from that caller.

Each hook deploys its own immutable `PoolCreatorFactory`. A creator calls:

```text
PoolCreatorFactory.initializePool(poolKey, initialSqrtPrice)
```

In one transaction, the factory prepares the caller as creator and invokes `PoolManager.initialize`. The hook accepts pending creator state only from that exact factory, finalizes it in `beforeInitialize`, and then makes it immutable. Direct `PoolManager.initialize` calls fail because they have no factory-prepared creator.

The burn operator has no authority to select or change creators. The recorded creator receives an ERC-6909 credit for 20% of every later hook fee generated by the pool, on that transaction and regardless of fee mint, swap direction, or trader router.

Permissionless initialization still has a first-transaction race: another account can initialize the same not-yet-created pool first and thereby become its creator. That is distinct from router misattribution and remains part of the pool-creation/MEV threat model.

### 5.4 Buy-and-burn

Ten percent of every hook fee is reserved in its original mint as protocol burn inventory.

The protocol does **not** invoke a swap router from inside `afterSwap`. Doing so would place external routing, slippage, and reentrancy risk inside every PoolManager accounting path. Conversion is instead batched:

1. The fee transaction reserves 10% in `ProtocolFees[m]`.
2. An authorized burn operator submits a route and minimum acceptable output.
3. A constrained adapter receives only the selected reserved amount.
4. The included v4 adapter verifies the exact input/project-token pair and accepts any matching pool on the configured PoolManager; there is no route-pool allowlist.
5. It performs one exact-input v4 hop, requires a full fill and nonzero minimum output, and sends output directly back to the hook.
6. The hook independently measures received output and calls the project token's `burn(uint256)`.

If the fee mint already is the project token, routing is skipped and the reserved amount is burned directly. Failed routes, insufficient output, and reported/received output mismatches revert atomically, restoring the reserved balance.

In this implementation, “burn” means a verified supply reduction: the project token must implement `burn(uint256)` (the `IBurnableERC20` interface), and after the call the hook requires that both its own balance and the token's `totalSupply` decreased by exactly the burned amount; otherwise the whole operation reverts with `BurnBalanceMismatch`/`BurnSupplyMismatch` and the reserved inventory is restored. Tokens that fake a burn — reducing balance without reducing supply, or vice versa — cannot be configured as the project token in practice because every burn call against them reverts.

### 5.5 Settlement

After a minigame’s deadline:

```text
active receiver           = provisional leader
receiver credit          += initial unassigned credit, if any
unassigned credit         = 0
minigame record           = 0
minigame leader           = none
minigame deadline         = none
minigame round           += 1
```

Settlement can be called permissionlessly and can also occur automatically when later activity touches an expired game.

Swap and donation settlement are independent. One receiver can change while the other contest and receiver remain untouched.

### 5.6 No JACKPOT claim function

The hook does not hold recurring creator or winner liabilities and exposes no `claim()` function. It consumes the positive v4 hook delta by minting PoolManager ERC-6909 currency balances directly to the creator and active receivers. This avoids executing arbitrary winner code or pushing native ETH during a swap. A receiver owns the credit immediately and can use standard PoolManager mechanisms to redeem or transfer it.

---

## 6. Round Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Waiting
    Waiting --> Active: first valid attempt
    Active --> Active: larger attempt / leader changes / timer = now + 1h
    Active --> Active: smaller or tied attempt / no timer change
    Active --> Expired: deadline reached
    Expired --> ReceiverRotated: provisional leader becomes incumbent
    ReceiverRotated --> Waiting: record and leader reset; incumbent keeps earning
```

This lifecycle runs independently for every `(mint, minigame type)` pair. Once a first receiver exists, that incumbent receives its share of every fee-bearing trade throughout `Waiting`, `Active`, and `Expired`, until settlement rotates the role.

---

## 7. Worked Example

Assume ETH appears in three pools and currently has:

```text
ETH SwapGame
active receiver: Alice
provisional leader: Carol
record: 45 ETH
deadline: 14:20

ETH DonationGame
active receiver: Bob
provisional leader: Dave
record: 15 ETH
deadline: 14:30
```

Carol established her `45 ETH` swap record at 13:20.

- Alice remains the active ETH swap-fee receiver until 14:20.
- Carol is only the provisional leader during that hour.
- Every ETH-denominated hook fee before settlement still credits Alice’s 35% swap share.

Dave established his `15 ETH` v4 donation record at 13:30.

- The `15 ETH` donation is distributed to active in-range ETH/USDC LPs.
- Bob remains the active ETH donation-fee receiver until 14:30.
- Dave is only the provisional donation leader.
- The ETH swap contest and receiver remain unchanged.

If nobody beats Carol by 14:20, settlement makes Carol the new ETH swap-fee receiver. If nobody beats Dave by 14:30, settlement makes Dave the new ETH donation-fee receiver. Each contest then resets independently, while the new incumbents keep earning until later challengers complete their own timers.

---

## 8. Strategy and Emergent Behavior

### 8.1 Cross-pool routing

Players can search across every pool containing a mint for the cheapest way to establish a record. Liquidity depth, tick placement, price impact, and counter-asset availability become part of game strategy.

### 8.2 Flash liquidity

Flash loans can finance record attempts. This is an intended product surface: the interface can expose multi-pool flash strategies, including entry and exit routes. A record is not free merely because its principal is borrowed; the player still faces hook fees, pool impact, arbitrage leakage, gas, MEV, and loan costs.

### 8.3 Donation as an LP bribe

A donation-game attempt simultaneously competes for a jackpot and transfers value to active LPs. This makes the donation game a transparent, voluntary liquidity subsidy.

### 8.4 Timer pressure

Only record-breaking activity extends a timer. The required capital or cost rises monotonically within a round, producing a natural endgame rather than infinite dust extensions.

### 8.5 Oracle-free play

The protocol never asks whether `40 ETH` is worth more or less than `100,000 USDC`. Those values belong to different games. Avoiding cross-mint comparisons removes oracle latency, manipulation, and denomination disputes from the core mechanism.

---

## 9. Important Risks and Attack Surfaces

### 9.1 Endgame ordering and censorship

The final blocks before expiry may become priority-fee auctions. Searchers or sequencers can reorder, censor, or insert record attempts. A one-hour timer reduces but does not eliminate last-block competition.

Potential future mitigations include minimum record increments, commit-reveal modes, or deadline extensions based on attempt size. Each changes the game and is therefore outside the minimal design.

### 9.2 Self-recaptured donations

A donor who also controls a large share of the active in-range liquidity may receive much of their own v4 donation back while still posting the full leaderboard amount. This is a core economic consideration, not a bookkeeping bug.

Possible policy choices include:

- Accepting LP positioning as part of the donation strategy.
- Scoring only the donor’s estimated net value transferred to other LPs.
- Excluding liquidity associated with the beneficiary.
- Requiring donation through restricted game pools.

The minimal mechanism accepts LP positioning as gameplay because accurately measuring net external transfer would add substantial state and complexity.

### 9.3 Wash trading and self-routing

Players may trade out and back, route through multiple JACKPOT pools, or operate their own liquidity. These actions still pay hook fees and price impact, but they can reduce the net cost of record attempts. The product intentionally treats such optimization as gameplay unless a later governance rule says otherwise.

### 9.4 Thin-liquidity records

Large nominal records in thin or manipulated pools may be economically cheaper than equivalent records in deep pools. Because games aggregate across pools, pool admission and initialization policy matter even when pricing remains oracle-free.

### 9.5 Token behavior

Fee-on-transfer, rebasing, callback-enabled, or otherwise nonstandard tokens can break naive balance assumptions. Production deployment should define a supported-token policy and test actual PoolManager integration against each allowed token class.

### 9.6 Identity attribution

Uniswap routers are often the direct callers seen by hooks. A production integration must reliably bind a swap or donation attempt to its intended beneficiary. Arbitrary unsigned `hookData` is suitable for choosing a score beneficiary but should not be presented as cryptographic proof of who initiated an action.

### 9.7 Creator initialization and first-transaction ordering

Creator selection no longer relies on the burn operator. The immutable factory records its direct caller and initializes the pool atomically, preventing PositionManagers and unrelated routers from being mistaken for creators.

This does not create a universal proof of who originated a pool idea. Before a `PoolId` exists, two parties can race to initialize it through the factory; the successful first initializer receives creator status. Private transaction submission or a future commit-reveal creator flow can reduce public-mempool copying if this becomes economically significant.

### 9.8 Burn-router risk

The burn adapter is an external trust boundary. The included adapter is permanently bound to one hook, accepts calls only from it, supports one exact-input v4 hop, requires a nonzero minimum output and full fill, and validates that the chosen pool exactly pairs the reserved input mint with the project token. It accepts any matching pool on the configured PoolManager. The hook independently verifies actual burn-token balance received, rejects mismatched router reports, and updates inventory atomically.

The burn operator can still select a malicious, hooked, manipulated, or economically unsuitable matching pool and submit an unreasonably weak minimum output. This role should be a multisig or timelock with monitored route and price policy.

### 9.9 PoolManager credit custody

Creator and winner revenue is represented as ERC-6909 currency balances issued by PoolManager. This avoids raw-token pushes and a custom hook claim ledger, but recipients must understand standard v4 claim-token redemption and operator approvals. Integrations must display these balances clearly and must not confuse them with unrestricted ERC-20 wallet balances.

### 9.10 Smart-contract risk

The mechanism controls fee routing, receiver rotation, bootstrap credits, and protocol burn inventory. The prototype has undergone local PoolManager integration tests, fuzzing, stateful invariants, and static analysis. Those checks are evidence, not an audit. Before substantial value is deposited, it still requires adversarial economic simulation against realistic liquidity and MEV conditions, target-chain configuration and review of the included burn adapter, and an independent audit.

---

## 10. Core Invariants

A production implementation should maintain at least these invariants:

1. A pool cannot initialize with a nonzero native LP fee.
2. Each mint has exactly one swap game and one donation game across the hook.
3. Pool ordering never changes the mint to which an amount is attributed.
4. A score is the largest single in-kind event, never a cumulative or converted value.
5. A swap event cannot reset a donation timer.
6. A donation event cannot reset a swap timer.
7. A smaller or tied attempt cannot reset any timer.
8. Fees collected in mint `m` cannot fund another mint’s games.
9. Each collected fee unit is assigned exactly once across creator, protocol, swap-game, and donation-game balances.
10. The registered pool creator receives exactly 20%, subject to deterministic integer rounding.
11. Protocol burn inventory receives exactly 10%, subject to deterministic integer rounding.
12. The two active receivers receive the entire game remainder per trade, targeting 35% each with no orphaned dust.
13. Native v4 donation principal is never booked as jackpot revenue.
14. A provisional leader cannot receive fees before its timer expires; the incumbent remains receiver until settlement.
15. Settlement rotates only the expired minigame’s receiver and resets only that contest.
16. Before the first receiver exists, unassigned credits equal the hook’s PoolManager ERC-6909 balance for that game.
17. After bootstrap, creator and winner credits are never held as raw-token liabilities by the hook.
18. Burn execution cannot transfer creator or winner ERC-6909 balances.

---

## 11. Minimal Interface

Conceptually, the hook exposes:

```solidity
swapGames(mint) -> round, deadline, unassigned, provisionalLeader, highScore
donationGames(mint) -> round, deadline, unassigned, provisionalLeader, highScore
swapReceivers(mint) -> currentReceiver
donationReceivers(mint) -> currentReceiver

largestSwaps(mint, round, player) -> amount
largestDonations(mint, round, player) -> amount

settleSwap(mint)
settleDonation(mint)
poolCreatorFactory() -> factory
PoolCreatorFactory.initializePool(poolKey, initialSqrtPrice)
poolCreators(poolId) -> creator
protocolFees(mint) -> amount
burnProtocolFees(inputMint, amount, minBurnOut, routeData)
```

Uniswap v4 invokes:

```solidity
beforeInitialize(...)
afterSwap(...)
afterDonate(...)
```

The hook address must contain the correct v4 permission bits and is therefore deployed to a mined CREATE2 address.

---

## 12. Product Surface

The protocol naturally supports a game-focused interface containing:

- A directory of every active mint game.
- Live swap and donation leaders.
- Independent countdowns per minigame.
- Current fee receivers and per-trade revenue denominated in their native mints.
- Cross-pool route discovery for record attempts.
- Flash-loan-assisted swap construction.
- Swap-in/swap-out strategy previews.
- Active-liquidity views for donation targeting.
- Expected donation recapture for LP-donors.
- PoolManager ERC-6909 currency-credit balances and receiver history.
- Per-pool creator revenue credits.
- Protocol burn inventory, conversion history, and cumulative project-token burns.
- Alerts when a leader is displaced or a timer approaches expiry.

The interface is not merely a viewer. It is the strategy layer that makes a cross-pool game understandable and playable.

---

## 13. Open Design Parameters

The mechanism is defined, but deployments may choose:

- Hook fee rate.
- Round duration.
- Minimum swap or donation attempt.
- Minimum percentage improvement over the current record.
- Permissionless versus curated pool initialization.
- Supported-token rules.
- Whether LP self-recapture remains accepted donation strategy.
- Whether odd fee units favor one receiver or roll forward.
- How first-receiver bootstrap credits should be displayed and indexed.
- Whether the protocol offers settlement bounties.
- Burn-token address, approved adapter, execution cadence, and slippage policy.
- Burn operator, multisig, route-selection, and slippage governance.

These are configuration and policy choices, not changes to the core per-mint architecture.

---

## 14. Conclusion

JACKPOT makes the mint—not the pool—the center of the game.

Every pool containing a mint becomes another arena for the same two competitions. Swappers fight for one crown. Donors fund LPs while fighting for the other. Pool creators earn from the venues they originate. Protocol flow purchases and burns the project token. The two reigning winners inherit the mint’s game-fee stream trade by trade, and record-breaking actions determine who receives it next.

The mechanism is deliberately legible:

```text
one mint
two games
all pools
largest single action wins
```

That simplicity leaves room for complex strategy without requiring price oracles, cross-token valuation, or separate game contracts for every market.

---

## Status

This document describes the intended mechanism and the current prototype. It is not an audit, investment recommendation, or claim of production safety.

As of July 2026, the local implementation passes unit, adversarial, real-PoolManager integration, fuzz, and stateful invariant campaigns. Static analysis has also been run. The campaign covers wide bootstrap-credit accounting, safe receiver rotation, creator attribution through atomic factory initialization, and isolation of protocol burn inventory from PoolManager creator/winner credits. The complete evidence and remaining findings are recorded in [RED_TEAM_REPORT.md](./RED_TEAM_REPORT.md).

The prototype is not production-ready until burn-route governance, supported-token policy, creator front-running policy, realistic economic/MEV simulations, target-chain route configuration, and independent audit are resolved.
