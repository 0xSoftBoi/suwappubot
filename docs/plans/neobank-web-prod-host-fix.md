# Bank web: production host/IP fix (status, kept current)

## Real chain
browser -> Cloudflare -> Worker `cloudflare/suwappu-router.worker.js` (re-issues to `https://terminal-production-7906.up.railway.app`; Host+SNI come from the target URL; sets `X-Forwarded-Host: terminal.suwappu.bot`, `X-Forwarded-Proto`; `new Request(target, request)` copies other headers incl. `CF-Connecting-IP`, `X-Forwarded-For`) -> Railway edge -> terminal nginx (`proxy_set_header Host $host` => railway.app host; `X-Forwarded-For $proxy_add_x_forwarded_for`; `X-Real-IP $remote_addr`; does NOT strip CF-Connecting-IP; sets no cf-provenance) -> api-ts (private net).
So api-ts sees `Host: terminal-production-7906.up.railway.app`. The old default `BANK_WEB_HOSTS=terminal.suwappu.bot` 404'd every web-login call and ignored the cookie.

## Part 1 design
### (a) Host gate: option (i) chosen
Default `BANK_WEB_HOSTS` = `terminal.suwappu.bot,terminal-production-7906.up.railway.app` (code default in EnvService + bankWebHost fallback). Only `Host` is trusted; `X-Forwarded-Host` is never consulted (forgeable by direct callers).
- Can a client reach api-ts directly with the terminal Host? `api.suwappu.bot` goes through the Worker, which fixes Host to `api-ts-production.up.railway.app` (a client Host header is discarded). The Railway edge routes by Host/registered domain, so sending `Host: terminal-production-7906...` to the edge reaches the TERMINAL service (nginx), never api-ts. api-ts has no public path where the client controls Host, except through terminal nginx, which is exactly the intended path. Residual (cannot fully rule out without a Railway test): a Railway edge quirk that routes on SNI while forwarding a foreign Host; then the attacker still only gets the same API with a host-only cookie they cannot obtain for the victim.
- What a client hitting `terminal-production-7906.up.railway.app` directly gains: nothing new. It is the same terminal nginx; the session cookie is host-only to whatever host the browser used; web non-GETs need `Origin` in ALLOWED_ORIGINS (the railway.app origin is NOT in it => 403 CSRF) plus `X-Suwappu-Web: 1`; login binding cookie is Strict + hash-bound.
- Option (ii) (nginx-only header, e.g. `X-Suwappu-Via: <secret>` set by nginx and checked by api-ts) is NOT relied on for this release; see "Requests for the UI/infra agent".
### Other host assumptions (checked)
- CSRF/Origin: `bankAuth` uses `ALLOWED_ORIGINS`; default includes `https://terminal.suwappu.bot` (prod env override must keep it: verify Railway var).
- Cookies: `bankWebLogin.ts` sets host-only cookies (no `Domain`), Strict, Secure, Path=/bank(/web-login). Browser stores them for terminal.suwappu.bot (the URL it requested).
- No absolute URL is built from Host in bank code (grep: only `c.req.url` for query string and agent paid resources, unrelated). Deep links use the bot username.
### (b) Client IP
`webLoginIp`: 1) `CF-Connecting-IP` if it parses as an IP (route is already host-gated = via terminal nginx; Cloudflare overwrites client-supplied values on the proper path; the Worker does not send cf-provenance so the generic provenance gate could never trust it); 2) hop-count XFF rule (default 3 from right: `client, CF egress, railway edge/nginx`); 3) socket peer; else `unknown`. Never throws. Per-IP start limit raised 10 -> 30/min; global ceiling 120/min, per-login and per-user caps unchanged. Trade-off: someone hitting the terminal railway origin directly can forge CF-Connecting-IP to dodge the per-IP bucket; bounded by the global ceiling.
Log: one `info` line per login start, message `[bank] web-login ip derivation`, fields `xff`, `cfConnectingIpPresent`, `cfConnectingIp`, `derivedIp`, `source` (`cf|xff|socket|none`), `hops`. No cookies/codes.
### (c) Post-deploy verification
```
# via terminal: expect 200 JSON {loginId, code, deepLink, expiresAt} (+ Set-Cookie suwappu_wl)
curl -sS -i -X POST https://terminal.suwappu.bot/bank/web-login/start -H 'Content-Type: application/json' -d '{}'
# directly on the api host: expect 404 {"error":"NOT_FOUND"}
curl -sS -i -X POST https://api.suwappu.bot/bank/web-login/start -H 'Content-Type: application/json' -d '{}'
# forged X-Forwarded-Host must not help: expect 404
curl -sS -i -X POST https://api.suwappu.bot/bank/web-login/start -H 'X-Forwarded-Host: terminal.suwappu.bot' -d '{}'
```
Then in Railway api-ts logs search `web-login ip derivation`: `derivedIp` must be your public IP and `source` `cf`. If `source` is `xff`/`socket`, adjust `BANK_WEB_LOGIN_PROXY_HOPS` using the logged `xff`.

## Local verification
Ran against the local stack with `BANK_WEB_HOSTS` UNSET (prod default), script `live/v_host.ts` (16/16 PASS on a fresh run; a 2nd run hit TOO_MANY_PENDING = expected approval cap): start 200 with the prod header shape; binding + session cookies host-only (no Domain); derived IP 203.0.113.7 (source `cf`); XFF-only fallback picks 3rd-from-right; complete -> cookie -> GET /bank/app/summary 200; web POST with Origin https://terminal.suwappu.bot -> 202 approval; Origin railway.app -> 403 CSRF; Host api-ts-production.up.railway.app / api.suwappu.bot -> 404 and cookie ignored (401); forged X-Forwarded-Host with non-allowed Host -> 404; malformed XFF/CF-Connecting-IP -> 200, falls back to socket (no 500). Prod-default run 21:43:27-21:44:46 UTC (twice); local override (`restart.sh`) restored at 21:43:35 and again 21:44:46 UTC, api-ts on :8123 healthy.

## Requests for the UI/infra agent
- Optional hardening (not required): nginx in the bank locations `proxy_set_header X-Suwappu-Via <shared secret>;` and `proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;` (explicit), and strip inbound `X-Suwappu-Via`; then api-ts can require the header instead of relying on Host.
- Confirm Railway prod `ALLOWED_ORIGINS` / `BANK_WEB_HOSTS` env overrides (if set) include the values above.

## Part 2
Verified against code; fixed items include `bun run check` green, `check:openapi` in sync, `check:mcp` informational.
| id | verdict | action |
|---|---|---|
| C09 | CONFIRMED | added U+061C to `isBadChar` |
| C10 | CONFIRMED | invoice-pay `idempotencyKey` now optional (header fallback already enforced in handler) |
| C13 | CONFIRMED | non-OK Telegram response now logged |
| C18 | SKIPPED | dropping columns from an already-applied migration + Python DDL; nit, risk > value |
| C26 | CONFIRMED | `parseUa` handles CriOS/EdgA/EdgiOS/FxiOS |
| C36 | SKIPPED | Python settings, outside api-ts; env parity only |
| C37 | SKIPPED | tests not requested |
| C51 | ALREADY FIXED | `isUserSelectableAccount` (fx dest) + `SYSTEM_LABEL` in webApprovable present |
| C52 | SKIPPED (API OK) | poll (`wl-poll`) and complete (`wl-complete`) are already separate buckets; keeping loginId on 429 is UI |
| C53 | SKIPPED | UI handoff work |
| C08 | CONFIRMED | DDL header ref -> 0054 |
| C17 | SKIPPED | confirmed unused var + stale comment, harmless; removal churns env schema |
| C31 | CONFIRMED | DDL header ref -> 0053 |
| C38 | CONFIRMED | store outage now 503 `SESSION_UNAVAILABLE` (no loginRequired); `SESSION_REVOKED` only for a missing row. UI should not sign the user out on 503 |
| C39 | CONFIRMED | header lists 0053/0054/0055 |
| C40 | CONFIRMED | `code` marked legacy/unwritten |
| C45 | CONFIRMED | `revokeOne` evicts again after the UPDATE |
| C46 | CONFIRMED | account existence pre-checked before the consuming UPDATE |
| C47 | SKIPPED | type-union nit, superset is harmless |
| C50 | CONFIRMED | `OpenAccountSchema.label` rejects reserved `remit:/escrow:/earn:` prefixes |
