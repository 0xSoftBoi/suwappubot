# Session-key feature security audit (read-only, diff origin/main...HEAD)

> **Status after the fix rounds in PR #1155 (read this first).** This audit describes the code as first built. Since then: the cap ceiling is `AGENT_SESSION_MAX_DAILY_CAP_WEI` (default 1 ETH), not 10 ETH (F1, F4); with an active session the API no longer falls back to the custody signer for swaps from that chain — it refuses, and `NOT_ELIGIBLE_AND_OVER_CAP` no longer exists (F2); delegations carry a TimestampEnforcer expiry (30 days default, 90 max), so F4 reduces to "no minimum output and no call-count limit until expiry"; revoke is confirmed on-chain and error text no longer reaches callers. Still open: the agent API key sets and removes its own limits, and the custody signer on the servers is unconstrained.

Encoding (lib/sessionDelegation.ts) assumed correct per brief. All findings below are system-level.

## F1 [HIGH] api-ts/src/services/AgentSessionService.ts (createSession) + routes/agentSession.ts:73 — caps are self-set by the same key that swaps
- exploit_path: stolen agent API key (swap:execute) -> DELETE session -> POST with per_tx=daily=1e19 (10 ETH) -> or simply DELETE and keep swapping via custody signer.
- preconditions: agent API key with swap:execute.
- confidence: high. Real bug (design): no owner/human approval binds the caps; validators.ts caps at 10 ETH only.
- fix: caps changes/revoke require a separate owner credential (dashboard session + 2FA) or a timelock; revoke must not re-enable custody fallback.

## F2 [HIGH] api-ts/src/routes/agent.ts maybeSessionExecution — custody-signer fallback is unconstrained
- exploit_path: any swap the delegation cannot express (ERC-20 in, bridge/toChain!=fromChain, non-allowlisted Li.Fi facet, non-Base chain, over-cap AND not expressible -> NOT_ELIGIBLE_AND_OVER_CAP) returns undefined -> custody (Turnkey root) signs with only API guards.
- preconditions: stolen API key or compromised api-ts.
- confidence: high. Real: the chain limit bounds only the session path; the custody path is unchanged from before.
- fix: when an active session exists for the wallet, refuse ALL custody-signed swaps on that chain (and ideally all chains) unless an owner-approved override exists.

## F3 [CRITICAL for threat B] routes/agentSession.ts loadDeps signDigest — api-ts holds raw-hash Turnkey signing for the owner key
- exploit_path: compromised api-ts calls turnkey.signRawPayload(HASH_FUNCTION_NO_OP) on any digest -> signs arbitrary txs / 7702 re-delegations / Permit2 / ERC-1271 for any agent wallet. Chain caveats are moot.
- preconditions: api-ts process compromise (or its Turnkey credentials).
- confidence: high. Pre-existing capability, but this change adds a raw NO_OP digest path that Turnkey policies cannot parse; check turnkey_policies do not now allow raw-hash for these sub-orgs permanently.
- fix: move owner signing for setup/revoke behind a Turnkey policy that pins the exact digest set (or a user-approved activity), deny HASH_FUNCTION_NO_OP outside setup.

## F4 [HIGH for threat C] sessionDelegation.ts:230-236 — no expiry, no minOut, no call-count
- exploit_path: holder of session key crafts native-in GenericSwapFacetV3 call, receiver=owner (pinned), minAmountOut=0, SwapData routed through an attacker-seeded pool of a worthless token on a Li.Fi-whitelisted DEX -> ~100% of daily_cap extracted per 24h, every day, indefinitely (max 10 ETH/day per validator). Plus gas top-up: 4x seed/day (default 2e14 wei/day) to the session address.
- preconditions: session private key (decrypt via KMS/Python compromise).
- confidence: high. Real; docs disclose "no slippage" but not that it equals full-cap extraction with no end date.
- fix: add TimestampEnforcer (e.g. 7-30d expiry), LimitedCallsEnforcer, and consider pinning minAmountOut via an output-check enforcer (e.g. ERC20BalanceChange on owner).

## F5 [MEDIUM] AgentSessionService.ts createSession catch / revokeSession — on-chain-live delegations become unrevocable via API
- exploit_path: (a) sendRawTransaction times out but tx propagated, or setupTxHash DB update fails -> row 'failed' while 7702+delegations are live; DELETE only selects active/pending -> 404. (b) DELETE while setup pending: revoke uses pending nonce N+1 == authorization nonce consumed by setup -> revoke tx invalid after setup mines, yet response says submitted:true; revoke receipt is never checked. (c) failed on-chain revoke leaves delegation valid forever; a later re-setup to the same impl does not disable old ones.
- confidence: (a)(c) high, (b) medium (depends on node pool nonce accounting).
- fix: revoke must operate on any row with stored signatures; confirm revoke receipt and re-try; refuse DELETE-onchain until setup is final; reconcile job that disableDelegation()s every signed-but-not-active delegation.

## F6 [MEDIUM] AgentSessionService.ts revokeSession onchain.error / callPythonSessionWallet — error leakage
- exploit_path: raw exception message returned to client; viem HTTP errors embed the RPC URL (often containing the provider API key); session-wallet error embeds internal URL.
- fix: return a fixed message + correlation id; log details server-side only.

## F7 [LOW] gitbook/api-reference/wallets.md — overstated claims
- "The session key, not your custody key, then signs swaps" — only same-chain Base ETH-in Li.Fi swaps; everything else still custody-signed. "ERC-20 paths are blocked" — blocked for the session key only; the API routes them to the custody signer without chain limits. Revoke section omits that the session can be re-created with new caps by the same key.

## F8 [LOW] agentSession.ts — rate limit is generic tier limit; each POST spends a gas seed + fee from the owner into a fresh session address (griefing loop via DELETE/POST); pending row with a dropped tx stays pending forever and blocks re-create until DELETE.

## Non-issues checked
- Cross-agent IDOR: all three routes key off c.get('agent'); Python re-binds delegation.agent_id, session wallet user_id, owner address. OK.
- Python _load_session_context re-validates DM target, value 0, selector, single execution == quoted Li.Fi tx. OK.
- Double POST: lower-id-wins + partial unique index. OK.
