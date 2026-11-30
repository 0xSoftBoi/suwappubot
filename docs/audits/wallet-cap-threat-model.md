# Agent wallet per-tx native-value cap: threat model (read-only audit, 2026-11-30)

> **Snapshot note.** Sections 1–5 describe the code as audited on 2026-11-30 at the commit before PR #1152, and that audit itself made no production calls. Since then PR #1152 changed several of the findings (prediction orders are refused under a cap; managed swaps are pinned to the agent wallet; refusal messages no longer suggest deleting the cap; line numbers have moved), and the conductor separately made live production requests, listed in the Addendum.


Question: is the per-transaction native-value spending cap on agent managed wallets a real control?
Method: code only (no docs or site copy), no prod calls, no source edits. Line numbers are from the current checkout.

**Short answer:** it is a real *application-layer* check on exactly one path (`POST /v1/agent/swap/execute`),
and on that path the value it checks is the value that gets signed. It is **not** a security boundary.
Turnkey enforces nothing, the Python signer enforces nothing, and the agent key can delete the policy.
So it limits runaway agent logic. It does not stop a stolen agent key, a leaked `INTERNAL_API_KEY`,
or anyone who can run code on api-ts or python-api.

## 1. Hop-by-hop table

| # | Hop | Who enforces the cap | Value checked | Value used / signed | Same field? |
|---|-----|------------------|---------------|-------------------|-------------|
| 1 | Agent key -> api-ts `POST /v1/agent/swap/execute` (agent.ts:3009) | none yet | n/a | n/a | n/a |
| 2a | quote_id path (agent.ts:3142-3176) | `enforceAgentNativeCap` (agent.ts:3168, impl 1351-1402) | `cached.quote.transactionRequest.value` via `evmNativeValue` (agentWalletCap.ts:86-92) | `quote = cached.quote` (3174) | yes, same object |
| 2b | approval_id resubmit (agent.ts:3080-3130) | `enforceAgentNativeCap` on `outcome.freshQuote` (3093), before `finalizeConsume` (3107) | `freshQuote.transactionRequest.value` | `quote = outcome.freshQuote` (3127) | yes, the re-quote is checked, not the stale one |
| 3 | api-ts -> python `POST /internal/agent/execute-swap` (agent.ts:3298-3313) | none | n/a | `quote_data.raw_quote = quote` (agent.ts:3232/3252) | the whole quote object is forwarded |
| 4 | python `execute_agent_swap` (internal.py:411-485) | **none**: internal key + ownership only (internal.py:417-418, 379-408) | n/a | `SwapQuote(raw_quote=qd["raw_quote"])` (internal.py:453); provider hard-coded `lifi` by api-ts for EVM (agent.ts:3235) | passthrough |
| 5 | `SwapEngine.execute_swap` -> `_execute_lifi_swap` (swap_engine.py:4545 dispatch, 4757) | none (the only extra gate is a USD `spending_limit_service`, swap_engine.py:4255-4268, keyed on python user_id, separate control) | n/a | `tx_request = raw_quote["transactionRequest"]` (4759) | yes |
| 6 | `_execute_lifi_evm_swap` signing (swap_engine.py:4940-4960) | none | n/a | `value=_parse_int(tx_request["value"])` (4943), `to=tx_request["to"]` (4838/4941), `chainId=chain.chain_id` | yes, the same JSON field api-ts parsed |
| 7 | `wallet_service.sign_evm_transaction` -> Turnkey | **Turnkey: none.** Root user = platform API key, root quorum 1, so policies are never evaluated (agentWalletCap.ts:4-8) | n/a | signs whatever python sends | n/a |
| 8 | chain | none | n/a | n/a | n/a |

Notes on the table:
- **No re-fetch for Li.Fi.** internal.py:431-433 says EVM execution "re-fetches the swap tx WITH the fee param".
  I found no code in `execute_swap` (swap_engine.py:4084-4560) that mutates `raw_quote` or `transactionRequest`
  before 4759. So the checked value is the signed value. The comment looks stale. Confidence: medium-high, from grep plus a read of the dispatch.
- **Parser differential:** api-ts `parseTxValue` (agentWalletCap.ts:116-123) accepts only `0x`-hex or ASCII
  decimal digits and treats unsafe JS numbers as unreadable, so the swap is blocked. The pure-Python `_parse_int`
  (swap_engine.py:731-745) also accepts `1_000`, Unicode digits and padded whitespace. api-ts rejects all of
  those, so the difference fails closed. `''`/`'0x'` read as 0 in api-ts but raise in Python, also safe.
  **UNVERIFIED:** when `USE_CPP_CORE` is set, `suwappu_core.parse_int` is used instead. I did not read the C++ core,
  so I cannot confirm it parses the same way.
- **Approval txs:** the ERC-20 approve and reset txs (swap_engine.py:4890-4934) have `value: 0`, so they fit under any cap.
  Their allowance amount (`_approval_amount`) is outside the native cap.
- **Retries:** the 3-attempt retry loop (swap_engine.py:4803-4819) re-signs the same `tx_request`, so the value does not change.
- **TOCTOU:** the cap cache is per-process (agentWalletCap.ts:163-184). A "none" answer is cached 5 s, a cap 30 s.
  Create/delete invalidate only the local replica (agent.ts:3874, 3953). The quote cache is also per-process and
  immutable once stored, and no client input changes `transactionRequest` between the check and the python call.
  The real windows are: (a) up to 5 s uncapped on other replicas after a cap is created; (b) up to 30 s of the old
  cap after a delete, which fails safe. Both windows are only reachable by the key holder who sets the policy.

## Findings

### F1 [HIGH, real] The cap has no enforcement below api-ts; Turnkey and python sign whatever they are given
- file:line: internal.py:411-485 (no cap check), internal.py:57-116 `/internal/sign-transaction` (signs any `unsigned_transaction` for any `wallet_id` whose `user_id` matches, including agent wallets), agentWalletCap.ts:4-14.
- Exploit path: anyone holding `INTERNAL_API_KEY` (present in both api-ts and python env), the platform Turnkey API key, or code execution in either service can call `/internal/sign-transaction` with an agent's `wallet_id` + `user_id` (both sequential ints stored in agent metadata) and any `value`/`to`. Turnkey approves because the root quorum bypasses policies.
- Preconditions: compromise of a platform secret or service. The agent key alone is not enough.
- Confidence: high. Real: yes, by design. The stored policies are a record, not a control.

### F2 [HIGH, real] The agent key can remove the cap itself
- file:line: agent.ts:3940-3953 (`turnkeyService.deletePolicy(subOrgId, policyId)` then `invalidateCachedCap`); TurnkeyService.ts:545-560.
- Exploit path: with a stolen agent key, `DELETE /v1/agent/wallet/policy/:policyId` for each spending-limit policy. The next `/swap/execute` on the same replica is uncapped at once; other replicas follow within 30 s. The hint text even tells the caller to delete it (agentWalletCap.ts:133, agent.ts:1400).
- Preconditions: the agent API key only.
- Confidence: high. Real: yes, and acknowledged in code comments. It means the cap is useless against key compromise.

### F3 [MEDIUM, real] The cap ignores gas and every non-native value movement
- file:line: swap_engine.py:4944-4953 (gasLimit/gasPrice taken from the Li.Fi `tx_request`, floored but never bounded); agentWalletCap.ts:9-14.
- Exploit path: native spend per tx = value + gasPrice*gasLimit, and only `value` is capped. ERC-20 sells (value 0) are never capped, so a runaway agent can drain all tokens one swap at a time. There is no aggregate or time-window limit.
- Preconditions: the agent key, or buggy agent logic. Confidence: high. Real: yes. It is a scope limit, but the "spending limit" name overstates it.

### F4 [MEDIUM, real] Prediction orders sign with the managed wallet and skip the guard
- file:line: predict.ts:219 (`POST /order`, `agentBearerAuth`), predict.ts:265 and :352 (`turnkey.signRawPayload`); predict.ts:390 (`DELETE /order/:id`). agent.ts:1335-1338 admits the gap.
- Exploit path: the agent key signs Polymarket EIP-712 orders and auth messages that spend USDC. No cap applies (native or otherwise), and the org policy gate is not called here. Whether the payload is fully server-built: see section 2.
- Confidence: high that no cap applies. Real: yes (gap by design).

### F5 [LOW, real] Cross-replica window after cap creation
- file:line: agentWalletCap.ts:155-170. After a create on replica A, replica B can treat the wallet as uncapped for 5 s. The only actor who benefits is the key holder, who could just delete the cap (F2). Confidence: high.

### F6 [INFO, false positive] Check vs sign mismatch on `/swap/execute`
- I suspected the quote could change between the check and signing (because of the "re-fetch" comment at internal.py:431). Traced: same `transactionRequest` object end to end (table rows 2-6). The approval resubmit is checked on the fresh quote. Idempotent replays re-run the check. Not a bug.

### F7 [INFO, false positive] MCP `execute_swap` does not sign
- mcp.ts:1045-1054 returns an unsigned tx for the caller to sign. mcpTools.ts:185 describes it the same way. There is no managed-wallet signature, so the cap is not relevant.

## 2. Other routes that can produce a managed-wallet signature

| Route | file:line | Auth | Signs with agent managed wallet? | Cap applies? |
|-------|-----------|------|------|------|
| `POST /v1/agent/swap/execute` | agent.ts:3009 | agent key | yes, via python | **yes (only path)** |
| `POST /v1/predict/order` | predict.ts:219, 265, 352 | `agentBearerAuth` | yes, `signRawPayload` | **no** |
| `DELETE /v1/predict/order/:id` | predict.ts:390 | `agentBearerAuth` | see section 2 addendum | no |
| MCP `execute_swap` | mcp.ts:1045 | agent key | no (unsigned) | n/a |
| `POST /internal/agent/execute-swap` | internal.py:411 | `INTERNAL_API_KEY` | yes | **no** |
| `POST /internal/sign-transaction` | internal.py:57 | `INTERNAL_API_KEY` + user_id match | yes, arbitrary tx | **no** |
| api-ts `/swap/execute` (webapp) | swap.ts:282, 485, 567 | `telegramAuth()` (HMAC init data) | only the session user's wallets; agent synthetic users need a forged Telegram HMAC | no, but not reachable with an agent key |
| api-ts public `/execute` | publicSwap.ts:709, 833 | `flexAuth()` | session user's Turnkey wallets | no; see addendum on whether flexAuth accepts agent keys |
| python-proxied `/terminal/wallet/withdraw`, `/terminal/perps/*`, `/webapp/swap/execute` | pythonProxy.ts:53-66, 111-132 | python session + trusted-spend proof | session user's wallets | no; not reachable with agent key alone (UNVERIFIED that an agent synthetic user cannot obtain a python session) |
| perps.ts / lend.ts / autopilot.ts / staking.ts / p2p.ts / smartAccount.ts (api-ts) | n/a | n/a | no Turnkey/internal-signing references found by grep | n/a |
| `TurnkeyService.signTransactionForAgent` | TurnkeyService.ts:363 | n/a | defined, no route caller found by grep | n/a, but a latent uncapped helper |


Section 2 addendum (from the gap reads):
- **Predict payload is server-built.** The typed data comes from validated `PlaceOrderSchema` fields (tokenId, price, size and side, giving makerAmount/takerAmount), predict.ts:~255-280. The agent cannot get an arbitrary hash signed through `/order`. It can still spend any USDC amount the schema allows, with no cap. `DELETE /order/:id` showed no Turnkey signing in the range I grepped (predict.ts:395-425).
- **A2A** (a2a.ts:558-596, methods `message/send`, `tasks/get`, `tasks/cancel`): grep found no references to `swap/execute`, `execute-swap`, `signRaw`, turnkey or `/internal/`. No signing path found. Confidence: medium, since I did not read the skill dispatch end to end.
- **flexAuth**: it declares an `apiKeyAuth` context, but the branches I saw are Telegram init-data and JWT/cookie. **UNVERIFIED** whether an agent API key resolves to an `authUser` whose `userId` is the agent's synthetic python user. If it does, publicSwap.ts:709/833 would sign with the agent wallet **with no cap**. Next check: flexAuth.ts:101-200.

### F8 [MEDIUM, real] The "whitelist" policy type is enforced nowhere
- file:line: agent.ts:~3862-3870 (creates `agent-whitelist-*` with `eth.tx.to in [...]`); agentWalletCap.ts:77 (`classify` ignores `eth.tx.to` and ALLOW policies).
- Exploit path: an operator creates a destination whitelist believing it restricts the wallet. Turnkey never evaluates it (root quorum), and the api-ts guard deliberately ignores it, so swaps to any router are signed. `policyTruth('whitelist')` may disclose this in the response; I did not read that helper (UNVERIFIED).
- Preconditions: none; this is the normal flow. Confidence: high that it is unenforced. Real: yes, unless the response clearly labels it as advisory.

## 3. What an attacker holding only the agent key can do
1. **Remove the cap:** `GET /v1/agent/wallet/policies`, then `DELETE /v1/agent/wallet/policy/:policyId` for each policy (agent.ts:3894, 3923). The only filter is the `agent-` prefix (agent.ts:~3943). Takes effect at once on that replica and within 30 s on the rest.
2. **Never be capped on tokens:** sell any ERC-20 via `/swap/execute` (value 0), or spend USDC through `/v1/predict/order` (F3, F4).
3. **Gas:** gas spend is uncapped, but gasPrice and gasLimit come from Li.Fi, not the caller, so this is low practical risk.
4. **Cannot** raise a cap by adding a looser policy: the guard takes the minimum, and an unparseable policy fails closed (agentWalletCap.ts:95-109).
5. **Cannot** reach `/internal/*` directly: it needs `INTERNAL_API_KEY`, and pythonProxy strips `x-internal-key` (pythonProxy.ts:253). Python rejects the agent key (internal.py:46-54).
6. **Cannot** redirect the swap destination: `to` and `value` come from the server-side Li.Fi quote. Swap recipient and slippage were not audited here.

## 4. Design: make Turnkey enforce the cap
Goal: a stolen agent key, `INTERNAL_API_KEY`, or code execution on api-ts/python cannot sign above the cap or delete it.

**Sub-org shape (new wallets, `TurnkeyService.createAgentWallet`, TurnkeyService.ts:390-~440):**
- `rootUsers`: one **custody root user** whose API key (or passkey/HSM) is held offline or in a separate admin service. It must never be in api-ts or python env. Set `rootQuorumThreshold: 1`, or 2 with two custody keys.
- A non-root **signer user** (`agent-signer-<agentId>`) holding the platform signing API key, added after creation via `createUsers` (or a separate "platform signer" API user, so every sub-org trusts one non-root key). Give it **no** policy-management permission.
- Policies, created by the custody root at provisioning time (Turnkey denies anything not explicitly allowed for non-root users):
  - `ALLOW` signer: `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && eth.tx.value <= <capWei> && eth.tx.chain_id in [<allowed>]`, optionally `&& eth.tx.to in [<routers>]`.
  - `ALLOW` signer: `ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2` only if predict stays. Scope it to EIP-712 domain/verifyingContract if the policy language supports that. **UNVERIFIED**: I am not sure Turnkey conditions can inspect the EIP-712 domain of a pre-hashed `HASH_FUNCTION_NO_OP` payload. If they cannot, move predict to an unhashed payload or keep it off the capped wallet.
  - `DENY` signer: everything else in policy/user/auth/export management (`CREATE_POLICY`, `DELETE_POLICY`, `UPDATE_POLICY`, `CREATE_USERS`, `CREATE_API_KEYS`, `EXPORT_*`, `UPDATE_ROOT_QUORUM`). Implicit deny should already cover this. Add explicit DENY as defence in depth. **UNVERIFIED**: exact activity-type strings and whether `eth.tx.value`/`eth.tx.chain_id` are valid on EIP-1559 and legacy txs. Check Turnkey's policy language reference before shipping.
- **Policy changes** (`POST/DELETE /v1/agent/wallet/policy`) can then no longer be done by api-ts directly. They need a request the custody service signs after a human or 2FA approval, or a "propose, then custody approves" flow (Turnkey consensus votes). **UNVERIFIED**: whether Turnkey's consensus/approval flow fits a non-interactive custody service.

**Code changes:**
- `TurnkeyService.createAgentWallet`: create the sub-org with the custody root, then `createUsers` for the signer, then `createPolicies` signed by custody. This needs a custody signing path that runs outside api-ts (for example a small isolated service with its own key, or a manual runbook).
- `TurnkeyService.createPolicy`/`deletePolicy` (TurnkeyService.ts:545-560) plus agent.ts:3765/3923: turn these into proposals. Keep `listPolicies` and the api-ts guard as a fast pre-check that gives friendly errors.
- Python signer (`bot/services/turnkey_client.py` initialises with `organization_id` + `api_private_key`, ~lines 62-131; `wallet_service.sign_evm_transaction`): it must sign as the **signer user's** API key. If it uses a parent-org key with delegated access, that key must not be a sub-org root user. Map a Turnkey policy denial to a non-retryable `SwapError`.
- **KMS fallback must not bypass Turnkey.** `/internal/sign-transaction` and the circuit-breaker fallback (`bot/services/turnkey_fallback.py`, internal.py:103-105) sign with a KMS "backup key". If agent wallets have a backup key, the cap is bypassed whenever the breaker opens or anyone calls `/internal/sign-transaction`. Agent wallets must have no backup key, or the fallback must refuse `wallet.name LIKE 'agent_%'`. **UNVERIFIED**: I did not read `wallet_service.sign_evm_transaction` or turnkey_fallback.py, so I cannot say whether agent Turnkey wallets have a KMS backup key.
- Apply the same changes to `createSubOrgForTelegramUser` and friends (TurnkeyService.ts:110-192, 248-278) if user wallets should get Turnkey-enforced limits too. Today every one of them uses root quorum 1 with the platform key.

**Migration for existing sub-orgs** (all are root = platform key, threshold 1):
1. While the platform key is still root, add the custody root user and the signer user (`createUsers`), then create the ALLOW/DENY policies above. Derive the cap from the agent's existing `agent-spending-limit-*` policies. If none exist, use a platform default; never "unlimited".
2. Call `updateRootQuorum` to set the root set to {custody} only, which removes the platform key from root. **UNVERIFIED**: whether a root user can drop itself from the root quorum in one activity, and what happens to in-flight activities.
3. Switch the python signer to the signer user's key. Run a dry signing of a tiny testnet tx per chain before cutting over.
4. Backfill a `turnkey_enforced` flag in agent metadata. Keep the api-ts guard while the flag is false, and alert on any sub-org still at platform-root.
5. Roll back by re-adding the platform key as root (custody signs that change). Rehearse this on one sub-org first.

## 5. Coverage note
Read: agentWalletCap.ts (all); agent.ts:1300-1420, 2980-3320, plus grepped 3740-3960; internal.py:30-130 and 360-590; swap_engine.py:731-745, 4255-4334, 4757-4962, plus grepped execute_swap 4084-4560; mcp.ts:1040-1055 (grep elsewhere); pythonProxy.ts (all); FallbackSigningService.ts:30-80; grep surveys of predict.ts, a2a.ts, swap.ts, publicSwap.ts, flexAuth.ts, TurnkeyService.ts, turnkey_client.py and the other api-ts route files.
Skipped or not confirmed: `resolveApprovalResubmit` internals (I trusted its return value); `policyTruth`; the agent.ts policy routes' middleware (I assumed agent-key auth like their siblings); flexAuth API-key branch; `wallet_service.sign_evm_transaction`, turnkey_fallback.py, turnkey_policies.py; the C++ `suwappu_core.parse_int`; the python `/terminal/*` and `/webapp/*` handlers; Solana/Jupiter execution (the guard fails closed when a cap exists); all Turnkey-side semantics (marked UNVERIFIED). No tests, network calls or source edits were made.

## Addendum (conductor, 2026-11-30)

- Open item closed: `api-ts/src/middleware/flexAuth.ts` accepts only Telegram initData or a user JWT/session cookie, not agent API keys, and resolves the *user* wallet. `publicSwap.ts /execute` is therefore not a second route to sign from an agent managed wallet with an agent key.
- Live evidence (production, 16:30 UTC): over-cap execute (0.002 ETH vs 0.001 ETH cap) -> 403 POLICY_VIOLATION in 229 ms, credits refunded with reason "wallet native-value cap"; under-cap execute passed the guard and failed pre-submit in python on balance. Wallet nonce and balance on Base are 0.
- Not done: under-cap swap on-chain (wallet unfunded), production DB audit (no DB access), Turnkey activity log (no access).

## Recipient audit of other server-side signing paths

Read-only review, security-auditor, 2026-11-30, branch HEAD b50b6a8b. No source edits, no production calls.

### F1 [CRITICAL] /webapp/swap/execute signs calldata whose receiver is the vitalik.eth placeholder
- **Where:** `api-ts/src/routes/swap.ts:175` (quote built with `fromAddress = 0xd8dA...6045`), `:338-339` (comment: "No address mismatch check ... Li.Fi rebuilds the tx for the actual wallet anyway"), `:387` + `:554-574` (signs `quote.transactionRequest.data` verbatim with `signWith: wallet.address`). `SwapService.ts:480` sets `toAddress = params.toAddress || params.fromAddress`, so Li.Fi bakes the placeholder in as receiver. Nothing in `/execute` re-fetches or rebuilds the tx. Mounted at `app.ts:228`. Telegram-initData requests skip the Terminal proxy (`pythonProxy.ts:340,378`) and reach this handler. The webapp calls it (`webapp/src/lib/api.ts:360,367`).
- **How it is exploited:** a normal Mini App user with a Turnkey wallet runs GET `/webapp/swap/quote` and then POST `/webapp/swap/execute`. The swap is signed from the user's wallet and the output goes to `0xd8dA...6045`. The user loses the full swap output. No attacker is needed; this is the same bug as the H5 fix in publicSwap.ts, but on the route that never got the fix. On the EVM side, the tx `from` field and the approval/permit context also belong to the placeholder.
- **Preconditions:** Turnkey-provider wallet (`walletProvider === 'turnkey'`), an EVM source chain, and the request coming through Telegram initData.
- **Confidence:** high, from reading the code. Not checked on-chain. Confirm with a Blockscout lookup of recent swaps from webapp Turnkey wallets (compare `toAddress` in `routeData` with the user's wallet), or check the `swaps.route_data` rows where `action.toAddress` is `0xd8da6bf2...`.
- **Real bug or false positive:** real bug. The comment's premise is false: the handler signs `txRequest.data` from the cached quote as is. If the existing tests in `__tests__/swapWebappExecute.test.ts` pass, they mock the quote.
- **Smallest fix:** in `/execute`, call `assertQuoteReceiverMatchesWallet(quote, wallet.address)` (export it from publicSwap.ts) before `createSwapRecord`. In `/quote`, resolve the caller's wallet and pass it as `fromAddress` instead of the placeholder (or re-quote inside `/execute` with `fromAddress = toAddress = wallet.address`). Also select the wallet the quote was built for, not `wallets[0]` (`:311`).

### F2 [MEDIUM] Quote IDs are not bound to a user or route; the quote cache is shared
- **Where:** `swap.ts:98-126` and `publicSwap.ts:~100-114` both use `cacheKeys.quote(quoteId)`. Neither `/execute` checks who created the quote.
- **How it is exploited:** user B executes a quote built for user A's wallet. On `/public/swap/execute` the receiver pin (`publicSwap.ts:763`) blocks this. On `/webapp/swap/execute` (F1) nothing does: B signs from B's own wallet and A receives the output. B can only spend B's own funds, so this is not theft, but a crafted quoteId shared by an attacker (for example "click to claim") sends the victim's swap output to the attacker.
- **Confidence:** medium. This assumes the two routers share the same key namespace, which is how it reads (both call `cacheKeys.quote`).
- **Fix:** store `userId`/`walletAddress` with the cached quote and require them to match on execute. Applying the F1 receiver pin also closes the theft path.

### F3 [INFO / by design] /public/swap/quote and /public/swap/execute: recipient pinned, no IDOR
- `/quote` (`publicSwap.ts:626-704`) does not accept any recipient parameter. `fromAddress = authUser.walletAddress` (or the placeholder), and the receiver defaults to it. `/execute` (`:709-849`) resolves the wallet from `authUser.userId` (`getActiveWallets`) plus the JWT `walletAddress`. The sub-org and `signWith` come from that DB row and not from the request body. The body only accepts `quoteId` and `idempotencyKey`. The tx is built server-side from the server-cached Li.Fi quote. `assertQuoteReceiverMatchesWallet` (`:127-139`, applied at `:763`) pins the receiver to the signing wallet, so a placeholder or foreign quote is rejected. Caller-chosen recipients are not possible here, so send-to-address is not exposed. Remaining gap (LOW): `txRequest.from` is not compared to the wallet. It does not affect where funds go, because the receiver check is the control that matters.

### F4 [INFO] FallbackSigningService only forwards server-built txs
- `api-ts/src/services/FallbackSigningService.ts:31-116` is reachable only through `withSigningFallback(...)` from the route handlers (publicSwap.ts:831, swap.ts:485,567). The handlers pass the same server-built `unsignedTransaction` object, the DB `wallet.id`, and the DB `user.id`. The caller cannot supply tx fields. It authenticates with `X-Internal-Key` (it fails closed if `INTERNAL_API_KEY` is unset). The service adds no recipient check of its own, so it is exactly as safe as the route that calls it. F1 therefore also applies to the KMS fallback path.

### F5 [INFO] Python internal endpoints trust the caller for content
- `api/routes/internal.py` `/internal/sign-transaction` (~58-116): `X-Internal-Key` is checked with `hmac.compare_digest` against `INTERNAL_API_KEY` (the AGENT_API_KEY fallback has been removed), and the ownership check requires `wallet.user_id == request.user_id` (~78). It signs the caller-supplied `unsigned_transaction` verbatim, with **no recipient or content check**. Anyone holding `INTERNAL_API_KEY` can sign arbitrary txs from any wallet whose `(wallet_id, user_id)` pair they know. Treat the key as equivalent to all backup keys.
- `/internal/agent/execute-swap` (~411-485): it checks `X-Internal-Key` and `_verify_agent_owns_wallet` (agent UUID ↔ wallet/user). `quote_data`/`raw_quote` come from the caller. Python does not check the recipient and relies on the TS `managedQuoteRecipientOk` in agent.ts. Not traced deeper, as scoped.

### Not read
- `predict.ts` `signRawPayload` (EIP-712 Polymarket orders), `TurnkeyService.signTransactionForAgent` callers, `SmartAccountService`, `publicSwapGuard.ts`, `flexAuth.ts` internals, `/webapp/swap/build|record|submit-jito`, the Python swap engine that `execute-swap` hands off to, the Solana branches of every route, and the tests in `__tests__/swapWebappExecute.test.ts`.

## Production verification after PR #1152 (2026-11-30 17:19 UTC)

- Redirected managed swap (quote with `to_wallet_address` = burn address) -> 403 POLICY_VIOLATION at execute.
- Prediction order with a cap set -> 403 POLICY_VIOLATION.
- Over-cap swap -> 403; under-cap swap to own wallet passes the guards and stops on the empty balance.
- Boot integrity check (production database): 9 agents with a managed wallet, 0 with spoofable metadata keys, 0 Polymarket accounts, 0 recorded swaps paying the quote placeholder.
- Not verified live: the rebuilt Mini App execute path (needs a funded Telegram user wallet), the idempotency replay stop, an under-cap swap landing on-chain.

## Simulation evidence (2026-11-30, Base mainnet state, no funds, nothing broadcast)

A testnet cannot run these EVM swaps: the router (Li.Fi) has no testnet support (`bot/config/chains.py:126`), and on EVM chains the agent API has no non-Li.Fi signing route (pure-Solana swaps sign through Jupiter and are not covered here). The equivalent no-funds proof is `eth_simulateV1` on Base's public node (`mainnet.base.org`), with only the sender's balance overridden. Script: `scripts/audit/simulate_swap_recipient.py`. Sender in every case: the test agent's managed wallet `0x6e3F…10eC`; 0.0005 ETH -> USDC.

| Case | Transaction | Simulated result (state block) | USDC final recipient |
|---|---|---|---|
| A. Old Mini App behaviour | Li.Fi quote built for the placeholder `0xd8dA…6045`, executed from the wallet | success, block 64346045 | **placeholder** `0xd8dA…6045` (0.817720 USDC) |
| B. New behaviour | Li.Fi quote rebuilt for the signing wallet | success, block 64346046 | the wallet (0.817720 USDC) |
| C. Production's own output | the unsigned transaction `POST /v1/agent/swap` returned for the wallet | success, block 64346138 | the wallet (0.811170 USDC) |

These are simulations, not mined transactions: `eth_simulateV1` ran each call against the stated block's state with the sender's balance overridden, and nothing was broadcast. A demonstrates the execution semantics of the old path (the call succeeds and the output is transferred to the placeholder), not a transaction that happened. B and C show the rebuilt transaction pays the signer.

Still not proven by this: Turnkey signing and broadcast of a managed agent swap (needs a funded wallet), the Mini App route end to end (needs a Telegram user session), and the idempotency replay stop.
