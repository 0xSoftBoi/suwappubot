# Suwappu Bank web version: production verification (2026-12-03)

Merged #1159 as eb9dad7. Automatic deploys rolled python-api first, then api-ts and terminal.

| Check | Result | Evidence |
|---|---|---|
| Services on the new build | PASS | api-ts fingerprint 90315945ac71 -> 88993ab312fa; python-api 5ab0e2cab80c -> 1d78c9bb0269; terminal bundle index-Er3GWSYB.js -> index-DhlclP-l.js |
| Sign-in start through terminal.suwappu.bot | PASS | POST /bank/web-login/start 200 with loginId, code, deepLink, expiresAt; binding cookie set |
| Sign-in start direct to api.suwappu.bot | PASS | 404 |
| Same, with forged X-Forwarded-Host | PASS | 404 |
| Poll with binding cookie | PASS | 200 status pending |
| Session without sign-in | PASS | GET /bank/app/session 401 |
| Client IP derivation | PASS | log "[bank] web-login ip derivation": source cf, derivedIp = CF-Connecting-IP; X-Forwarded-For held only edge addresses, so the hop-count fallback would have been wrong |
| Bank job errors since deploy | PASS | none in api-ts logs |
| Real browser, 1440x900 and 390x844 | PASS | Telegram SDK object present with empty initData (the production condition); sign-in screen renders with an in-page "Sign in with Telegram" button; clicking it shows the code, QR, countdown and "Open Telegram"; requests: session 401, start 200, poll 200. Shots in neobank-web-prod-shots/ (before the code is shown) |

Not verified (needs a real Telegram account): typing the code in the Mini App and landing signed in; the bot delivering the approval prompt and the "a browser just signed in" message; an approved send executing; "Signed-in browsers" revoke.

Console: Content-Security-Policy violations for inline scripts and the Cloudflare beacon (pre-existing; analytics still blocked by the policy).
