# Neobank final UI fixes - status

| # | Finding | Fix | Where | Verified |
|---|---------|-----|-------|----------|
| 1 | PostHog implicit capture leak | DONE. Autocapture/pageleave/replay/heatmaps/dead clicks/exceptions/flags off globally; central URL sanitiser in before_send; manual sanitised pageview | terminal/src/lib/posthog.ts | Playwright against built app (dummy key, requests recorded and aborted): 11 requests, 45 events, 0 hits for slug/token/tgWebApp/handles/names/amounts/$el_text/query/hash. Script+summary: scratchpad/design/analytics/{run.cjs,summary.json} |
| 2 | Send gas gate (MONEY-PATH) | DONE. quoteKey = (kind, recipient, claim binding, from, base-unit amount); quote is current only when quote.variables === quoteKey; effect discards and re-requests on change; blocked = current quote gas blocked (no amount compare); loading sheet while no current quote; quote error allows with fee-check note. intent untouched | terminal/src/routes/bank/Send.tsx L181-205, L350-360 | build + tsc filter clean; no browser run |
| 3 | Escrow manual vs picked seller (MONEY-PATH) | DONE. Advanced edit clears seller+payeeRef (+ the other picked id/account); pick overwrites manual fields; review shows manual ids labelled 'entered manually'; intent already has payeeId/payeeAcct | terminal/src/routes/bank/Payments.tsx ~L509, L527, L540 | build + tsc clean; no browser run |
| 4 | Deposit auto-sync | DONE. inflight ref guard, setTimeout chain, backoff x2 cap 5min on any error/429, reset on success, stops on unmount/hidden, invalidates account/summary/feed only when creditedMinor > 0 | terminal/src/routes/bank/AccountDetail.tsx ~L58 | build + tsc clean |
| 5 | Stale comment | DONE | terminal/src/components/bank/BankShell.tsx:12 | build |

## PostHog
SDK: CDN snippet (array.js, lib 1.456.2); posthog-js is NOT an npm dependency. Option names checked by grepping that build.
Options: autocapture:false, capture_pageview:false, capture_pageleave:false, capture_heatmaps:false, capture_dead_clicks:false, capture_exceptions:false, rageclick:false, disable_session_recording:true, session_recording:{maskAllInputs:true,maskTextSelector:'*'}, mask_all_text:true, mask_all_element_attributes:true, advanced_disable_flags:true, advanced_disable_feature_flags:true (the /flags request carried unsanitised $initial_current_url and bypasses before_send), disable_surveys, disable_web_experiments, disable_capture_url_hashes:true, before_send:sanitizeEvent.
Autocapture is off GLOBALLY (nothing else used it: only captureTerminalEvent callers exist). identify(): none in terminal/src.
