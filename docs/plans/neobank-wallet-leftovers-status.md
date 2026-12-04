# Wallet leftovers status (triage + wallet claim links + deposit sync + labels)

MONEY-PATH + SECURITY (custody). api-ts only. Last updated: code for B3 + B5 written, `bun run check` green; NOT yet restarted (no live run of B3 yet).

## A. Triage verdicts
1. `w.ts` "C 1271 owner EIP-191 refused": TEST ARTEFACT, no product bug. Deterministic re-run (`bun w.ts C`): owner signature accepted (200), non-owner 401, and the flagged check returned 200. The script expected 401 for `owner.signMessage(m)`, but that signs `hashMessage(m)`, the same digest as the `rawSign(owner, hashMessage(m))` used for the accepted case, and the test contract (ecrecover == owner) correctly accepts it. Not rate limiting, not nonce reuse, not confirmRpcUp, not a wrongly refused valid signature. Script expectation changed to 200.
2. `v2.ts` 5 failures (scripts edited in the live dir, not re-run yet):
   - (g)4 ledger +4 vs +2: EXPECTED under the new setup. Auto-mining Hardhat confirms at once: submit(2) + confirm(2) = 4 entries (neobank-proof.md "Confirm path"). Replay stays idempotent (c1 == c2). Script now expects +4.
   - (7) VALIDATION_ERROR vs REQUEST_TOO_LONG: PRE-EXISTING (since #1159, `idem` regex 8-128 in webApprovable.ts). The strict schema rejects a long BODY idempotencyKey before the middleware length check, which is only reachable via the `Idempotency-Key` header. Script now sends the header (if the body also carries a key it wins; adjust if it still fails).
   - (b) flexAuth public swap + agent approvals 403 vs 401: PRE-EXISTING (also in older v.out). The bank token is refused (403 TRADING_PROOF_REQUIRED / INSUFFICIENT_SCOPE). Still a refusal. Script accepts 401|403.
   - (d) poll "code wiped": SCRIPT BUG (`Lc === null` on a string const, always false). Server returned declined + locked. Script fixed.

## B. Built so far (code, `bun run check` green)
- B3 wallet-bound claim links:
  - `BankRemittanceService`: `Recipient` gains `{ kind: 'wallet'; address }`; checksum validated strictly (`isAddress(strict)`), stored lowercase as `metadata.claimFor.wallet`; refused if the address is one of the SENDER's own wallets; `recipientRef` = checksum address; `boundRecipient.basis = 'wallet_address'`.
  - `claimEligibility`: wallet-bound link is redeemable only when `live.via === 'wallet'` and `live.wallet` (the session wallet) equals the bound address. Else `CLAIM_WALLET_REQUIRED` (Telegram / Mini App / agent / non-wallet web) or `CLAIM_WALLET_MISMATCH` (another wallet), both 403. Preview returns `eligible` + `reason` (`wallet_required` | `wallet_mismatch`) through the same path as the username flow. Claim locking / expiry / refund code untouched.
  - `routes/bank/remittance.ts`: `SendSchema` + `wallet` kind; `liveOf` returns `{ via: 'wallet', wallet }` for wallet sessions; a web session that is not a wallet session creating a wallet link gets 403 MINIAPP_ONLY.
  - `webApprovable.ts`: `SendStrict` + `wallet`; `build` allows it ONLY for wallet sessions (Telegram web: MINIAPP_ONLY; unbound `claim`/username links stay Telegram-only on web). Summary title "Create a claim link for a wallet", typed-data recipient "Claim link for wallet 0x...", never the sender's own wallet. `SessionCtx` threaded via `buildSummaryFor` / `bankWebApproval`.
- B5 labels: `labelAddress()` in webApprovable.ts: send/transfer to an address now says "your connected wallet 0x..." (session wallet or any `external` wallet of the owner), "your Suwappu wallet 0x..." (own non-external), "Suwappu user 0x..." (another user's linked wallet). Used for `lines`, `to.display` (= typed-data recipient).
- errors: `CLAIM_WALLET_REQUIRED`, `CLAIM_WALLET_MISMATCH` (403).

## Remaining
- Inbox: list wallet-bound links for the matching wallet session (BankOverviewService.claimsIncoming + overview route).
- B4 deposit sync for wallet sessions.
- C live verification (invoice matcher, wallet-claim, Telegram web on /wallet/*), single restart (time to be recorded here).
- check:openapi, check:mcp, SDK types, "CHANGED" blocks in the two status files.
