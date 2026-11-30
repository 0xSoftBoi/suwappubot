# Fix B status (group B files)

Legend: done (code edited, not yet visually verified unless noted) / remaining / skipped(why).

| # | Item | State |
|---|------|-------|
| 2 (F1) | Earn deposit keypad clipped | done in code: `Keypad`/`AmountInput` got additive `compact` (48px keys); `AmountSheet` uses it and reserves space under the Telegram MainButton. Same spacer in StreamsPanel `InputSheet`; Advance sheet compact. Render check pending |
| 3 | Pay page issuer, memo as title | done: `issuerName` on `PublicInvoice` + `CreateInvoiceBody` (lib/bankApi.ts), "Request from X", memo title above hero, due/network meta line, create field remembered in localStorage, sent only when non-empty, added to intent fingerprint `fp` |
| 4 | Pay page hierarchy | done |
| 7 (F12) | Account pick | no code defect found: AccountSelect/AccountPickerSheet commit and close correctly; the harness `txt('Main')` matched the fake "[TG MainButton]" bar. Preselect (highest balance) added to Create invoice, Pay invoice, Create escrow. Hand-click verification pending |
| 10 (F3, F7) | Send hint vs review, one accent link | done: hint only shown when it is the sending account's network, or offers a tappable switch to an account on the cheaper network; "Change" and "Add a note" now ink-2 (Max is the only accent) |
| 11 (F4, F5) | Convert | done: Route row removed; TransferTracker (shared, additive) shows "Still checking..." instead of an error box when `bare` and no data. MoneyAction untouched |
| F6 | Send shell title | done ("Send" on all steps) |
| F8 | Review value format | done in Send/Earn/Convert/Pay invoice (`Main · USDC on Base`) |
| F9 | Pay page wallet amount | done (17px mono, tag highlighted, one-line explainer, "Pay $x" label) |
| F10 | "1 more item" | done |
| 5 | Add money heading per VA | in progress |
| 7 chip | Chip truncation | done for AmountInput chip and Receive chip (radius 12, label truncates) |
| 22 | Send landing | partial: "Between your accounts" row (links to Convert) |
| 23 | QR address wrap | done (even lines, shared Flow.tsx QRBlock, additive visual) |
| 24 | Cash out To chip above amount | skipped (would change Ramps layout; low reach) |
| 25 | Convert swap handle | done (moved to To-label row, 36px) |
| 26, 27 | Earn avatars, APY ink | done |
| 32 | Payments meta due-driven | already due-driven |
| 36 | Claim "Go to Bank" gutter | done |
| 38, 39 | Wallet-paused copy, Total row | done |
| 40 | Disabled reason | Convert only ("Enter an amount to review."); Send skipped (Max shown) |
