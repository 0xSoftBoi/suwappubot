# Neobank web security fixes (round 1) status

State at this update: IN PROGRESS, `bun run check` NOT yet run on the new code. Contract for the UI: top of `neobank-web-approvals-status.md` ("CHANGED (security round)").
Legend: DONE-UNVERIFIED = code written, not yet type-checked/live-verified. Nothing below is claimed verified yet.

| # | Finding | State | Fix | Where | Verified |
|---|---|---|---|---|---|
| 1 CRITICAL | web login minted `src:'telegram'` JWT in shared `suwappu_auth` | PARTLY: token lib, bankAuth done; bankWebLogin.ts + logout NOT yet switched | cookie `suwappu_bank_web` (host-only, Strict, Path=/bank, 12h), `src:'bank_web'`, `aud:'suwappu-bank-web'`, `jti`, HKDF-derived key; bankAuth accepts only it, only on `/bank/app` | `src/lib/bankWebToken.ts`, `middleware/bankAuth.ts`; TODO `routes/bankWebLogin.ts`, `routes/bank.ts` | no |
| 3 HIGH/MED | secret-revealing GETs | DONE-UNVERIFIED | `MINIAPP_ONLY` list + reviewed `WEB_OK_GET` list, unlisted GET denied (403 MINIAPP_ONLY), enforced in bankAuth before the approval hook | `middleware/bankWebPolicy.ts`, `middleware/bankAuth.ts`; table TODO in `neobank-web-auth-status.md` | no |
| 2 HIGH | device-code phishing | PARTLY: 8-char alphabet, code helpers, `code_attempts` column done; typed-code endpoint NOT done | | `services/bank/webApprovals.ts`; TODO `routes/bank/approvals.ts`, `routes/bankWebLogin.ts` | no |
| 4 MED | no revocation | PARTLY: table (drizzle 0053 + journal + `database/bank_ddl/web_sessions.py`), `services/bank/webSessions.ts` (cap 5, 15 s cache) done; Mini App endpoints + logout NOT done | | `db/schema/bankWebSessions.ts` | no |
| 5 MED | stored bodies | DONE-UNVERIFIED: body never inserted, nulled on every transition, rows deleted 24 h after expiry, no-op predicate fixed | | `services/bank/webApprovals.ts`, `middleware/bankWebApproval.ts` | no |
| 6 LOW | init-data replay | PARTLY: `init_data_hash` unique column + `decide(...initDataHash)` param done; auth_date check + route wiring NOT done | | | no |
| 7 | truncation -> 400 | DONE-UNVERIFIED (`REQUEST_TOO_LONG`) | | `middleware/bankWebApproval.ts` | no |

Decision: the generic Telegram-widget `suwappu_auth` session is NO LONGER accepted by the bank; bank web access = bot-approved login only. Revocation latency: <= 15 s on other instances (in-memory live cache), immediate on the instance that revokes.
Local-stack restarts used: 0.
