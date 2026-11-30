# Wallets

Create and list your agent's managed (Turnkey) wallet. Managed wallets let Suwappu sign and broadcast swaps for you — the private key lives in a Turnkey secure enclave and is never exposed.

## POST /v1/agent/wallets

Create a managed EVM wallet for your agent. The wallet's address is bound to your agent and becomes the only address you can swap from and read balances for.

```bash
curl -X POST https://api.suwappu.bot/v1/agent/wallets \
  -H "Authorization: Bearer suwappu_sk_YOUR_KEY"
```
```typescript
const res = await fetch("https://api.suwappu.bot/v1/agent/wallets", {
  method: "POST",
  headers: { "Authorization": `Bearer ${process.env.SUWAPPU_API_KEY}` },
});
const wallet = await res.json();
```
```python
import os, requests

res = requests.post(
    "https://api.suwappu.bot/v1/agent/wallets",
    headers={"Authorization": f"Bearer {os.environ['SUWAPPU_API_KEY']}"},
)
wallet = res.json()
```

### Response (`201`)

```json
{
  "success": true,
  "wallet": {
    "address": "0xAbC...123",
    "chain_type": "evm",
    "supported_chains": ["ethereum", "polygon", "arbitrum", "optimism", "base", "bsc"]
  },
  "message": "Wallet created. Fund it to start swapping."
}
```

Fund the address before swapping. The same EVM address works across all supported EVM chains.

## GET /v1/agent/wallets

List your agent's wallet(s).

```bash
curl https://api.suwappu.bot/v1/agent/wallets \
  -H "Authorization: Bearer suwappu_sk_YOUR_KEY"
```
```typescript
const res = await fetch("https://api.suwappu.bot/v1/agent/wallets", {
  headers: { "Authorization": `Bearer ${process.env.SUWAPPU_API_KEY}` },
});
const wallets = await res.json();
```
```python
import os, requests

res = requests.get(
    "https://api.suwappu.bot/v1/agent/wallets",
    headers={"Authorization": f"Bearer {os.environ['SUWAPPU_API_KEY']}"},
)
wallets = res.json()
```

### Response

```json
{
  "success": true,
  "wallets": [
    {
      "address": "0xAbC...123",
      "chain_type": "evm",
      "supported_chains": ["ethereum", "polygon", "arbitrum", "optimism", "base", "bsc", "avalanche"]
    }
  ]
}
```

If no wallet exists yet, `wallets` is an empty array with a hint to create one.

## Chain-enforced session limits (beta, Base, ETH-in swaps only)

Optional and disabled unless the deployment enables it (otherwise these endpoints return 404). A one-time setup turns your agent wallet into a chain-limited smart account (EIP-7702) and gives a separate session key a signed delegation. The session key, not your custody key, then signs swaps.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/agent/wallet/session` | POST | Body `{ "chain": "base", "per_tx_cap_wei": "...", "daily_cap_wei": "..." }`. Returns `202` with status `pending` and the setup transaction hash |
| `/v1/agent/wallet/session?chain=base` | GET | Status, caps, addresses, tx hashes, policy and live `onchain` state. Resolves `pending` to `active` or `failed` |
| `/v1/agent/wallet/session?chain=base` | DELETE | Revoke (see the caveat below) |

**What the chain enforces** (by the delegation contracts, not by the API): the session key can only call the Li.Fi diamond on Base; only native-in swap selectors; the swap output receiver must be your wallet; native value per transaction is at most `per_tx_cap_wei`; native value per 24-hour window is at most `daily_cap_wei`.

**What it does not enforce:** ERC-20 input amounts (those swap paths are blocked, not capped), slippage or minimum output, the number of calls within the daily cap, any other chain, and Solana.

**Setup needs the wallet's custody signer once** (to sign the delegations and the setup transaction). Your wallet must hold the small gas seed plus transaction fees on Base, otherwise setup fails with `400` (`reason: INSUFFICIENT_BALANCE`).

**Revoke caveat:** `DELETE` marks the session revoked in the API immediately, so the API stops using the session key. It then submits an on-chain `disableDelegation` from your wallet. If that on-chain step fails (the response shows `onchain.submitted: false` with an error, for example when the custody signer is unavailable), the delegation **remains valid on-chain for whoever holds the session key** until it is disabled. Check `onchain.submitted` and retry or revoke on-chain yourself.

## Wallet policies

Record wallet policies using these endpoints. Only `spending_limit` is enforced, by the API, as a per-transaction cap on native token value (wei); it does not cap ERC-20 amounts, is not a time-window limit, and your agent key can delete it. While a `spending_limit` is set, prediction-market orders (`POST /v1/agent/predict/order`) are blocked with `403 POLICY_VIOLATION`, because a native-value cap cannot be evaluated for them; if the policy lookup fails they return `503 POLICY_CHECK_UNAVAILABLE`. Managed swap execution also only pays out to the agent's own managed wallet. `whitelist` policies are stored but NOT enforced yet.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/agent/wallet/policy` | POST | Create a `spending_limit` (enforced: per-tx native wei only) or `whitelist` (recorded only, not enforced) policy |
| `/v1/agent/wallet/policies` | GET | List policies on your wallet |
| `/v1/agent/wallet/policy/:policyId` | DELETE | Delete an agent-created policy |

**Create a spending limit:**

The limit applies to each transaction (`maxAmountWei`, in wei of the chain's native token). Time-window limits are not supported: a request that includes `timeWindowSeconds` is rejected with HTTP 400.

```bash
curl -X POST https://api.suwappu.bot/v1/agent/wallet/policy \
  -H "Authorization: Bearer suwappu_sk_YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"type": "spending_limit", "params": {"maxAmountWei": "1000000000000000000"}}'
```
```typescript
const res = await fetch("https://api.suwappu.bot/v1/agent/wallet/policy", {
  method: "POST",
  headers: {
    "Authorization": `Bearer ${process.env.SUWAPPU_API_KEY}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ type: "spending_limit", params: { maxAmountWei: "1000000000000000000" } }),
});
const policy = await res.json();
```
```python
import os, requests

res = requests.post(
    "https://api.suwappu.bot/v1/agent/wallet/policy",
    headers={"Authorization": f"Bearer {os.environ['SUWAPPU_API_KEY']}"},
    json={"type": "spending_limit", "params": {"maxAmountWei": "1000000000000000000"}},
)
policy = res.json()
```

**Create an address whitelist:**

```bash
curl -X POST https://api.suwappu.bot/v1/agent/wallet/policy \
  -H "Authorization: Bearer suwappu_sk_YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"type": "whitelist", "params": {"allowedAddresses": ["0x1111...", "0x2222..."]}}'
```
```typescript
const res = await fetch("https://api.suwappu.bot/v1/agent/wallet/policy", {
  method: "POST",
  headers: {
    "Authorization": `Bearer ${process.env.SUWAPPU_API_KEY}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ type: "whitelist", params: { allowedAddresses: ["0x1111...", "0x2222..."] } }),
});
const policy = await res.json();
```
```python
import os, requests

res = requests.post(
    "https://api.suwappu.bot/v1/agent/wallet/policy",
    headers={"Authorization": f"Bearer {os.environ['SUWAPPU_API_KEY']}"},
    json={"type": "whitelist", "params": {"allowedAddresses": ["0x1111...", "0x2222..."]}},
)
policy = res.json()
```

You can only delete policies your agent created; admin/guardrail policies are protected.

### Errors

| Status | Cause |
|--------|-------|
| `400` | No managed wallet found, or invalid policy body |
| `401` | Missing or invalid API key |
