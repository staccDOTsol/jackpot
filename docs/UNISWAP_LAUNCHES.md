# holdsum × Uniswap **Launches** tab

## What “Launches” is (not pools.trade)

| Product | What it does |
|---------|----------------|
| **[Launches](https://app.uniswap.org/launches)** | Uni Web App **aggregator** of third-party launchpads (Bankr, Pons, Long, …) on Robinhood Chain |
| **pools.trade** | Uni’s own first-party launch product (separate) |

**Goal for holdsum:** be listed as a **filterable launchpad** in Launches — same peer class as Bankr / Pons / Long.

Listing is **curated**. Public invite from Uni’s post:

> Have a launchpad? **[Get in touch.](https://share.hsforms.com/1HxXolMxdSsW-4iuTK802jws8pgg)**

There is no permissionless “push your factory ABI and appear” API we can code.  
**Code readiness + form + BD** is the path.

---

## Live RH mainnet addresses (site / Launch)

| Component | Address |
|-----------|---------|
| **JackpotHook** | `0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054` |
| **PoolCreatorFactory** | `0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9` |
| **OneTxLauncher** | `0x9198023D8615801ee38268f1628070E4e9806b70` |
| **PoolManager (v4)** | `0x8366a39CC670B4001A1121B8F6A443A643e40951` |
| **Burn / protocol mint (IOU)** | `0xf391999FACbEE613D4024191Dd31060540BF0bEd` |
| Chain | Robinhood Chain `4663` |
| Product URL | https://holdsum.lol (or current deploy host) |

Verified on-chain:

- `hookFee = 10_000` (1%)
- `CREATOR_SHARE = 15`
- Launcher `hook()` / `factory()` match the table above

### Fee waterfall (every swap through a holdsum pool)

| Share | % of hook fee |
|-------|----------------|
| Pool creator | 15% |
| Protocol → IOU → `0xdead` | 10% |
| Dev | 5% |
| Swap crown | 35% |
| Donation crown | 35% |

Native LP fee on Jackpot pools: **0** (all fee is hook return-delta).

---

## How holdsum launches work (indexer contract surface)

**Contract:** `OneTxLauncher`  
**Event (primary discovery signal):**

```solidity
event Launched(
  address indexed token,
  address indexed creator,
  string name,
  string symbol,
  uint256 pools
);
```

**Flow:**

1. User calls `launch(name, symbol, pairs[], perPool, tickSpacing)`  
2. Deploys 1B fixed-supply ERC-20  
3. Initializes **Jackpot** v4 pools (`fee=0`, hook = JackpotHook) via `PoolCreatorFactory`  
4. Seeds **100% supply** single-sided across pair list  
5. Emits `Launched` — creator recorded for fee claims  

Pools are standard **Uniswap v4** positions on the canonical RH `PoolManager`.  
Trading is Uni-compatible; routing must understand **hook fee on unspecified side** (custom accounting — see below).

---

## Checklist: what we need for Launches

### A. Partnership (blocker — not code)

- [ ] Submit **[Uni launchpad form](https://share.hsforms.com/1HxXolMxdSsW-4iuTK802jws8pgg)**  
- [ ] Name: **holdsum** (Jackpot / holdsum.lol)  
- [ ] Chain: Robinhood  
- [ ] Attach this doc + explorer links  
- [ ] Contact that Uni can reply to  

### B. Routing (so Launches → Swap works)

Jackpot uses **`afterSwap` return-delta** (custom accounting).  
Uni Labs: most hooks auto-route; **custom accounting may need allowlist**.

- [ ] Submit hook for routing:  
  https://share.hsforms.com/15fMHwt6NTzuKuQdxw6nHwws8pgg  
  (from [How custom hooks work in Labs interface](https://support.uniswap.org/hc/en-us/articles/33829289869965))  
- [ ] Hook address: `0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054`  
- [ ] Note: `AFTER_SWAP_RETURNS_DELTA`, 1% on unspecified, no beforeSwap curve  

### C. Indexer-friendly facts (give Uni / their eng)

| Field | Value |
|-------|--------|
| Launchpad id | `holdsum` |
| Discovery contract | `OneTxLauncher` `0x9198…6b70` |
| Discovery event | `Launched(address,address,string,string,uint256)` |
| Pool hook filter | `hooks == 0x49a4…6054` |
| Pool fee tier | `0` |
| Factory | `0xA79B…81b9` |

Optional secondary: scan `PoolManager.Initialize` where `hooks == JackpotHook`.

### D. Product polish (helps listing / retention)

| Item | Status |
|------|--------|
| One-click Launch UI | **Yes** (`LaunchSheet` + OneTx) |
| Live board / games | **Yes** |
| Prebond curve | **No** (not required for Launches; Bankr-style direct Uni LP is fine) |
| Charts on holdsum for new mints | **No** — Uni app supplies trade UI once listed |
| Public metrics page (24h vol / #launches) | **Nice** — not built |

### E. Do **not** block Launches on

- pools.trade custom hook UI  
- MIM / long-short product  
- IInitializerHook deploy (LBP path) — optional later  

Launches cares: **you launch tokens into Uniswap liquidity** and they can **index + deep-link swap**.

---

## Copy-paste for the HubSpot form

**Project name:** holdsum (Jackpot)  

**One-liner:**  
Robinhood Chain launchpad: one-tx token deploy into Uniswap v4 pools with a Jackpot hook (0 LP fee, 1% hook fee → creator / protocol burn / crown games).

**Website:** holdsum.lol  

**Chain:** Robinhood Chain (4663)  

**How tokens launch:**  
`OneTxLauncher` deploys a 1B ERC-20 and seeds single-sided v4 liquidity against multiple pairs under JackpotHook. Event: `Launched`.

**Core contracts:**  
- Hook: `0x49a446E0DC7A4F998ac2CB4E5Ce861cc79e16054`  
- Launcher: `0x9198023D8615801ee38268f1628070E4e9806b70`  
- Factory: `0xA79B1ca5b0c5ebCCdB83Fe652E75dfB10c0981b9`  
- PoolManager: `0x8366a39CC670B4001A1121B8F6A443A643e40951`  

**Why list us:**  
Differentiated v4 hook launchpad (fee games + creator stream + protocol burn to IOU/dead), already live on RH with Uni v4 as sole AMM surface — same category as Bankr/Pons/Long.

**Docs:** this file + `LAUNCHPAD_INTEGRATION_SPEC.md` + `WHITEPAPER.md` in repo.

---

## After listing (ops)

1. Confirm holdsum appears in Launches filter.  
2. Spot-check a new `Launched` token is swap-routable in Uni app (routing form if not).  
3. Keep OneTx + hook addresses stable; if you redeploy hook, re-submit routing + tell Uni eng.  
4. Optional: public `GET /api/launches` later for their poller if they ask.

---

## Related forms

| Form | URL |
|------|-----|
| **Launches — get in touch** | https://share.hsforms.com/1HxXolMxdSsW-4iuTK802jws8pgg |
| **Custom accounting hook routing** | https://share.hsforms.com/15fMHwt6NTzuKuQdxw6nHwws8pgg |
