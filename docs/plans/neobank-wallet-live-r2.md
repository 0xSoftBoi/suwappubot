# Neobank wallet live verification r2

Harness: Playwright via https://terminal.suwappu.bot -> Vite dev server (live source, port 443; proxies /bank/app + /public to api-ts :8123 only). Script: scratchpad/design/wallet-ui/r2/r2.mjs. Screens: .../wallet-ui/r2/.

| Item | Result | Evidence |
|---|---|---|
| 1 5xx during sign-in/home | PASS (all local artefacts) | 13 x 5xx, all GET /auth/me and one POST /auth/turnkey/challenge. Not /bank/app. Vite log: "http proxy error: /auth/me" (base vite config proxies /auth to a dev API that is not running; harness proxy only covers /bank/app). No api-ts 5xx in the window. |
| 2 sign-in visibility | PASS after fix | Defect fixed: server stores reduced label ("Safari on macOS"); client browserLabel re-parsed it into "Unknown browser"/"Browser on Linux". W2 revoke -> W2 401 + signed-out screen; revoke-others -> W3 401, W1 200. Also: notice mb-3, mobile sheet footer full width. |
| 3 deposit credit | NOT RUN yet | |
| 4 picker-390 | PASS | Sheet reads well; footer text clipped only by scroll. |
