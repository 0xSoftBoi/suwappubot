# Neobank prod live verification (2026-11-28)

Evidence dir: /tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad/prod-live/ (shots/, log.jsonl)

| Step | Evidence | Result |
|------|----------|--------|
| 1 /bank, /bank/send, /bank/cards signed-out | shots/bank.png, bank-send.png, bank-cards.png: "Open Suwappu Bank from Telegram" + orange "Open in Telegram" button -> https://t.me/suwappubot; 0 /bank/app/* or /public/bank calls | PASS |
| 1 /bank/claim/<token> | shots/bank-claim.png: same screen titled "Claim money"; link https://t.me/suwappubot?start=claim_abcdefghijklmnop1234; address bar stripped to /bank/claim (token removed) | PASS |
| 2 Bank link on / | Hamburger menu (shots/home-menu.png) has full-width "Bank" button, href /bank; click navigates to /bank. Not visible without opening the menu (not in bottom nav / More) | PASS |
| 3 Create+publish invoice | POST /v1/agent/bank/payments/invoices 12340000 USDC base -> inv_f627d998eb04415eb455c2f0bdd01967, slug vFl1n5j_zRo5lThu, tagMinor 369, already status open on create; publish returned 200 (idempotent). Public GET: symbol USDC, decimals 6, chainName Base, acceptance, walletCheckout "available", paymentRequest.uri present; no account/owner ids (payTo address only) | PASS |
| 4 /pay/<slug> open | shots/pay.png, pay-bottom.png (390x844), pay-360.png, pay-360-bottom.png: 12.34 USDC, Base, memo, line item, QR, "Send exactly 12.340369 USDC", payTo, URI, Copy payment link / Copy address. Scrolls inside a 100dvh div (window scroll does nothing); last button reachable with wheel scroll at both sizes. All numbers match API (12340369 minor = 12.340369) | PASS |
| 4 /pay/does-not-exist-123 | shots/pay-missing.png: "Invoice not found" red card with "Try again" link; two 404s (query retries once) | PASS (nit) |
| 5 Void | POST void 200 status void. API still returns paymentRequest + walletCheckout "available" for void invoice. UI (shots/pay-void.png): void badge, "This invoice is void and cannot be paid.", no QR/URI; still shows "Still due 12.34 USDC" | PASS UI / FAIL API hygiene |
| 6 Contract | accounts 200 (decimals 6); ops/alerts 200 []; earn/vaults base USDC 200 live vaults (Gauntlet 4.28%, Steakhouse 3.20%); ramps/quote 503 PROVIDER_NOT_CONFIGURED (BRIDGE_API_KEY); cards/reveal-config 503 PROVIDER_NOT_CONFIGURED (STRIPE_PUBLISHABLE_KEY) | PASS |
| 7 Authenticated Mini App screens | needs Telegram initData signed by prod bot token | BLOCKED |

API requests used this task: 10 (log.jsonl in evidence dir).
