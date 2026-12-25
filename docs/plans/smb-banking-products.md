# Products for "things my business bank still can't do"

Status: ideation, 2026-12-02. Inputs:
- the user's 3 screenshots (24 Reddit quotes, Dec 2025–Nov 2026)
- `docs/research/smb-banking-landscape-2026.md`
- `docs/research/smb-pain-points-2026.md`
- a repo inventory (§3)

**One-line thesis:** a small business's money problems are mostly *rail* problems: wires, SWIFT, 2-day batch transfers and correspondent FX. We already run a 24/7 dollar rail (stablecoins on 7+ chains) and have about 70% of a business-bank layer built in `api-ts/src/services/bank/`. The products below **sell dollars, not crypto**: stablecoins underneath, fiat at the edges, and the word "crypto" nowhere in the UI.

---

## 1. Pain map (from the screenshots)

| # | Pain (verbatim source) | Root cause | Fixed by |
|---|---|---|---|
| A | "sending money between my own business accounts … takes two business days" | ACH batch windows | P1 (instant internal transfers, 24/7) |
| B | "USD, GBP, and EUR … you end up with three different bank accounts" | Per-currency correspondent accounts | P1 (USDC + EURC + local wallets in one account) |
| C | "no way to give her her own login with limits" | Legacy single-login portals | P1 + P5 (roles, limits, approvals) |
| D | "sending wires one by one … 400+ contractors" | No bulk API | **P3 Bulk Payouts** |
| E | "double-checking SWIFT codes" | Payer has to key in the payee's bank details | P3/P4 (payee self-onboards their own details) |
| F | "errors when converting USD to LKR" | Fragile FX portals | P2 (quote locked before send) |
| G | "go in person to open a business checking account" | Branch KYC | P1 (online KYB in 10 minutes) |
| H | "visit your nearest branch" | Branch-only support | P5 (support in Telegram/WhatsApp chat) |
| I | "no mobile app, no biometric login" | Legacy tech | P1 (mobile app with passkeys) |
| J | $35/wire + 2% FX; $500 → ~$400 (Ghana, ~20%); CA$90 per SWIFT (Nepal) | Correspondent fees + FX spread | **P2 Get Paid Link**, P3 |
| K | $15–$90/month fees, $2k–$5k minimums, "$90/month, no waiver" | Bank revenue model | P1 (free tier, no minimums) |
| L | "$400/month" fees paying 12 contractors in 5 countries | Cross-border fees | P3 |
| M | "amount in the last column and date in the middle" | Bad UX | Design principle: amount first, everywhere |

Adjacent pains from research: Payoneer/Wise freezes, Mercury closing non-resident LLCs, Stripe unavailable in Africa, Upwork's $50 wire, 59% of businesses with invoices 30+ days overdue, and accountants who can't book stablecoins.

---

## 2. The products

### P1 — Suwappu Business: the dollar account that works like Venmo
*"Why can I use Apple Pay and Venmo … but my business bank still requires me to log into a website?"*
- One account holding **USD (USDC), EUR (EURC), BRL and others**. Instant moves between sub-accounts ("pots"), 24/7, free.
- **Team seats** for staff and bookkeepers: per-person send limits, allowed payees, and approval chains.
- **Opens online**: KYB in under 10 minutes, no branch visit.
- **Mobile app with passkeys and biometrics**; the Expo app already exists.
- **Receiving details**: US ACH/wire details plus a EUR IBAN through a ramp partner, so customers can pay it like a normal bank account.
- **Pricing**: free tier with no minimum. Pro is $19/month for unlimited seats and bulk payouts. Cheaper than the $90/month fee in the screenshots, and no minimum balance.
- **Already built**: `BankOrgService` (orgs, roles), `BankApprovalService`, `BankTransferService`, `BankTreasuryService`, `assets.ts` (USDC/USDT/EURC/BRL), `PolicyService`/`spending_limits.py`, KMS wallets, cards (`BankCardService`, Rain, Stripe Issuing).
- **Gaps**: fiat virtual accounts (finish `BridgeProvider`); KYB flow; licensed partner. Holding customer dollars likely makes us a money transmitter, so partner first.

### P2 — Get Paid Link: invoice in USD, receive it in full, cash out locally
*"$500 sent, about $400 received." Freelancer in Ghana, CA$90 per SWIFT in Nepal, $50 Upwork wire.*
- The freelancer sends a link or invoice. The client pays the way they already do: **ACH, card or wire to a US account**, or USDC.
- The freelancer receives **dollars instantly, minus about 1%**, not 5–20%. They can hold USD as protection against inflation, or cash out to **GCash/Maya, Pix, SPEI, Nigerian bank, M-Pesa/MoMo**, with the FX quote locked before they confirm (fixes pain F).
- Built-in **reminders and late-fee nudges** for the 59% of businesses with invoices 30+ days overdue.
- **Viral loop**: every invoice teaches a client (a US business) about the product, and those clients are P3's buyers.
- **Already built**: invoices with a public payment page (`routes/bank/payments.ts:84-121`, `:219`), `paymentRequest.ts`, remittance quote/send/claim links (`BankRemittanceService`), FX (`BankFxService`).
- **Gaps**: off-ramp partners per corridor (Bitso for Pix/SPEI, EBANX for PH, Nigeria/Ghana/Kenya to be decided); card acceptance. **Nepal: crypto is banned. Sri Lanka: gray zone.** In those countries offer hold-in-USD plus payout to a licensed partner only, never a direct crypto off-ramp.

### P3 — Bulk Payouts: pay 400 contractors in one click
*"we've paid them by sending wires one by one … very very very time consuming"; "$400/month" for 12 contractors in 5 countries.*
- Upload a **CSV** or sync from Deel/Gusto/QuickBooks, review, **approve once**, and everyone is paid in minutes. Each payee gets their money in the currency they choose: USD wallet, local bank or mobile money.
- **Payees onboard themselves**: each contractor gets an invite link and enters and verifies their own payout details. The payer never types a SWIFT code (fixes pain E). Tax forms (W-8BEN/W-9) are collected at onboarding.
- Scheduled and recurring runs, retry on failure, a status page per payee, and receipts.
- **Pricing**: flat **$1–2 per payout** or $5/payee/month. That undercuts Rise (~$49/contractor/month) and the $35 wire.
- **Already built**: `BankPayrollService` (payees, runs, approve/execute/retry, schedules, earned-wage advances), `BankPayoutPoolService`, `bot/handlers/bulk_pay.py` (Telegram), cross-chain routing so the payer funds on one chain and payees receive on another.
- **Gaps**: CSV importer UI; payee onboarding portal; off-ramps (same as P2).
- **This is the strongest wedge**: one buyer brings 10–400 payees, and each payee is a lead for P2.

### P4 — Bill Pay Autopilot: AI accounts payable
*"every time a bill comes due, I'm manually logging into my online banking portal, double-checking SWIFT codes."*
- Forward invoices to `bills@yourco.suwappu.bot` or a Telegram chat. AI pulls out payee, amount, due date and bank details, matches them against **known, verified payees**, and flags any change in bank details (the classic invoice-fraud attack).
- Pays on the due date after approval; supplier details are verified once and reused.
- An agent API exposes the same flow, so a company's own AI agents can pay bills within policy limits.
- **Already built**: agent API (`routes/agent.ts`, `BankAgentPayService`), x402, approvals, `OrderService` for scheduling.
- **Gaps**: invoice parsing (Claude API), email ingestion, supplier directory.

### P5 — CFO in Chat: business banking inside Telegram and WhatsApp
*"I have had enough of 'visit your nearest branch' for the slightest inconveniences that could be sorted on a call."*
- Approve payouts with a button in Telegram ("Maria wants to send $1,200 to Acme. Approve / Reject").
- Check balances, send money, request money and get alerts by chat. Support happens in the same chat (a human or a Claude agent).
- In Nigeria, Philippines, LATAM and SEA, small businesses already run on WhatsApp and Telegram; it's a better front door than a website.
- **Already built**: the Telegram bot and WhatsApp webhook, `alerts.py`, `tx_poller.py`, `bulk_pay.py`.
- **Gaps**: approval-request messages wired to `BankApprovalService`; deciding which org-role a chat user maps to.

### P6 — Accountant-Ready Ledger (a feature to bundle, not a standalone product)
The biggest objection to adoption is that accountants can't book stablecoins.
- Every transaction is stored with its **USD value at the time**, a counterparty, a category and an attached receipt.
- **QuickBooks/Xero sync**, CSV statements with the **amount column first** (pain M), and 1099-NEC/W-8BEN reports.
- Treat USDC as cash-equivalent in the UI, and show any depeg gain or loss explicitly.
- Turns "my accountant won't touch crypto" into "this exports cleaner than my bank."

### P7 — Backup Account: insurance against frozen accounts
For people frozen by Payoneer or Wise, and non-US LLC owners whose Mercury accounts were closed in 2026.
- A second USD receiving account you can open in minutes, with funds held in your own wallet.
- **Self-custody option**: you hold the keys, so the platform can't freeze your balance (it can only refuse to off-ramp). Today's custody is KMS-managed; a Turnkey client exists for this.
- Marketed in non-resident-LLC communities and to freelancers.
- **Caveat**: this group is also high-risk for fraud. KYB, sanctions screening and transaction monitoring have to be strong, and today's compliance module only checks the OFAC list.

### P8 — Spend cards with limits per employee (P1 add-on)
Virtual and physical cards drawing on the stablecoin balance, with merchant and amount limits per employee. Built: `BankCardService`, `RainProvider` (its webhook currently returns 501), `StripeIssuingProvider`. Finish the Rain webhook.

---

## 3. What we already have (repo inventory, unverified live)
| Capability | Where | Maturity |
|---|---|---|
| Orgs, roles, approvals | `api-ts/src/services/bank/BankOrgService.ts`, `BankApprovalService.ts` | Working |
| Payroll + bulk payouts | `BankPayrollService.ts`, `BankPayoutPoolService.ts`, `bot/handlers/bulk_pay.py` | Working |
| Invoices + public payment page | `routes/bank/payments.ts` | Working |
| Remittance + claim links | `BankRemittanceService.ts` | Working |
| Escrow, streams | `BankEscrowService.ts`, `BankStreamService.ts` | Working |
| FX | `BankFxService.ts` | Partial |
| Fiat ramps | `services/bank/ramps/` (Bridge partial, Due quote-only) | **Main gap** |
| Cards | `BankCardService.ts` (Rain partial, Stripe Issuing) | Partial |
| KYC/AML | `bot/services/compliance/` (OFAC list), ramp-provider KYC | **Gap** |
| Webapp pages | `webapp/src/pages/bank/*` | Exist, unverified |
| Roadmap docs | `docs/NEOBANK_ROADMAP.md`, `docs/plans/neobank-*.md` | — |

So the work is **packaging and finishing the edges**, not building from scratch.

---

## 4. Recommendation

**Lead with P3 Bulk Payouts and P2 Get Paid Link as one two-sided product.** Package P1 around it once fiat receiving works.

Why:
1. The pain is most intense and easiest to price: "400 wires one by one" and "$400/month" are numbers a buyer can compare.
2. It has the most code already built (payroll, bulk_pay, remittance, invoices).
3. It brings its own network: each payer brings 10–400 payees, and payees invoice new clients.
4. It avoids the hardest licensing (holding deposits) at first, because payouts settle through partners.

**Positioning**: "Pay anyone, anywhere, in minutes, for $1." Don't say stablecoin on the landing page; mention it in the FAQ and trust page.

**Sequencing**:
| Phase | Ship | Unblocks |
|---|---|---|
| 0 (2 wks) | Counsel memo: money transmitter license vs partnering with a licensed provider; pick ramp partners (Bridge US, Bitso MX/BR, EBANX PH, one for Nigeria) | Everything |
| 1 (4–6 wks) | P3 MVP: CSV import, self-onboarding payee links, one approval, USDC + Pix/SPEI/GCash payout; P6 CSV/QuickBooks export | First paying customers |
| 2 | P2 Get Paid Link with US ACH receiving (Bridge virtual accounts); P5 Telegram approvals | Growth loop |
| 3 | P1 full account: seats, passkey mobile, EUR, cards (P8) | Higher revenue per customer |
| 4 | P4 AI bill pay, P7 backup account | Expansion |

## 5. Risks and open questions
- **Licensing (decision needed)**: the GENIUS Act takes effect 2027-01-18 and the FinCEN rule isn't final. Whether a payout app needs a money transmitter license is unverified, so get counsel.
- **Corridor legality**: Nepal is banned and Sri Lanka is a gray zone (the screenshots mention both). Don't market direct off-ramps there.
- **Compliance depth**: OFAC-list-only screening isn't enough for P3/P7. Needs sanctions screening by a provider, KYB and transaction monitoring.
- **Off-ramp concentration**: one partner per corridor is a single point of failure. Ramp router (`ramps/router.ts`) should support 2+.
- **Trust**: research suggests SMB owners distrust crypto. Mitigate with dollar-first UX, fiat-settled edges and named regulated partners.
- **Evidence gap**: the research tool couldn't reach Reddit. Validate P3 pricing with 10 interviews before building the UI.

All of the above is product thinking, not a commitment to build. Any build touching transfers or payouts is MONEY-PATH and goes through `money-path-reviewer`.
