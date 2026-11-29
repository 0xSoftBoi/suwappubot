# Neobank redesign: integration pass status

## 1 Requests: DONE
- a Receive imported directly; ReceivePlaceholder.tsx deleted.
- b PublicInvoice widened in lib/bankApi.ts (matches api-ts PublicInvoiceView); local type removed from PayInvoice.tsx.
- c More links Payments as three entries (?tab=invoices|escrow|streams).
- d Native selects replaced by `ChoiceSelect` (components/bank/AccountSelect.tsx) in BusinessExtra and PayrollExtra; BankUI `Select` removed; Ramps local picker replaced by AccountSelect.

## 2 Duplication: DONE
One implementation each: `components/bank/format.ts` (moneyText, dates, accountName, networkLine), `share.ts` (copyText, shareLink, shareToTelegram), `components/bank/ui/Rows.tsx` (Switch, ToggleRow, CheckRow, CopyRow, SecretRow, Details, Line, Band, Meter, Timeline, usePrimary, PagePrimary), `ui/Flow.tsx` QRTile (QRBlock and LinkQR), `AccountSelect.tsx` (replaces AccountField and both AccountPicker variants). `wp6Shared.tsx` and `moneyText.ts` deleted. Not merged: FlowScreen footer vs usePrimary (different layout).
Type check (bunx tsc, bank files): clean. Build: green.

## 3 Home "Needs you": DONE
Now shows pending approvals (business orgs), overdue or open invoices to pay, loans with warn or critical health, unclaimed sent transfers, plus ops alerts. Skipped: unclaimed received money (claims are token links, no list endpoint), invoices owed to the user (not an action for them).
## 4 Escrow payee fields: DONE
No handle-to-user lookup exists in bankApi (Send passes the handle straight to remit), so RecipientPicker cannot supply the payee user ID or account ID. Fields kept under an "Advanced: seller details" disclosure (open by default, since required) with plain labels and an explanation. Follow-up: an api-ts lookup endpoint would let Escrow reuse RecipientPicker.
## 5 Consistency sweep: TODO
## 6 Build, type check, renders and sheets: build green so far; renders TODO
