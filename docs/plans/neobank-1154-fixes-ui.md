# PR #1154 UI/doc findings: verify-then-fix log

State as of this update: P1 edits were applied and `bun run build` + tsc filter were clean after them. A concurrent git stash/pop happened afterwards, so each edit is being re-confirmed by grep (column "state"). All edits re-confirmed present by grep; build green; tsc filter empty. Playwright (fixture harness, script `scratchpad/design/harness/fix1154.cjs`): claim A->B PASS (preview requested A then B); legacy sheet typing PASS (full string typed, focus kept; no negative control run); IssueCard account picker PASS (dialog topmost at point test); tracker error state NOT driven (no reachable pending-transfer path in harness) - code-verified only.

| id | verdict | class | fix | file:line | state / verified how |
|----|---------|-------|-----|-----------|----------------------|
| C03 | CONFIRMED | MONEY | Server replay (`BankRemittanceService.ts:202`) returns `{remittance}` only; token is hashed and shown once. Added `ClaimLinkMissing`: truthful "link created, can't show it again, cancel to get money back" using existing `bank.cancelRemit(id)` (`POST /remittance/:id/cancel`, refunds escrow). Success text no longer says "link is ready". | terminal/src/routes/bank/Send.tsx:~91,392 | applied; re-grep pending; read of API code |
| C32 | CONFIRMED | SECURITY | `token = urlToken ?? heldClaimToken.value` (no latch), `<Claim key={token}>`; address-bar strip and memory-only hold unchanged | terminal/src/routes/bank/index.tsx:34 | applied; Playwright pending |
| C14 | CONFIRMED | CORRECTNESS | Stale-data refetch error banner with retry; poll continues on error with backoff (to 20s) | components/bank/TransferTracker.tsx, hooks/bank/useTransferPoll.ts | applied; Playwright pending |
| C05 | CONFIRMED (root cause in ui/Sheet.tsx, alias in BankUI.tsx is fine) | CORRECTNESS | onClose/dismissible held in refs; focus effect deps `[]` so focus/restore run on open/close only | components/bank/ui/Sheet.tsx | applied; Playwright pending |
| C01 | CONFIRMED (sheet z-60 under flow z-65) | CORRECTNESS | All sheets z-68 (above FlowScreen/MoneyAction z-65, below toast z-70); fixes every flow generally | components/bank/ui/Sheet.tsx | applied; Playwright pending |
| C51 | CONFIRMED | CORRECTNESS | Module-level open-sheet stack; only topmost handles Escape | components/bank/ui/Sheet.tsx | applied |
| C15 | CONFIRMED | MONEY | Unrated fallback shows exact native `balance` + asset (single holding) else "Rate unavailable"; no Number(); expanded rows carry asset label | terminal/src/routes/bank/Business.tsx:101 | applied; Number() grep: remaining uses are non-money (pct, gas estimate in Convert.tsx:14 approximate by design, APY weight Earn.tsx:163) |
| D-Send127 | CONFIRMED | MONEY | Claim payout from escrow to another wallet is an on-chain move from the sender's wallet (`BankTransferService` sameWallet check), so "claim link needs no network fee" was false. Removed the claim-link fallback from GasBlockSheet and the low-gas claim hint | terminal/src/routes/bank/Send.tsx:~124,334 | applied; read of API code |
| C02 | CONFIRMED | CORRECTNESS | API returns `{bound:false,basis:'username_only'}`; warning now keys on basis only | Send.tsx:76 | applied; read API |
| C31 | CONFIRMED | MINOR | `hidden={hidden}` on picker AmountDisplay | BankSettings.tsx:87 | applied |
| C33 | CONFIRMED | CORRECTNESS | Receive list excludes escrow/credit/pool/claim_link and non-active accounts | Receive.tsx:20 | applied (kind names from API `escrow` kind; others defensive) |
| C12 | CONFIRMED | SECURITY (doc) | Wording now distinguishes verified Telegram binding vs username-only | neobank-design-direction.md:150 | applied |
| C50 | CONFIRMED | doc | now says MONEY-PATH tagged, needs reviewer approval | neobank-data-round3-status.md:7 | applied |
| C52 | CONFIRMED | doc | removed `Select` import | neobank-redesign-wp1-status.md:26 | applied |
| C58 | CONFIRMED | doc | states paths were rewritten, not exercised | neobank-redesign-wp5-status.md:11 | applied |
| C46 | CONFIRMED | doc | invoice_paid items appear in feed | neobank-data-feed-status.md:193 | applied |
| C16,C21,C22,C23,C24,C25,C26,C27,C28,C29,C36,C40,C41,C42,C43,C54,C57,C59,C60,C51(done above) | NOT TRIAGED (C51 fixed) | | | | out of budget; need verification |
| C18,C19,C20,C45,C47,C48,C49,C53,C55,C56 | NOT TRIAGED | doc | | | out of budget |

## P2 pass

| id | verdict | severity | fix | file:line |
|----|---------|----------|-----|-----------|
| C16 | CONFIRMED | MONEY | FIXED: Business.tsx took reporting currency/decimals only from treasury, defaulting to USD and 6 decimals when treasury failed (amounts off by 10^4). Now currency comes from whichever of treasury/runway/fx carries it, decimals mirror api-ts currencyDecimals; runway/mix suppressed when currency unknown | terminal/src/routes/bank/Business.tsx:23,78-82 |
| C21 | CONFIRMED | MINOR | FIXED (callsites): masked monetary meta on home hero (yield accrued) and account-detail hero (on hold / balance); Gallery fixture left | BankHome.tsx:~120, AccountDetail.tsx:~102 |
| C22 | CONFIRMED | CORRECTNESS | FIXED: missing health shows "Can't check right now", Borrow more/Collateral disabled (Repay stays) | Credit.tsx:~46,72,88 |
| C23 | CONFIRMED | MONEY | FIXED: price shown with `full` precision (sub-cent no longer $0) | Agents.tsx:~19-20 |
| C24 | CONFIRMED | CORRECTNESS | FIXED: scopeWord shows recipient restriction in row, detail, revoke confirm | Agents.tsx:~15,45,70,79 |
| C25 | CONFIRMED (partial) | CORRECTNESS | PARTIAL: no owner-scoped GET exists in api-ts (only by-handle); published address persisted in localStorage. NEEDS-FOLLOW-UP: API owner endpoint | Developers.tsx:~17,21 |
| C26 | CONFIRMED | CORRECTNESS | FIXED: uses document.institution.domain from publish response, shows/copies handle@domain (server ignores the typed domain field, uses BANK_PAY_DOMAIN) | Developers.tsx:~27 |
| C27 | CONFIRMED | CORRECTNESS | FIXED: Create bank details disabled until KYC done (server needs approved, ramps service:316) | Ramps.tsx:~244 |
| C28 | CONFIRMED | CORRECTNESS | FIXED: API enum BankAccountKind = checking/savings/credit/escrow/pool/treasury; BankEarnService:226 rejects savings/pool/escrow/credit, so only checking/treasury are valid. Preselect and picker now filtered; unset if none | Earn.tsx (isEarnSource, earnable) |
| C29 | CONFIRMED | MONEY | FIXED: server yieldMinor = value - principal (can be negative); totals regex accepted only unsigned so loss positions vanished. Now signed parse + signedMoney display | Earn.tsx (totals, signedMoney, VaultSheet, positions list) |
| C36 | CONFIRMED | MONEY | FIXED: switch candidate must be checking/treasury and balance >= typed amount (no availableMinor on account type) | components/bank/CheapestChainHint.tsx:~29 |
| C40 | CONFIRMED | CORRECTNESS | NEEDS-FOLLOW-UP: no start_param handling exists in terminal and bot deep-link config is outside terminal/ | PayInvoice.tsx:324 |
| C41 | CONFIRMED | MINOR | FIXED: hold-detail line masked when hidden | BankHome.tsx:~80 |
| C42 | CONFIRMED | MONEY | FIXED (MONEY-PATH): create-run now sends one Idempotency-Key per intent via useIdempotencyKey (server supports it, payroll.ts:86); reset on success, settle on definitive error; createRun takes optional key | Payroll.tsx:~190, lib/bankApi.ts:772 |
| C43 | CONFIRMED | MONEY (source account of a send; MONEY-PATH-adjacent, no submit/idempotency code touched) | FIXED: Account detail passes ?from=id; Send honours it only if it is one of the user's accounts | AccountDetail.tsx:~114, Send.tsx:~145,165 |
| C54 | CONFIRMED | CORRECTNESS | FIXED: reads s.approved and s.reason (API BankCardService:880-890) | Cards.tsx:~300 |
| C57 | CONFIRMED | MINOR | FIXED: dev Gallery specimen no longer offers a Bank transfer tab it cannot render | ui/Gallery.tsx:84 |
| C59 | CONFIRMED | CORRECTNESS | FIXED: BRZ/XSGD/MXNB/JPYC pegs to BRL/SGD/MXN/JPY (same mapping as api-ts assets.ts); added R$ and MX$ symbols, no bare $ for non-USD | ui/money.ts:37-38 |
| C60 | CONFIRMED | MINOR | FIXED: HeldRow takes hidden, HeldSection passes it | components/bank/overview.tsx:198-221 |
| C18 | FALSE-POSITIVE | - | api-ts drizzle 0000 creates `users`; clean migrate does include it | - |
| C19 | CONFIRMED | doc | FIXED: flag enabled after Task 3a | neobank-usability-test-script.md:30 |
| C20 | FALSE-POSITIVE | - | Send.tsx:294 presents a Who-can-claim chooser; ETA/forwarding watch items match the flow | - |
| C45 | NEEDS-FOLLOW-UP | - | resolveRecipient in BankFeedService emits userId at :687 area; needs read of the resolver branch | neobank-data-feed-status.md:160 |
| C47 | NEEDS-FOLLOW-UP | - | BankError path returns success:false (payments.ts:225); other errors use mapErrorToResponse; not traced | neobank-module-contract.md:70 |
| C48 | CONFIRMED | doc | MITIGATED: as-of snapshot banner (full regeneration not done) | neobank-redesign-art-review.md:1 |
| C49 | CONFIRMED | doc | FIXED: vite.config.ts has no /bank/app proxy and hard-codes VITE_API_URL=''; doc says use temporary wrapper | neobank-core-flows-builder-brief.md:41 |
| C53 | CONFIRMED | doc | MITIGATED: as-of snapshot banner | neobank-core-flows-teardown.md:1 |
| C55 | CONFIRMED | doc | FIXED: superseded note, use recipientRef as payeeRef | neobank-data-wiring-status.md:1 |
| C56 | CONFIRMED | doc | FIXED: core.ts:30 returns unwrapped {assets}; doc lists it as an exception. SDK BankEnvelope type for /assets (packages/sdk) NEEDS-FOLLOW-UP, not mine | neobank-webapp-contract.md:~120 |

## Requests (for the API owner)
- Optional: a sender-only way to re-obtain a claim link (store an encrypted token, or let the sender rotate the token on an `awaiting_claim` remittance) so a replayed send can show the link instead of only offering cancel.
- Claim-link quote (`recipientKind: 'claim'`) should report the claim-time network fee honestly: claiming pays on-chain gas from the sender's wallet when the claimer's wallet differs.
