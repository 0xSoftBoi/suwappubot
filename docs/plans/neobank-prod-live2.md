# Neobank prod live verification 2 (2026-11-30, commit 0e70baa)

Evidence: /tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad/prod-live2/ (shots/, api/log.jsonl, s12.json, s4-*.json). 13 API requests used.

| Step | Evidence | Result |
|------|----------|--------|
| 1 signed-out /bank, /send, /more, /activity, /receive | shots/bank*.png: "Suwappu Bank lives in Telegram", orange Open in Telegram (t.me/suwappubot) + Back to Terminal; 0 /bank/app calls; main bundle index-Er3GWSYB.js (not BvcxMUtC) | PASS |
| 1 /bank/claim/abcdefghijklmnop1234 | link t.me/suwappubot?start=claim_abcdefghijklmnop1234; address bar -> /bank/claim | PASS |
| 2 PostHog | key phc_… is in bundle but 0 PostHog requests and window.posthog undefined: CSP blocks the inline snippet Nm() injects (script-src has no unsafe-inline/hash match). No events leave the browser | PASS (nothing leaks) / FINDING analytics dead in prod |
| 3 invoice | inv_611d0521619c4756970c6df73a68372c slug QE_FQynv2XDY0766; public API issuerName "Suwappu QA", issuerVerified false, amountDueMinor 12340000, paymentRequest present (payAmountMinor 12340319), no owner/account ids | PASS |
| 4 pay page 390/360 + missing | shots/open-*.png, missing-390-top.png; all numbers match (see final report) | PASS |
| 5 void | status void; page "Cancelled", struck $12.34, no QR/request/"Still due"; API paymentRequest null, walletCheckout unavailable, amountDueMinor "0" | PASS |
| 6 read endpoints | summary/inbox/feed/integrity/recipients 200; unknown handle 200 found:false; numeric id 400 VALIDATION; quote 200 gas.required true, sufficient null (estimate reverted: empty wallet), networkFeePaidFrom wallet_native_balance | PASS (note) |
| 7 signed-in screens | needs Telegram initData signed by prod bot | BLOCKED |
