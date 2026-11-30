# Neobank final UI fixes - status

| # | Finding | Fix | Where | Verified |
|---|---------|-----|-------|----------|
| 1 | PostHog implicit capture leak | DONE. Autocapture/pageleave/replay/heatmaps/dead clicks/exceptions/flags off globally; central URL sanitiser in before_send; manual sanitised pageview | terminal/src/lib/posthog.ts | Playwright against built app (dummy key, requests recorded and aborted): 11 requests, 45 events, 0 hits for slug/token/tgWebApp/handles/names/amounts/$el_text/query/hash. Script+summary: scratchpad/design/analytics/{run.cjs,summary.json} |
| 2 | Send gas gate | NOT STARTED | terminal/src/routes/bank/Send.tsx ~L336 | - |
| 3 | Escrow manual vs picked seller | NOT STARTED | terminal/src/routes/bank/Payments.tsx ~L509 | - |
| 4 | Deposit auto-sync | NOT STARTED | terminal/src/routes/bank/AccountDetail.tsx ~L58 | - |
| 5 | Stale comment | NOT STARTED | terminal/src/routes/bank/BankShell.tsx:12 (file is components/bank?) | - |

## PostHog
SDK: CDN snippet (array.js, lib 1.456.2); posthog-js is NOT an npm dependency. Option names checked by grepping that build.
Options: autocapture:false, capture_pageview:false, capture_pageleave:false, capture_heatmaps:false, capture_dead_clicks:false, capture_exceptions:false, rageclick:false, disable_session_recording:true, session_recording:{maskAllInputs:true,maskTextSelector:'*'}, mask_all_text:true, mask_all_element_attributes:true, advanced_disable_flags:true, advanced_disable_feature_flags:true (the /flags request carried unsanitised $initial_current_url and bypasses before_send), disable_surveys, disable_web_experiments, disable_capture_url_hashes:true, before_send:sanitizeEvent.
Autocapture is off GLOBALLY (nothing else used it: only captureTerminalEvent callers exist). identify(): none in terminal/src.
