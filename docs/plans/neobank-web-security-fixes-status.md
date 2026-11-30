# Neobank web security fixes (round 1) status

State: IN PROGRESS (this file is written first and updated as items land). Table: finding -> fix -> where -> verified how.
Contract changes for the UI: top of `neobank-web-approvals-status.md` ("CHANGED (security round)").

| # | Finding | Fix | Where | Verified |
|---|---|---|---|---|
| 1 CRITICAL | web login minted `src:'telegram'` JWT in shared `suwappu_auth` | dedicated host-only `suwappu_bank_web` cookie (Strict, Path=/bank), `src:'bank_web'`, `aud:'suwappu-bank-web'`, `jti`, 12h, signed with HKDF-derived key; bankAuth accepts only it, only on `/bank/app`; generic `suwappu_auth` no longer accepted by the bank | `src/lib/bankWebToken.ts`, `middleware/bankAuth.ts`, `routes/bankWebLogin.ts` | pending |
| 2 HIGH | device-code phishing | approver TYPES the 8-char code; server compares constant-time; 5 attempts then `LOGIN_CODE_LOCKED`; code never returned to Mini App | `routes/bank/approvals.ts`, `services/bank/webApprovals.ts`, `routes/bankWebLogin.ts` | pending |
| 3 HIGH/MED | secret-revealing GETs | `MINIAPP_ONLY` deny-by-default GET policy | `middleware/bankWebPolicy.ts` (table in `neobank-web-auth-status.md`) | pending |
| 4 MED | stateless 12h JWT, no revocation | `bank_web_sessions` + per-request live row check (cache 15 s), logout/revoke/revoke-all, cap 5 | `db/schema/bankWebSessions.ts`, `drizzle/0053_*`, `database/bank_ddl/web_sessions.py`, `services/bank/webSessions.ts` | pending |
| 5 MED | stored request bodies | no body stored at all (hash + summary only); rows deleted after 24 h; fixed no-op prune predicate | `services/bank/webApprovals.ts`, `middleware/bankWebApproval.ts` | pending |
| 6 LOW | init data replay | auth_date <= 60 s, init-data hash recorded (unique) | `routes/bank/approvals.ts` | pending |
| 7 LOW/INFO | silent truncation, no-op predicate | explicit 400 `REQUEST_TOO_LONG`; predicate fixed | `middleware/bankWebApproval.ts`, `webApprovals.ts` | pending |
