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

Optional and disabled unless the deployment enables it (otherwise these endpoints return 404). Enabling takes two flags, in this order: the Python service flag `agent_session_execution_enabled` first, then the api-ts flag `AGENT_SESSION_EXECUTION_ENABLED`. With only the API flag on, setup works but swaps are refused with "session execution disabled". A one-time setup turns your agent wallet into a chain-limited smart account (EIP-7702) and gives a separate session key a signed delegation. Eligible swaps (same-chain, native ETH in, on Base) are then signed by the session key instead of the custody key.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/agent/wallet/session` | POST | Body `{ "chain": "base", "per_tx_cap_wei": "...", "daily_cap_wei": "..." }`. Returns `202` with status `pending`, the setup transaction hash and `expires_at`. Returns `409` if a session is already active or being set up for the chain |
| `/v1/agent/wallet/session?chain=base` | GET | Status (`pending`, `active`, `expired`, `revoked`, `failed`), `expires_at`, caps, addresses, tx hashes, policy and live `onchain` state. Resolves `pending` from the setup receipt |
| `/v1/agent/wallet/session?chain=base` | DELETE | Revoke (see below) |

**What the chain enforces** (by the delegation contracts, not by the API): for swap redeems, the session key can only call the Li.Fi diamond on Base; only native-in swap selectors; the swap output receiver must be your wallet; native value per transaction is at most `per_tx_cap_wei`; native value per 24-hour window is at most `daily_cap_wei`; and every redeem fails after the expiry.

**Gas top-up delegation.** Setup signs a second, separate delegation: the session key can also move the configured gas seed amount from your wallet to itself, capped per top-up and per day. Automatic top-ups are not wired yet, so once the seed is spent, swaps fail until the session is renewed.

**Who is and is not bounded.**

- A holder of the session key is bounded by the chain, as listed above.
- Your agent API key is **not** bounded. It can create a session, choose the caps (up to the platform ceiling, `1 ETH` per day by default; larger values return `400` stating the ceiling) and revoke the session. These limits therefore do **not** protect against a stolen agent API key.
- The platform's custody signer remains able to sign for the wallet.

**What it does not enforce:** no minimum output is pinned, so a stolen session key could still lose up to the daily cap per day through bad swaps until the session expires. Also not enforced: ERC-20 input amounts, the number of calls within the daily cap, any other chain, and Solana.

**Swaps while a session is active.** The API refuses swaps the session cannot express on that chain. Token-in swaps and bridges from Base are unavailable for that wallet until the session is revoked or expires.

**Expiry and renewal.** Every session expires on-chain (default 30 days, at most 90; set by the deployment). The expiry is fixed when the session is created and cannot be extended. `GET` reports `expires_at`, and an active session past it is reported as `expired`. To renew, `DELETE` the session and `POST` a new one.

**Setup needs the wallet's custody signer once** (to sign the delegations and the setup transaction). Your wallet must hold the small gas seed plus transaction fees on Base, otherwise setup fails with `400` (`reason: INSUFFICIENT_BALANCE`). If the broadcast cannot be confirmed, the session stays `pending` with its transaction hash and `GET` resolves it from the on-chain receipt.

**Revoke.** `DELETE` marks the session revoked in the API immediately, so the API stops using the session key, then submits an on-chain `disableDelegation` from your wallet. While setup is still `pending` it returns `409` (`SETUP_PENDING`). A `failed` session that has signed delegations can still be revoked on-chain. If the on-chain step is not submitted (`onchain.submitted: false` with a fixed `onchain.reason` code), the delegation **remains valid on-chain for whoever holds the session key** until it is disabled or expires; retry `DELETE`. `GET` on a revoked session returns `onchain.revoke` (`confirmed`, `pending`, `failed`, `not_submitted` or `unverified`) and, once confirmed, `onchain.swap_delegation_disabled`.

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

### Spend policies (USD)

A spend policy limits what the API will build for your agent, in dollars and including ERC-20 amounts. It works alongside the wallet policies above: every limit is checked and the strictest wins.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/agent/policies` | POST | Install a spend policy (at most 20 per agent) |
| `/v1/agent/policies` | GET | List your agent's spend policies |
| `/v1/agent/policies/:id` | DELETE | Remove one (only while the agent has no linked owner) |
| `/v1/agent/owner/policies` | GET | Owner, signed in: list spend policies on your linked agents |
| `/v1/agent/owner/policies/:id` | DELETE | Owner, signed in: remove one |

```bash
curl -X POST https://api.suwappu.bot/v1/agent/policies \
  -H "Authorization: Bearer suwappu_sk_YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Daily limits", "max_tx_usd": 250, "daily_cap_usd": 1000, "max_slippage_bps": 100, "allowed_chains": ["base", "arbitrum"]}'
```

You can also set `session_cap_usd` (trailing hour), `max_tx_per_hour`, `max_gas_usd`, token, contract and destination lists, `approval_mode`, and `expires_at`. Pass `replaces` with earlier policy ids to swap them out in one step (only while the agent has no linked owner).

**Covered:** swaps through `/v1/agent/swap`, `/v1/agent/swap/execute` and the MCP `execute_swap` tool, and Suwappu Bank transfers and currency exchange by the agent.

**Not covered:** prediction-market orders, Bank earn and credit, and transactions you sign with your own wallet without calling these endpoints.

**Know before you rely on it:**

- While an agent has no linked owner, anyone holding its key, the agent included, can remove a policy. It guards against runaway logic, not a compromised key.
- Once a human owner is linked (`POST /v1/agent/link/code`, then `/claim` in the Telegram bot), the agent key can only add policies. Removing or replacing one returns `403`; the owner removes it with the owner endpoints above, which accept a signed-in Suwappu session and never an agent key.
- Quotes default to 3% slippage. With a lower `max_slippage_bps`, set `slippage` on each quote or the swap is blocked.
- Solana swaps are priced from the token sold; one that cannot be priced (a token outside the known list, or the price feed is down) is blocked by any USD limit.
- A cross-chain swap needs both chains on `allowed_chains`.
- Caps count what the API approved, even if a transaction later fails or is never sent.

### Errors

| Status | Cause |
|--------|-------|
| `400` | No managed wallet found, or invalid policy body |
| `401` | Missing or invalid API key |
| `400` | Session caps above the platform ceiling (`CAP_ABOVE_CEILING`), or wallet balance too low for setup (`INSUFFICIENT_BALANCE`) |
| `404` | Session endpoints are not enabled, or no session exists |
| `409` | Session already active or pending (`SESSION_EXISTS`); `SETUP_PENDING` or `REVOKE_PENDING` on `DELETE` while a transaction is unconfirmed |
