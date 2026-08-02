# JACKPOT Internal Red-Team Report

**Assessment date:** July 2026  
**Scope:** `JackpotHook`, creator registration, per-trade fee-receiver accounting, receiver rotation, bootstrap credits, native v4 donation observation, protocol buy-and-burn accounting, deployment configuration, and Uniswap v4 `PoolManager` integration.

## Executive verdict

The current prototype passes the internal test campaign described below. The campaign found two material implementation/design defects and several interface hardening issues; the code was changed and regression tests were added.

This is not an independent audit and is not a production-safety claim. The largest remaining risks are economic and administrative: creator first-transaction ordering, operator-selected burn routes and parameters, donation self-recapture by active LPs, endgame MEV, and unsupported token behavior.

## Mechanism under test

For every unique currency appearing in any hooked pool, the hook maintains two independent, cross-pool games:

1. Largest single in-kind swap.
2. Largest single native Uniswap v4 donation.

A fee-bearing swap applies this waterfall in the collected fee currency:

```text
20%  immutable factory-recorded creator of the exact pool
10%  protocol buy-and-burn inventory
35%  incumbent swap winner, approximately after integer rounding
35%  incumbent donation winner, approximately after integer rounding
```

The code conserves every integer fee unit. Creator and protocol shares are floored independently; the remainder is divided between the two receivers, with final dust assigned to the donation receiver. Creator and winner shares are minted as PoolManager ERC-6909 currency credits on each trade. The hook has no claim function. Until a game has its first finalized winner, only that game’s share is temporarily credited to the hook and automatically transferred at first settlement.

## Campaign summary

| Campaign | Coverage | Result |
|---|---|---|
| Unit, adversarial, and integration suite | 62 test/invariant entries | Pass |
| Property fuzzing | 4 properties × 10,000 cases | 40,000 cases pass |
| Stateful invariants | 4 invariants × 1,024 runs × 256 depth | 1,048,576 handler actions pass |
| Real v4 integration | 18 scenarios using the actual `PoolManager` | Pass |
| Static analysis | Source-focused Slither, 101 detectors, 24 reported results | Findings triaged below; no automatic result is treated as proof of safety |
| Runtime size | Deployed bytecode | Hook 10,280 bytes; adapter 5,518 bytes; both below the 24,576-byte EIP-170 limit |
| Deployment simulation | Robinhood Chain mainnet RPC, no broadcast | Full hook + factory + adapter dry-run succeeds with placeholder burn configuration |

The deployment simulation does not establish a final address: CREATE2 constructor arguments include the burn token, burn router, and operator, so the address changes when real values replace the placeholders.

## Material issues found and fixed

### RT-01 — Pot-and-claim lifecycle contradicted the intended fee-stream game

**Impact:** Material economic-specification failure.  
**Original condition:** The prototype accrued the 70% game share into round pots and made winners call the hook to withdraw. That paid a new winner for fees generated before it won and failed to make the latest finalized winners the per-trade receivers.

**Fix:** Recurring pots, `claimable`, and `claim()` were removed. Settlement now rotates an incumbent receiver. Every fee-bearing trade mints the creator’s 20% and both incumbent winners’ game shares directly as PoolManager ERC-6909 currency credits; only the 10% burn reserve is taken into the hook. A regression test proves the incumbent continues receiving every trade while a challenger is provisional and stops only after the challenger’s deadline expires and settlement rotates the receiver.

### RT-02 — Initializer caller is not a safe pool-creator identity

**Impact:** Material, permanent fee misattribution.  
**Original condition:** Treating the raw caller of pool initialization as the creator is unsafe. The caller may be a PositionManager/router, and an initialization can be submitted by someone other than the economic creator.

**Fix:** Each hook deploys an immutable `PoolCreatorFactory`. The factory atomically prepares its caller as creator and invokes `PoolManager.initialize`; direct initialization is rejected. Successful initialization finalizes the mapping, after which it cannot be changed. The burn operator has no creator-assignment power.

**Residual risk:** Two accounts can still race to be the first factory caller for an uninitialized `PoolId`. A commit-reveal path or private submission can be considered if public-mempool copying becomes material.

### RT-03 — Ambiguous or malformed beneficiary encoding

**Impact:** Player/receiver attribution or unexpected reverts at router boundaries.  
**Fix:** The hook now accepts only empty data, a packed 20-byte address, or a 32-byte ABI-encoded address. Other lengths and the zero address revert. Empty data attributes play to the callback sender.

**Residual risk:** `hookData` selects a beneficiary but does not prove that beneficiary authorized or originated the transaction.

### RT-04 — External conversion inside `afterSwap` would enlarge the critical path

**Impact:** Reentrancy, slippage, router failure, and denial-of-service exposure on every swap.  
**Fix/design change:** The 10% protocol share is only reserved during `afterSwap`. Conversion and burning occur later in an operator-triggered batch with a minimum output, actual-balance measurement, reported-output equality check, and atomic rollback on failure.

**Residual risk:** The adapter and operator can still execute an economically poor route if governance accepts a weak minimum output.

### RT-05 — Generic burn interface lacked a concrete constrained v4 route

**Impact:** The 10% reserve could accumulate but was not an operational buy-and-burn path.  
**Fix:** `V4SingleHopBurnRouter` now executes a real exact-input v4 swap. It verifies the target hook's manager/token/router configuration before permanent binding, accepts any pool on that PoolManager whose currencies exactly match the input/project-token pair, rejects zero minimum output, rejects partial fills, sends output directly to the hook, and relies on the hook's independent received-balance check before burning.

**Residual risk:** The burn operator controls the chosen matching pool, submitted minimum output, and price limit. Governance can still choose a malicious hooked pool or make a poor economic decision without violating contract checks.

### RT-06 — Full-fee signed-delta boundary

**Impact:** Configuration-dependent callback revert at the maximum signed v4 amount.  
**Original condition:** At a 100% hook fee, `abs(type(int128).min)` produces `2^127`, which cannot be returned as a positive `int128` hook delta.

**Fix:** The constructor now requires `0 < hookFee < 1_000_000`. A 99.9999% fee remains the maximum representable configuration, although practical deployments should use a much lower rate.

### RT-07 — First-winner bootstrap credits need wide accounting

**Impact:** Availability risk before a game establishes its first receiver.  
**Condition:** Initial game shares must wait somewhere because no incumbent exists. A narrow `unassigned` counter could overflow and revert later swaps.

**Fix:** Bootstrap credits are minted to the hook as PoolManager ERC-6909 balances and tracked in `uint256`. First settlement transfers them automatically to the first receiver. A regression test grows combined bootstrap credits beyond `type(uint128).max` without failure.

## Adversarial behaviors covered

- Unauthorized direct calls to all enabled hook callbacks.
- All four exact-input/exact-output and zero-for-one/one-for-zero fee-currency modes.
- Largest **single** swap versus cumulative player volume.
- Same-mint aggregation across different pools and both currency positions.
- Strict tie behavior and lower attempts that must not steal leadership or extend time.
- Independent swap and donation records, timers, receiver rotation, and reset.
- Exact-deadline receiver rotation before a new attempt enters the next round.
- Incumbent per-trade credits while a challenger remains provisional, followed by replacement only after expiry.
- Automatic first-winner transfer of previously unassigned bootstrap credits.
- Zero donations and donations against a pool with no active liquidity.
- Native v4 donations increasing LP fee growth without funding the jackpot.
- `int128.min` absolute-value handling.
- Odd and tiny fee amounts with exact conservation of rounding dust.
- Bootstrap-credit growth beyond `uint128`.
- Absence of the old hook claim selector and rejection of early settlement attempts.
- Direct, repeated, and factory-atomic creator initialization paths.
- Pool initialization with nonzero native LP fees.
- Fee-bearing callbacks for an unregistered/unknown pool.
- Direct project-token burn, adapter-based conversion, minimum-output rollback, and operator access control.
- ERC-20 and native-currency fee collection as PoolManager ERC-6909 credits without raw-token receiver pushes.
- Solvency under randomized interleavings of swaps, donations, time advances, receiver settlements, and burns.

## Stateful invariants

The randomized handler continuously asserts:

1. The current record equals the largest single player attempt in the current round.
2. Empty leader, zero record, and zero deadline states remain internally consistent.
3. For each tested token, hook raw-token holdings equal protocol inventory; PoolManager ERC-6909 supply is fully backed; and hook-held ERC-6909 balances equal unassigned bootstrap credits.
4. Across PoolManager backing, hook protocol inventory, and cumulative verified `totalSupply` reduction, fee units are neither created nor lost from accounting.

The handler generated swaps in all four modes, two-sided donations, time movement, permissionless receiver settlement, and direct project-token burns. No handler call reverted during the long invariant campaign.

## Real `PoolManager` integration scenarios

The integration suite uses Uniswap v4 core rather than only invoking callbacks on a mock address. It verifies:

- Swap fee collection and hook-return delta balancing.
- Native donation distribution to active in-range LPs while the hook only scores the donation.
- Independent receiver rotation and ERC-20-denominated PoolManager credits.
- Native ETH fee credits without pushing ETH to receiver contracts.
- Same-mint game aggregation across two pools.
- A different factory caller receiving the exact creator share.
- Rejection of an unregistered pool and a nonzero native LP fee.
- A donation with no liquidity reverting without leaderboard mutation.
- Protocol inventory conversion through both a mock adapter and a real second v4 liquidity pool, followed by a verified `burn(uint256)` that reduces the project token's `totalSupply` by exactly the delivered amount.
- Adapter-only-hook access, permanent hook binding, open matching-pool routing, nonzero minimum output, full-fill enforcement, and atomic rollback.

## Static-analysis triage

Slither reported four relevant classes of informational findings:

- **PoolManager calls classified as reentrancy:** The immutable canonical PoolManager is an explicit trust boundary. Its ERC-6909 `transfer` updates internal balances and does not call the receiver; `mint` and `take` execute within v4's unlocked accounting path. Settlement now finalizes game state before transferring bootstrap credits and checks the boolean return. Slither still conservatively treats calls into PoolManager as arbitrary external calls across the two-currency callback sequence. Deployment must verify the canonical manager address, and an independent reviewer should re-evaluate this assumption against the exact deployed core version.
- **Events after external calls:** `PoolManager.mint`, ERC-6909 bootstrap transfers, `PoolManager.take`, token transfers, and the burn adapter are external boundaries. Any failure reverts the complete PoolManager transaction; the burn path can spend only recorded protocol inventory. The event-order warning remains worth reviewing in an independent audit.
- **Timestamp comparisons:** Deadlines deliberately use `block.timestamp`. Normal proposer timestamp latitude is part of the endgame/MEV threat model.
- **Mixed pragma constraints:** Vendored v4 interfaces use compatible `^0.8.0` and `^0.8.24` ranges while project contracts use `^0.8.26`; the Foundry build pins Solidity 0.8.26. Deployment builds must preserve the reviewed compiler configuration.

Slither also identified ignored `PoolManager.settle` return values during development. The adapter now verifies that the manager reports exactly the intended amount paid before taking output.

Automatic static analysis cannot validate the economic mechanism or prove the absence of reentrancy and integration defects.

## Unresolved findings and production blockers

### P1 — Donation self-recapture

A donor who owns concentrated active liquidity may receive much of the native v4 donation back while the leaderboard credits the gross amount. The MVP currently treats LP positioning as gameplay. If the intended game is greatest net value transferred to other LPs, the scoring rule is wrong and must be redesigned.

### P2 — Creator initialization ordering

Creator attribution is operator-independent and factory-atomic, but pool creation remains first-transaction-wins. A competing account can initialize the same public `PoolKey` first. Consider private submission or commit-reveal if the creator share makes this race valuable.

### P1 — Burn-route governance

The single-hop v4 adapter is implemented and tested against a real local `PoolManager`. It intentionally accepts every matching pool without configuration, so the burn operator must assess the selected target-chain pool for depth, hooks, token behavior, and manipulation on every route. The operator should be governed by a multisig/timelock and monitored execution policy.

### P2 — Burn-route governance and slippage

The operator supplies route data and minimum output. Contract checks restrict spending to raw protocol inventory and cannot touch creator/winner ERC-6909 balances, but they cannot prove the submitted bound is economically fair.

### P2 — PoolManager credit UX and redemption integration

Creators and winners receive PoolManager ERC-6909 currency credits rather than raw ERC-20/native pushes. This prevents a rejecting receiver from freezing swaps and removes the hook claim ledger, but wallets and frontends must expose the balances, transfer semantics, redemption transaction, and operator approvals accurately. A receiver owns the credit immediately but does not see an ordinary ERC-20 wallet balance until redeeming it through PoolManager.

### Resolved — Burn sink versus total supply

Earlier prototypes transferred project tokens to `0x…dEaD`, which does not reduce `totalSupply`. The current implementation instead requires the project token to implement `burn(uint256)` (`IBurnableERC20`) and verifies after each burn that the hook's balance and the token's `totalSupply` both decreased by exactly the burned amount, reverting with `BurnBalanceMismatch`/`BurnSupplyMismatch` otherwise. Regression tests cover both a no-op `burn()` and a fake sink that decreases the hook balance without decreasing supply; both revert with inventory restored. Residual requirement: the configured project token's `burn` must be a standard supply-reducing burn (no fee-on-burn, rebasing, or callback semantics); this is a token-admission policy item, not a hook check that can be strengthened further.

### P2 — Endgame MEV and censorship

Record attempts near expiry can be observed, reordered, inserted ahead of, or censored. A one-hour reset does not remove the final-block auction.

### P2 — Token compatibility policy

Fee-on-transfer, rebasing, callback-enabled, and otherwise nonstandard tokens have not been declared supported. Pool admission should be constrained to reviewed token behavior.

### P2 — Wash routes, flash liquidity, and thin pools

Cross-pool aggregation allows players to seek the cheapest venue for a nominal record, including self-owned liquidity and thin pools. This is intentional only if the game rewards gross in-kind size regardless of economic cost.

### P3 — Beneficiary identity

Unsigned `hookData` is attribution data, not authentication. User interfaces must not describe it as proof of the player’s identity.

## Reproduction

Default suite:

```sh
forge test
```

Long fuzz properties:

```sh
forge test --match-test 'testFuzz' --fuzz-runs 10000
```

Long stateful invariant campaign:

```sh
FOUNDRY_INVARIANT_RUNS=1024 \
FOUNDRY_INVARIANT_DEPTH=256 \
forge test --match-contract JackpotHookInvariantTest
```

Static analysis:

```sh
uvx --from slither-analyzer slither .
```

## Recommendation

Keep this build on a test environment. Before mainnet value is placed at risk:

1. Decide whether gross donation scoring and LP self-recapture are truly intended.
2. Decide whether factory first-transaction ordering needs private submission or commit-reveal.
3. Fork-test candidate target-chain burn pools and enforce route-selection and price-protection policy at the operator layer.
4. Define a supported-token and pool-admission policy.
5. Run realistic fork simulations for MEV, thin liquidity, flash routes, and burn execution.
6. Commission an independent Uniswap v4 hook audit and remediate its findings.
