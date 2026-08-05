# Jackpot smart-player + operator crank

Two jobs in one process. Fly runs **operator-only** (`SKIP_PLAY=1`).

### Operator / cranker (every tick, first) — the real job
- **settle** every expired swap/donation round
- **burnProtocolFees** when `ENABLE_BURN` not `0` (holdsum: swap → **IOU** → **0xdead**)
- only burns currencies with a **real** input/IOU pool (prefers **hooks=0** burn book so jackpot 1% doesn’t break the burn hop)
- **no claim()** — ERC-6909 streams to crowns live

### Player / ranker (optional — off on Fly)
- rotating faux-personas (via `hookData`), open / snipe boards
- enable with `SKIP_PLAY=0` (needs gas + eth stake)

`PRIVATE_KEY` **must** be on-chain **burnOperator** = `0x2a8196…81Ce` (`~/anonkeydonotshare.key`).

## Live (Fly.io)

| | |
|--|--|
| **App** | [`jackpot-crank`](https://fly.io/apps/jackpot-crank) |
| **Region** | `iad` |
| **Process** | `node smart-players.mjs` (singleton) |
| **Secret** | `PRIVATE_KEY` = burnOperator `0x2a8196…` |
| **RPC** | Alchemy RH (`RPC_URL` secret) |
| **Mode** | `SKIP_PLAY=1` operator-only |

```bash
fly status -a jackpot-crank
fly logs -a jackpot-crank
fly secrets set PRIVATE_KEY=0x… RPC_URL=https://robinhood-mainnet.g.alchemy.com/v2/… -a jackpot-crank
fly deploy -a jackpot-crank   # from crank/
```

## Local

```bash
cd crank
npm install

# one tick (settle + burn + play)
PRIVATE_KEY=0x… npm run once

# loop
PRIVATE_KEY=0x… npm start
```

## Env

| var | default | meaning |
|-----|---------|---------|
| `PRIVATE_KEY` / `KEY_FILE` | `~/staccoverflow.eth` | funder + operator wallet |
| `RPC_URL` | Alchemy RH | |
| `INTERVAL_MS` | `40000` | loop delay |
| `MAX_ETH_PER_PLAY` | `0.00008` | cap per play action |
| `MIN_ETH_PER_PLAY` | `0.000012` | floor |
| `MAX_PLAYS_PER_TICK` | `3` | play actions per loop |
| `MAX_BURNS_PER_TICK` | `3` | burn txs per loop |
| `BURN_MIN_ETH` | `0.00005` | min ETH inventory to burn |
| `BURN_MIN_TOKEN` | `1e15` | min ERC-20 inventory to burn |
| `SKIP_OPERATOR` | unset | `1` = skip settle+burn |
| `ENABLE_BURN` | off | `1` = call burnProtocolFees (needs burnable mint) |
| `SKIP_BURN` | implied when burn off | force-disable burns |
| `PERSONA_COUNT` | `5` | board identities |
| `LEAD_PAD_SEC` | `1080` | skip re-hit if we lead longer than this |

`--dry` logs without sending txs.
