<a href="https://fullstacc.fun"><img src="https://fullstacc.fun/hero.svg" alt="FullStacc Radio — Night Shift 24/7. Listen live." width="100%"></a>

▶ **[Listen live — FullStacc Radio 24/7](https://fullstacc.fun)** · [Embed the player](https://fullstacc.fun/embed) · [Stream URL](https://fullstacc.fun/stream)

---

# JACKPOT

**Per-mint, cross-pool games for Uniswap v4.**

> Every mint is a game. Every pool is an arena. Win the crown, inherit the fee stream.

## Pitch

Every unique mint on a JACKPOT pool runs two independent games:

1. **Largest single swap** (in-kind, not cumulative)
2. **Largest single Uniswap v4 donation**

Hold a 1-hour unchallenged record → become that game’s **active fee receiver**.  
Hook fee waterfall: **20%** pool creator · **10%** protocol buy-and-burn · **35%** swap crown · **35%** donation crown.

- Zero native LP fee; LPs are paid via v4 donations  
- Immutable hook config (no upgrade, no pause, no `claim()`)  
- Credits as PoolManager ERC-6909 balances  
- Cross-pool: same mint, same games, every pool with that currency  

UI: [jackpot.army](https://jackpot.army) (when aliased) · docs: [WHITEPAPER.md](./WHITEPAPER.md) · integrator: [LAUNCHPAD_INTEGRATION_SPEC.md](./LAUNCHPAD_INTEGRATION_SPEC.md)

## Live (Robinhood Chain · 4663)

| Contract | Address |
|----------|---------|
| **JackpotHook** | `0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054` |
| **PoolCreatorFactory** | `0x78D9FC172b5937b5236519Fc08A544a0552Ed711` |
| **PoolManager** | `0x8366a39CC670B4001A1121B8F6A443A643e40951` |
| **Burn router** | `0x70589a03af838D33ED26e87A14D85Be6DF1a3fD0` |
| **JACKPOT token** | `0x7211e60E1496B6b35df0C1F00327cB153862Cafe` |

Explorer: https://robinhoodchain.blockscout.com/address/0x83122685A4B0b8AFbe0F6Eff82AaA308e64ca054

## Repo layout

```
src/           JackpotHook, PoolCreatorFactory, routers, launchers
script/        Foundry deploy + seed scripts
test/          Forge tests
site/          jackpot.army frontend (Vite + React + viem)
WHITEPAPER.md  Full mechanism + game theory
LAUNCHPAD_INTEGRATION_SPEC.md  Integrator handoff
RED_TEAM_REPORT.md
```

## Build (contracts)

```bash
# install Foundry libs (v4-core, v4-periphery, forge-std, …)
forge install

forge test
forge build
```

See `foundry.toml` / remappings after `forge install`. Deploy flow: [README deploy section in original](./LAUNCHPAD_INTEGRATION_SPEC.md#7-deployment--verification-runbook).

## Frontend

```bash
cd site
npm install
npm run dev
# production
npm run build
```

## License

MIT (see sources).
