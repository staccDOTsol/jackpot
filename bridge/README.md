# PeerFillBridge — P2P fill market

Moose-style **peer-filled bridge**: bridgers escrow, fillers deliver on dest for a fee cut, relayer attests, filler claims source escrow.

## Economics (v1 model A)

| Role | Flow |
|------|------|
| **Bridger** | Escrows `amountIn`; receives `amountOut` on dest (`amountIn` − bridge fee) |
| **Filler** | Sends `amountOut` on dest; claims `amountIn − protocolCut` on source |
| **Filler profit** | `feeAmount − protocolCut` (minus gas) |
| **Protocol** | `protocolCut = feeAmount × protocolFeeBps / 10000` |

Defaults: **2%** bridge fee, **20%** of that fee to treasury → filler keeps **1.6%** of notional.

## Contract

`src/bridge/PeerFillBridge.sol`

```text
createOrder     → source escrow (Open)
fillOrder       → dest: filler pays recipient
attestFill      → source: relayer marks Attested + filler
claimOrder      → source: filler takes escrow (fee split)
cancelOrder     → source: user refund while Open
fillAndClaimLocal → same-chain demo (auto attest+claim)
```

`orderId = keccak256(user, token, amountIn, amountOut, destChainId, recipient, deadline, nonce)`  
Same params on every chain → same id (portable).

## Deploy

```bash
# every chain you support
export TREASURY=0x...
export RELAYER=0x...   # trusted attester (multisig later)
forge script script/DeployPeerFillBridge.s.sol:DeployPeerFillBridge \
  --rpc-url $RPC --broadcast --private-key $PK
```

## Cross-chain ops (relayer)

1. Index `OrderCreated` on source chains.  
2. Index `OrderFilledDest` on dest chains.  
3. When fill matches open order → `attestFill(orderId, filler)` on **source**.  
4. Filler (or bot) calls `claimOrder` on source.

v1 relayer is trusted. Swap for LZ/Hyperlane proofs later without changing the fee model.

## Filler bot

```bash
cd bridge
# ALCHEMY_API_KEY or per-chain RPC_* in env
node filler-bot.mjs
```

## Tests

```bash
forge test --match-path test/bridge/PeerFillBridge.t.sol -vv
```

## Not in v1

- Vault release + single-sided support LP (Phase 2)  
- Isomorphic Uni mesh  
- Decentralized messaging  
