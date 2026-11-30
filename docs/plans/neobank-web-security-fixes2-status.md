# Neobank web security fixes, round 2 (status)

Principle: a web session may request approval ONLY for routes with a dedicated, reviewed summary builder fed by a STRICT parse of the body. Everything else is Telegram-only (403 `MINIAPP_ONLY`, no approval row).

STATE (verified on the local live stack, api-ts restarted from the working tree, migration 0054 applied to `suwappu_data_live`; `bun run check`, `check:openapi` green, `check:mcp` informational list + exit 0, DDL parses + black 100 clean, SDK `tsc` clean):

| Item | State | Evidence |
|---|---|---|
| 1 WEB_APPROVABLE allow-list | DONE | `middleware/bankWebPolicy.ts` (`classifyForWeb`: any non-GET not WEB_SAFE / approvable / approvals decide-cancel -> MINIAPP_ONLY, before CSRF/approval). Live: payroll runs, escrows, remittance claim, agents/pay, ramps/offramp, credit/draw -> 403 MINIAPP_ONLY, row count unchanged |
| 2 strict parse before hashing | DONE | `z.strictObject` at every level in `services/bank/webApprovable.ts`; hash = sha256(canonicalJson(parsed)). Live: `username:'mom'` + address -> 400 UNKNOWN_FIELD {username}, nested `recipient.name` -> 400, no row. Changed amount on re-submit -> 403 APPROVAL_MISMATCH |
| 3 faithful summaries + binding | DONE | `webApprovable.ts` builders; live summaries show full address + chain, exact amount/asset, paying account, @bob_b resolved to "Bob (@bob_b)", fx from/to accounts, invoice issuer (unverified label) / due / description. `binding` re-checked in `bankWebApproval.ts` (409 APPROVAL_CHANGED; not forced live, code path only) |
| 4 prompt limits | DONE (bug fixed this session) | `createOrReuseApproval` (advisory lock). The 500 was a raw `Date` bound in a `sql` template (postgres driver rejects it): fixed with `.toISOString()::timestamptz` in `services/bank/webApprovals.ts`. Live: 3 pending ok, 4th -> 429 TOO_MANY_PENDING, identical request -> same approvalId `reused:true`, older pending not expired; 6/10min limit hit organically (429) |
| 5 web-login hardening | DONE | HMAC code hash only (live: `code` null, `code_hash` 64 hex); `viewer_id` first-viewer binding (opener 200, other user GET/decline 404); host gate; bot message `notifyWebSignIn`; wrong code x5 -> LOGIN_CODE_LOCKED, hash wiped |
| 6 invoice create | DONE | receiving account must be the owner's (live: non-owned -> 403 FORBIDDEN) + 10/min per owner |
| 7 GET masking | DONE (decision table below) | |

## Host check (item 5): what api-ts receives
`terminal/nginx.conf` (api proxy location, read-only) sets `proxy_set_header Host $host;` plus X-Real-IP / X-Forwarded-For / X-Forwarded-Proto. It does NOT rewrite Host to the upstream, so api-ts receives `Host: terminal.suwappu.bot` for real logins. Implemented: `lib/bankWebHost.ts` checks the `Host` header only against `BANK_WEB_HOSTS` (default `terminal.suwappu.bot`; never loosened). X-Forwarded-Host is NOT consulted (no trusted-proxy mechanism guarantees it). Direct hits on api.suwappu.bot carry their own Host -> 404 on `/bank/web-login/*`, web cookie ignored. No nginx change needed. If nginx were ever changed to `Host $proxy_host`, logins would 404: keep `Host $host`.
LOCAL ONLY: `live/env.sh` sets `BANK_WEB_HOSTS=terminal.suwappu.bot,localhost,127.0.0.1` (this was already present; the earlier "Login failed" was not the host gate).

## Per-route field table (body field -> shown as / validated)
| Route | Field | Shown as / validation |
|---|---|---|
| POST /transfers | fromAccountId | paying account name (server label, owner-checked, active, not system) |
| | toAccountId | own account name, or owner's name + @handle + destination account id; non-user owner -> MINIAPP_ONLY |
| | toExternal.address | full address + chain; chain-format validated |
| | amount / amountMinor | exact amount in the paying account's asset (decimals from server table); exactly one |
| | memo | "Memo (written in the browser, shown as typed)"; control/bidi chars -> 400 |
| | idempotencyKey | required (body or header), 8-128 chars; not shown |
| POST /remittance/send | recipient.kind user | telegramId|username resolved server-side to name + @handle; binding `user:<id>` |
| | recipient.kind address | full address + chain |
| | recipient.kind claim / payout | MINIAPP_ONLY |
| | autoEarn | shown line |
| | others as /transfers | |
| POST /fx/execute | fromAccountId, toAccountId | both owner-checked, shown by name; amount in from asset |
| | slippage, minToMinor, requireDirect | shown; rate stated as "set when it runs" |
| POST /payments/invoices/pay | invoiceId / slug | invoice loaded from DB: issuer (verified only if equals org name; else "NOT verified"), pays-into, description + line items (issuer text), amount due; binding = invoice id + payee + amount + asset |
| | fromAccountId, amountMinor | owner-checked, asset/chain must match invoice; amount <= outstanding |
Any unknown key anywhere -> 400 UNKNOWN_FIELD.

## GET masking decisions (item 7)
| Route | Decision |
|---|---|
| /ramps/external-accounts, /ramps/virtual-accounts, /payroll/payees, /orgs/:orgId/books/export.csv | MINIAPP_ONLY (live: 403 for the first three) |
| /accounts/:id/statement | stays web-readable: ledger lines only, no bank account numbers/IBANs (on-chain addresses only) |
| /ramps/transfers(/:id) | stays: metadata holds provider state, quote and an on-chain deposit address, no bank numbers (reviewed in `BankRampService`) |

## Scenario results (live, `live/r2v.ts`, `v2.ts`, `lock.ts`)
- (a) PASS decoy -> 400 UNKNOWN_FIELD, no row.
- (b) PASS address send: full address/chain/amount/account in summary; changed amount refused; approved in Mini App; executed once to that address, 1.5 USDC (transfers 59 -> 60); replay -> 403 APPROVAL_USED.
- (c) PASS @bob_b -> "Bob (@bob_b)".
- (d) PASS 403 MINIAPP_ONLY, no rows.
- (e) PASS TOO_MANY_PENDING; identical -> same id.
- (f) PASS non-allowed host -> 404; allowed host full login works; code hashed; cookie ignored off-host (401).
- (g) PASS fx (1 USDC -> EURC) and invoice pay (9 USDC, GAhdl_DcjFMSZyvt) summaries + exactly-once execution; invoice replay -> APPROVAL_USED.
- (h) PASS: token as suwappu_auth/Bearer rejected elsewhere (403/401, the old script expected only 401), forged tokens 401, wrong code x5 locks (and correct code after is refused), revoke/logout signs out, replay returns original transfer, Mini App `check.ts` summary and feed ALL PASS. `check.ts inbox` has one expected FAIL ("invoice due x2") because the scenarios paid those two seeded invoices. Resolve checks not run here.
- Note: old `v.ts` read the plaintext code from the DB; `v2.ts` uses the code from the start response. Idempotency key > 128 now fails earlier as 400 VALIDATION_ERROR (stricter than REQUEST_TOO_LONG).

## Not verified live
- 409 APPROVAL_CHANGED (recipient changed between approval and execute) and the Telegram "signed in" message (no real bot token; code path only).

## Requests for the UI/infra agent
- None for nginx. UI: handle new error codes MINIAPP_ONLY, UNKNOWN_FIELD, TOO_MANY_PENDING, APPROVAL_RATE_LIMITED, APPROVAL_CHANGED; show summary `to`, `fromAccount`; login copy: user TYPES the code.
