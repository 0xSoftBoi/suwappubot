# Neobank redesign money fix status

| # | Finding | Fix | file | State |
|---|---|---|---|---|
| 1 | MoneyAction key from rows | required `intent` prop (no fallback); all callers pass explicit ids + base-unit fingerprints; Earn comment fixed | components/bank/MoneyAction.tsx; Credit, Earn, CreditExtra, StreamsPanel, EscrowDetail, BusinessExtra, Payroll, PayrollExtra, Send, Convert, PayInvoice, Payments | callers DONE, build not yet run |
| 2 | open-line 409 | `conflictIsDefinitive` prop on MoneyAction (409 CONFLICT = key used with different terms, nothing executed); used only by open-line. Hook's global convention (Send) keeps 409 non-definitive. Fingerprint now includes collateral amount, no live APY | MoneyAction.tsx, Credit.tsx | DONE |
| 3 | BackButton / dismissal while pending | pending | ui/Sheet.tsx, ui/telegram.ts | TODO |
| 4 | exact amounts on review | pending | ui/money.ts, AmountDisplay, format.ts | TODO |
| 5 | Credit "Room before that limit" | pending | routes/bank/Credit.tsx | TODO |
| 6 | claim token | ClaimGate copies token to memory, replaceState to /bank/claim, new `claim` route shows "Open your link again"; query key uses hash not token | routes/bank/index.tsx, Send.tsx, useBankDomains.ts | DONE (token WAS stripped at HEAD; reviewer wrong; reload previously redirected to /bank) |
| 7 | sweep | in progress | | |
