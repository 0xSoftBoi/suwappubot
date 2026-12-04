# Wallet leftovers status (triage + wallet claim links + deposit sync + labels)

## A. Triage verdicts
1. `w.ts` "C 1271 owner EIP-191 refused": TEST ARTEFACT, no product bug. Deterministic re-run: owner signature accepted (200), non-owner 401. The script expected 401 for `owner.signMessage(m)`, but that signs `hashMessage(m)`, the same digest as the `rawSign(owner, hashMessage(m))` used for the accepted case, so the test contract (ecrecover == owner) correctly accepts it. Not rate limiting, not nonce reuse, not confirmRpcUp. Script expectation changed to 200.
2. `v2.ts` 5 failures:
   - (g)4 ledger +4 vs +2: EXPECTED under the new setup. Auto-mining Hardhat confirms immediately: submit(2) + confirm(2) = 4 entries (neobank-proof.md "Confirm path"). Script updated to +4. Replay is still idempotent (c1 == c2).
   - (7) VALIDATION_ERROR vs REQUEST_TOO_LONG: PRE-EXISTING (since #1159). The strict schema (`idem` regex 8-128) rejects an over-long BODY idempotencyKey before the middleware length check, which is only reachable via the `Idempotency-Key` header. Script now sends the header.
   - (b) flexAuth public swap + agent approvals 403 vs 401: PRE-EXISTING (also in older v.out). The bank token is refused (403 TRADING_PROOF_REQUIRED / INSUFFICIENT_SCOPE), still a refusal. Script accepts 401|403.
   - (d) poll "code wiped": SCRIPT BUG (`Lc === null` on a string const, always false). Server returned declined + locked. Script fixed.
