> As-of snapshot: several work items below have shipped since. Re-verify each against HEAD before implementing.

# Suwappu Bank core flows teardown: see, send, get paid

Date: 2026-11-30. Author: art-director pass (read-only on code).
Scope: three jobs only. (1) See what I have, (2) Send money, (3) Get paid. Everything else in the product is out of scope.

## 0. Method and honesty notes

**Ours (observed).** Terminal dev server on `127.0.0.1:5207`, the realistic fixture layer `real.cjs`, Playwright at 390x844 (DPR 2) with the Telegram WebApp shim (MainButton drawn as the orange bar labelled `[TG MainButton]`). Capture script: `scratchpad/design/harness/teardown.cjs`. Every shot is in
`/tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad/design/teardown/ours/`, and the per-step counts are in `stats.json` in that folder. Contact sheets are `teardown/s1.png`, `s2a-d.png` and `s3a-c.png`.
- Taps are counted by hand from the flow. Words, numbers and tap targets come from the DOM via `stats.json`. Number counts on keypad screens include the 10 keypad digits; subtract 10 to get the real figure.
- I added two route overrides on top of the fixtures: a pending on-chain send that is polled through `/transfers/:id`, and a claim-link send that returns `claimLink`. **Fixture artefacts are labelled as such.** Where a defect could come from the fixture, I say so and describe the guard the product lacks.

**References (not observed).** I could not install or use Wise, Revolut, Cash App or Telegram Wallet here. Every reference claim carries one of these tags:
- **SEEN**: I fetched and read the company's own page (URL given).
- **SNIPPET**: the company's own page came back as a search result, but the page itself was not opened (Revolut help returned 403 and the Cash App help page returned empty). These quotes are as reported by the search tool. Weaker than SEEN.
- **RECALLED**: from memory, unverified. Treat as a hypothesis.
- **not verified**: no source.

Sources (all company-owned):
- [W1] https://wise.com/help/articles/2977959/how-do-i-send-money (SEEN)
- [W2] https://wise.com/help/articles/2977947/how-do-i-track-my-transfer (SNIPPET)
- [W3] https://wise.com/help/articles/2WvlZST6DiDMUBhyl1N4zM/how-to-request-money (SNIPPET)
- [W4] https://wise.com/help/articles/2935784/my-wise-card-transaction-is-still-pending (SNIPPET)
- [W5] https://docs.wise.com/guides/product/send-money/tracking/transfer-statuses (SNIPPET)
- [R1] https://help.revolut.com/help/adding-money/with-money-from-friends-or-relatives/requesting-money/ (SNIPPET, fetch 403)
- [R2] https://help.revolut.com/help/transfers/internal-transfers/send-or-request-money-from-other-revolut-customers/ (SNIPPET)
- [R3] https://help.revolut.com/en-AZ/help/sending-money-to-a-bank-account-or-card/revtag-payments/sending-money-to-revolut-users-not-in-my-contact-list/ (SNIPPET)
- [C1] https://cash.app/learn/getting-started/how-to-send-and-receive-money (SEEN)
- [C2] https://cash.app/help/us/3042 (SNIPPET, fetch empty)
- [C3] https://cash.app/press/cash-app-launches-payment-links (SNIPPET)
- [T1] https://help.wallet.tg/article/233-send-tokens-to-telegram-users. This now 301-redirects to help.walt.io (SEEN). The article describes the self-custody "DeFi Account" (formerly TON Space), not the custodial Wallet balance. Its applicability to custodial Wallet is **not verified**.

---

## 1. Flow 1: See what I have (home → account → activity → transaction)

### 1a. Side by side

| # | Ours (shot · taps · on screen) | Reference at this step | Verdict |
|---|---|---|---|
| 1 | `f1-see-00-home.png` · 0 taps · greeting, **Total in US dollars $14,696.23**, "+$42.18 earned this month", "Not included: 120.00 BRZ — no price available", "Updated 2 min ago", a "Show exact amount and how this is calculated" link, 4 actions (Send/Receive/Convert/More), **Needs you** (3 rows, including a loan alert and a payroll approval), then **Accounts** (below the fold). 76 words and 11 numbers above the fold, 14 tap targets. | Wise: Home shows balances and the activity list, and tracking starts from "Transactions" on Home [W1 SEEN], [W2 SNIPPET]. Revolut and Cash App: balance plus a recent-activity list on home (RECALLED). | Good: a single total with honest exclusion and freshness, which is above reference. The **accounts list sits below a work queue**, so "what do I have" is pushed under "what do you owe the system". The most recent activity is not on home at all. |
| 2 | `f1-see-01-account.png` · 1 tap · "Main", **Balance $4,218.40**, "USDC on Base · Spending", "Show exact amount", Send/Receive/**Activity**, a deposit address `0x71C7…97in` with Copy, "Only send USDC on Base…", **"Check for a new deposit"**, then the activity list. | Wise balance screens show the balance plus that balance's transactions (RECALLED). The available-versus-total distinction matters when holds exist [W4 SNIPPET]. | **Regression against home.** Home says "3,968.40 available · 250.00 on hold", but the account screen shows only "Balance $4,218.40". The "Activity" button duplicates the list right under it. The manual "Check for a new deposit" button exposes plumbing. |
| 3 | `f1-see-02-activity.png` · 1 tap · account filter, chips All/Payments/Card/S… (cut off at the right edge), grouped Today/Yesterday, rows with title, type·time, amount, Pending/Failed pills. 77 words above the fold, 20 targets. | Wise: a transaction list with a tracker per transfer [W2 SNIPPET]. Cash App: Activity tab, pull to refresh status [C2 SNIPPET]. | Good row anatomy. A failed row shows a strikethrough amount plus a pill (good). "Converted USDC to EURC **$205.00**" shows one leg only. The chip row overflows with no fade. |
| 4 | `f1-see-03-tx-detail.png` · 1 tap · sheet: "From Oren Katz", **$1,250.00**, **"Show exact amount"**, Status Complete, Date, From (name + @handle), Account, Network, **Fee $0.012**, Note, **Exact amount $1,250.00**, Transaction hash + "View on explorer". 105 words, 23 targets. | Wise: tracker with an estimate, a "not guaranteed" caveat, and a PDF receipt to give the recipient's bank [W2 SNIPPET]. | The hero amount, a "Show exact amount" toggle, AND an "Exact amount" row all say the same thing, so there are three renderings of one number. The fee shows at a third decimal, but the send review rounded the same fee to $0.01. There is no receipt or share action and no "Send again". |
| 4b | `f1-see-04-tx-pending.png` · card hold: Status **"On its way"**, To "Card at Figma", **Network Base**. | Wise: a pending card payment means the merchant "reserved" the money, it takes 3–4 business days to complete, and the final amount can differ [W4 SNIPPET]. | **Wrong words.** A card hold is not "on its way". "Network Base" means nothing on a card purchase. |
| 4c | `f1-see-05-tx-onchain.png` · failed: struck-through **$76.75**, "Didn't go through", **Fee $0.012**, no reason, no retry, no statement of whether money left. | Cash App: a pending payment auto-cancels after 24 h and shows "failed", and "you're welcome to retry" [C2 SNIPPET]. | Missing the three things a failed payment owes the user: **why**, **where the money is now**, and **what to do**. Charging or showing a fee on a failed send needs explaining. |

Taps from home to a transaction's detail: **3** (account → Activity → row). Two would be possible if home had recent activity. Screens: 3 plus a sheet.

### 1b. REMOVE (Flow 1)
1. **The "Exact amount" row in the transaction sheet** (`components/bank/activity.tsx:67`). The hero amount and the toggle already cover it. Safe because no information is lost: the toggle still reveals exact precision.
2. **The "Activity" quick action on account detail** (`routes/bank/AccountDetail.tsx`). The list starts right below it. The user loses nothing. A full-history link at the end of the list covers the same job.
3. **"Check for a new deposit" button** (`AccountDetail.tsx:77`). Replace it with automatic polling while the screen is open, plus a "Last checked 12 s ago" line. The only thing lost is a manual poke, and pull-to-refresh can keep that.
4. **"Network Base" row on card transactions** (`activity.tsx`, card branch). Safe because a card user never chose a network. Keep it for on-chain rows.
5. **Move "Needs you" below Accounts on home, or cap it at 1 row plus a count** (`routes/bank/BankHome.tsx`). The loan alert and payroll approval belong to other jobs. Nothing is removed, only demoted. The red "Urgent" credit row can stay on top when it is critical.

### 1c. FIX (Flow 1, ranked)
1. **Failed transaction sheet**: add the reason from `failureReason` (filtered through `humanError`). Add a status line, "Not sent. $76.75 is back in Main", or "Fee $0.01 was charged by the network". Add a primary "Try again" that prefills Send. Files: `components/bank/activity.tsx`, plus a feed field if the feed lacks `failureReason` (the fixture feed lacks it).
2. **Card hold wording**: change "On its way" to "Pending, merchant has not taken it yet". Add the sub-line "Final amount can change. Usually completes in 3–4 days" (Wise pattern [W4]). File: `activity.tsx:52`, which needs a type-aware `state`.
3. **Account detail balance card**: show "Available $3,968.40" as the hero, with "$250.00 on hold" as a tappable second line, so it matches home. Files: `AccountDetail.tsx` and `components/bank/overview.tsx`.
4. **Home account rows**: add the currency to available/hold ("$3,968.40 available · $250.00 on hold"). File: `BankHome.tsx:132`.
5. **Recent activity on home**: show the last 3 rows plus "All activity" under Accounts. File: `BankHome.tsx`, reusing `components/bank/activity.tsx` rows.
6. **Conversion rows**: show both legs, "−$200.00 USDC → +€188.24 EURC". File: `activity.tsx` row renderer.
7. **Fee precision**: use one rule everywhere. Show cents, and show "<$0.01" when below a cent. Use exact precision only behind "Show exact amount". Files: `components/bank/format.ts` (moneyText vs exactMoneyText call sites in `activity.tsx` and `Send.tsx`).
8. **Transaction sheet actions**: add "Share receipt" (all) and "Send again" (outgoing to a person). File: `activity.tsx`.
9. **Activity chip row**: fade the right edge or wrap it. "S…" is cut off at 390 px. File: `routes/bank/Activity.tsx`.

### 1d. KEEP (Flow 1, at or above reference)
- The home total states its exclusions ("Not included: 120.00 BRZ — no price available") and its age ("Updated 2 min ago"). None of the reference sources describes this, and it is better than a silent sum.
- The "how this is calculated" sheet, with per-account rate, source and as-of time.
- Activity grouping by day, and failed rows shown as a struck-through amount plus a red pill.
- On-chain detail with a short hash and "View on explorer".
- The "Balance may not match the network" meta for reconcile drift (`BankHome.tsx:132`). Keep it, and make it tappable to an explanation.

---

## 2. Flow 2: Send money

### 2a. Side by side

| # | Ours | Reference | Verdict |
|---|---|---|---|
| 1 Recipient | `f2-send-known-00-picker.png` · search "Name, @username or address", **Recent** (3), "Between your accounts", "Send as a claim link". 38 words, 6 targets. | Wise: "Choose a saved recipient, or add a new one", search by @Wisetag, email or phone [W1 SEEN]. Revolut: search a past recipient or Revtag, phone, email; "Show Revtag results – people not in your contacts" [R2, R3 SNIPPET]. Cash App: **amount first**, then the recipient [C1 SEEN]. Telegram Wallet/Walt: send from a chat via the paperclip, so the recipient is implicit [T1 SEEN]. | At reference level. Recipient-first matches Wise and Revolut. "Between your accounts" is a different job (Convert) on the send screen. |
| 1a Typed | `f2-send-known-01-typed.png` · 1 match "Oren Katz @oren_k" plus "Send as a claim link". | Revolut privacy: not-in-contacts users only show after an explicit "show results" [R3 SNIPPET]. | Good. Showing the display name is a strong anti-mistake cue. |
| 1b First-time | `f2-send-new-00-typed.png` · "Dana @newfriend · **First time sending**" (orange). | Wise: "Always check that the info is correct before continuing" [W1 SEEN]. Cash App: no first-time confirmation described [C1 SEEN]. | **Above reference.** Keep. |
| 1c Not found | `f2-send-unknown-00-typed.png` · "We couldn't find that username… You can send a claim link they open in Telegram." **"Send a claim link"** link AND a **"Send as a claim link"** row. | Telegram Wallet/Walt: the recipient has 14 days to set up and accept, otherwise funds return [T1 SEEN]. | Two CTAs for one action on the same screen. |
| 1d Lookup error | `f2-send-resolveerr-00-typed.png` · "Couldn't look that up. Suwappu Bank is not responding. Your money is safe." plus Try again. | not verified | Good. Says what happened and reassures. |
| 2 Amount | `f2-send-known-02-amount.png` · "To @oren_k / Change", "+ Add a note", **From Main $4,218.40 ▾**, **$0**, **"Max $4,218.40" in accent orange**, keypad, MainButton "Review" (disabled). 11 words. | Wise: choose "From" (fees deducted) vs "To" (exact amount received) [W1 SEEN]. Revolut: "enter the amount and tap Send"; "If any exchange fees or transfer limits apply… the app shows you before you send" [R2 SNIPPET]. | Clean. The header says "@oren_k" although the user tapped "Oren Katz", so the name is lost. The orange "Max" reads as a warning at rest. Typed "$25.5" is not normalised to "$25.50" until review. |
| 3 Review | `f2-send-known-04-review.png` · sheet: You send **$25.50**, @oren_k "Suwappu user on Telegram", From, **Fee $0.01**, **They get $25.49**, **Arrives About 10 seconds**, Network Base. MainButton **"Send $25.50"**. 34 words, 18 numbers. | Wise: a confirmation screen to "check all details", then "Continue and Send" [W1 SEEN]. Cash App: no separate review; "Tap Pay to send. The money moves instantly" [C1 SEEN]. Revolut: no transfer fees between customers [R2 SNIPPET]. | Good structure, and the amount sits on the button (strong). **Fee-from-recipient on a P2P send** ("They get $25.49") means a friend receives an odd amount. Wise lets you choose, while Revolut and Cash App charge nothing between users. "Network: Base" on a Telegram-to-Telegram send is noise. |
| 3b First-time review | `f2-send-new-02-review.png` · adds "First time sending to @newfriend. Check the username before you send." **They get $25.49 on a $40.00 send.** | — | The warning is good. **The $25.49 is a fixture artefact** (static quote), **but the UI has no guard**: it prints any `receiveAmountMinor` without checking `receive + fee == send` (`Send.tsx:150`). |
| 3c Claim review | `f2-send-unknown-04-review.png` · "You lock in a link $25.50", Claim link "Anyone with the link can claim", Fee, Claimer gets, **Arrives About 10 seconds**, Network, If unclaimed "Returned to you", plus the open-link warning. MainButton "Create link for $25.50". 73 words. | Walt: 14-day window, then auto-return [T1 SEEN]. Revolut requests expire in 10 days [R1 SNIPPET]. | **"Arrives About 10 seconds" is false for a claim link**, because it arrives when someone claims it (`Send.tsx:156` shows the ETA for every kind). The expiry date is missing from review (it appears only on the result). |
| 2c Claim setup | `f2-send-unknown-01-next.png` / `-02-anyone.png` · explainer, segmented **One person / Anyone with the link**, and "@username or Telegram id" **empty** even though the user just typed "@nobody_here". | — | An extra screen plus re-typing. The bound handle should prefill from the search. |
| 4 Result | `f2-send-known-05-result.png` · check, **$25.50**, "Sent to @oren_k.", Share receipt, MainButton Done. 16 words. | Wise: emails and in-app notifications at each stage, and tracking under Transactions [W1 SEEN]. Cash App: "can't be canceled after sending" [C1 SEEN]. | Good and quiet. It lacks the recipient's name, any time or reference, and a "View details" link into the activity sheet. |
| 4b Pending | `f2-send-addr-pending-03-result.png` · clock, $25.50, "On its way. This can take a minute. You can close this and it keeps going." plus "Waiting for confirmation / You can close this. The transfer keeps going." | Wise: "most accurate estimate in your transfer tracker… not a guaranteed time" [W2 SNIPPET]. Cash App: pending auto-cancels at 24 h [C2 SNIPPET]. | Right behaviour, but **"you can close this" is said twice**, and "Share receipt" is offered for money that hasn't landed. |
| 4c Failure | `f2-send-fail-00-result.png` · the error appears inline at the bottom of the review sheet ("Insufficient balance for this transfer") while **MainButton still says "Send $25.50"**. | Cash App: retry is allowed after a failure [C2 SNIPPET]. | The user can re-fire a doomed send. The error sits below the fold of the sheet, far from the button. |
| 4d Claim result | `f2-send-unknown-05-result.png` · "Your link is ready…", QR, warning, "Expires Dec 7. Unclaimed money comes back to you", link text, **Share to chat** / Copy link, MainButton **Done**. | Walt: send from inside the chat via the paperclip [T1 SEEN]. | Good content. **The primary action is wrong**: MainButton says "Done" while the one thing the user must do is "Share to chat". The QR is rarely useful in a Telegram chat. |

**Taps.** Known recipient from Recent: tap row (1) + keypad "25.5" (4) + Review (1) + Send (1) + Done (1) = **8 taps, 4 screens** (picker, amount, review sheet, result). Search path adds typing plus 1 tap.
Claim-link fallback: type + "Send as a claim link" (1) + mode choice (1, plus re-typing the handle if bound) + Continue (1) + keypad (4) + Review (1) + Create (1) + Share (1) = **10 taps, 5 screens, 2 rounds of typing**.
**Decisions** per send: recipient, source account (defaulted), amount, confirm. Claim adds bound or open.

### 2b. REMOVE (Flow 2)
1. **Duplicate claim CTA on not-found** (`f2-send-unknown-00`). Keep the inline "Send a claim link". Hide the generic "Send as a claim link" row when a not-found message is shown (`routes/bank/Send.tsx` around 181–182). Nothing is lost.
2. **"Network: Base" row on Telegram-user sends** (`Send.tsx:157`). Keep it for address sends, where the network is the safety-critical fact. For user-to-user sends it is noise.
3. **"Arrives" row on claim links** (`Send.tsx:156`). It is wrong, not just redundant. Replace it with "Expires Dec 7".
4. **"Between your accounts" row on the Send picker** (`Send.tsx:181`). That job belongs to Convert, which already has a home action. The user loses one shortcut. Optional, so rank it low.
5. **"Share receipt" on pending results** (`Send.tsx` secondary). Show it only once the transfer is confirmed.
6. **The duplicated "You can close this" sentence** (`components/bank/MoneyAction.tsx:24` plus `TransferTracker.tsx`). Keep one.
7. **The separate claim-setup screen** (`f2-send-unknown-01`). Fold "One person / Anyone" into the review sheet as a row with a default (bound to the searched handle when one exists, else open). This saves 1 screen and 1–2 taps.

### 2c. FIX (Flow 2, ranked)
1. **Failure state**: when send fails, swap the MainButton to "Change amount" (balance error) or "Try again" (transient). Move the error directly above the button. Files: `components/bank/ConfirmSheet.tsx` and `MoneyAction.tsx`.
2. **Claim result primary**: MainButton becomes **"Share to chat"**, with Done as the secondary text button. Demote the QR behind "Show QR". File: `Send.tsx` (`ClaimLinkResult`).
3. **Quote guard**: if `receiveAmountMinor + feeMinor != amountMinor` (beyond 1 minor unit), or the quote's amount ≠ the current amount, hide "They get" and refetch. Never print a stale quote. File: `Send.tsx:146-161`.
4. **Who pays the fee on P2P**: default to "sender pays, they get exactly $25.50". Show "You pay $25.51". This is a product decision, because it touches fee math. Flag it MONEY-PATH and send it to `money-path-reviewer`.
5. **Bound claim prefill**: when coming from not-found, prefill the bound handle with the searched username and default to "One person". File: `Send.tsx` (`startClaim`).
6. **Recipient identity**: carry the display name through. Use "To Oren Katz · @oren_k" in the amount header, review and result ("Sent to Oren Katz"). File: `Send.tsx`.
7. **Amount helper**: show "Available $4,218.40" in ink-2 at rest and keep "Use max" as a separate text button. Turn it orange or red only when the amount exceeds available. Format live as "$25.50" once a decimal is typed. File: `components/bank/ui/AmountInput.tsx:71`.
8. **Result details**: add "View details" (opens the activity sheet for `bankTransferId`) and the time. Files: `Send.tsx` and `MoneyAction.tsx`.
9. **Claim review**: add the "Expires {date}" row before creation, not after. File: `Send.tsx` rows.

### 2d. KEEP (Flow 2)
- The amount on the confirm button ("Send $25.50", "Create link for $25.50").
- First-time markers at search *and* review, plus the stronger copy for addresses ("Check every character… cannot be undone"). This is above every reference source I found.
- Recent recipients with name plus handle. The "Show all" full-address reveal on address review.
- The resolve-error copy ("Your money is safe").
- The open-link risk warning and "If unclaimed: Returned to you".
- The pending tracker that keeps polling and lets the user leave.

---

## 3. Flow 3: Get paid

### 3a. Side by side

| # | Ours | Reference | Verdict |
|---|---|---|---|
| 1 Receive | `f3-receive-00-receive.png` · "Into Main ▾", **large QR of a 0x address**, full address, "Only send USDC on Base… can be lost for good", Copy/Share, then **"Your Suwappu handle @mika"** (row 1 of 3), "Request an amount", "Receiving from a bank?". 58 words. | Cash App: "People can pay you using your $cashtag, your phone number or email, or a payment link" [C1 SEEN]. Revolut: your Revtag is under your name on your profile [R2 SNIPPET]. Wise: request needs account details open, and you share a link "by email, text, or WhatsApp" [W3 SNIPPET]. | **Crypto-first ordering inside Telegram.** For a Telegram user the handle is the zero-risk way in, but here it sits under a QR that only matters to an external wallet. |
| 2 Get paid list | `f3-invoice-00-list.png` · tabs **Invoices / Escrow / Streams**, sub-tabs **Owed to me / I owe**, "Waiting to be paid $5,450.00 across 2 invoices", grouped list, MainButton "New payment link". | Revolut Business: Merchant → Get paid → Payment link [R1 SNIPPET]. Cash App: request from the $ pay screen [C1 SEEN]. | Two rows of tabs before the content. Escrow and Streams are other jobs. |
| 3 Create step 1 | `f3-invoice-01-step1.png` · "Step 1 of 3 · Who and what", **Get paid into** (Main, preselected), **Your name or business** (optional), **What is it for?** (optional). 94 words. | Cash App: amount first, then Request, note, then "send a link or request through the app" [C1 SEEN]. Wise: "Select Request… Enter the amount and click Create payment link" [W3 SNIPPET]. | **Wrong order and too many steps.** Every field on step 1 is optional or defaulted, yet it is a whole screen ahead of the only required input (amount). |
| 4 Amount | `f3-invoice-03-amount.png` / `-04` · "Step 2 of 3", One amount / Line items, **$1500** (no thousands separator while typing), "Paid into Main". | — | Fine. "$1500" should read "$1,500". |
| 5 Review | `f3-invoice-05-review.png` · "Check and create", Request $1,500.00, For, Paid into, **Fee: None for you**, "Creating the link does not move any money." MainButton "Create link". | Wise: requests expire? not verified. Revolut: personal requests expire after 10 days [R1 SNIPPET]. | Clear and honest ("does not move any money"). It does not say what **the payer** pays, or when the link expires. |
| 6 Result | `f3-invoice-06-result.png` · "Your link is ready", "**Whoever opens it can pay in USDC on any network.**", QR, raw URL, Copy link / Share, MainButton **Done**. | Wise: share "by email, text, or WhatsApp" [W3 SNIPPET]. Cash App: link "sent by text or DMs" [C1 SEEN]. | **False copy.** The pay page says "Only send USDC on Base to this address" (`Payments.tsx:143`). The success screen does not repeat the amount or the memo. **Share should be the MainButton.** |
| 6b Detail | `f3-invoice-detail-00-detail.png` · Still due $1,250.00, progress bar, "$250.00 of $1,500.00 paid", Due, Created, Paid in, Reference, "Cancel this link", MainButton **"Share link"**. | — | Good. Here Share *is* primary, so the result screen should match. |
| 7 Pay page (stranger, outside Telegram) | `f3-pay-stranger-00-page.png` · header "Suwappu · *Payment request*" (serif), Logo design for Acme, **Amount due $1,500.00**, "Due Dec 14 · Base", **Pay from any wallet**: "Send exactly **1,500.000417 USDC**… The last digits identify your payment.", Copy amount, QR, address, Copy, Copy payment link, Reference, Items… **Total $1,550.00**, "1 more item". 42 words above the fold, 2 targets. | Wise: a payer without Wise sees "the amount, currency and bank details you'll need to send money" [W3 SNIPPET]. Cash App: non-users pay "through a payment link with Apple Pay or Google Pay" [C1 SEEN]. | Amount, then exact-amount, then address is the right order for a crypto payer, and "last digits identify your payment" is honest. **There is no "Open in Telegram / Pay with Suwappu" path for a stranger** in the open state (the partial state has one). **Items total $1,550 against amount due $1,500 with no reconciliation** (fixture numbers, but the page has no guard). "1 more item" hides a line while the total includes it. The serif "Payment request" is a different type family from the rest of the brand. |
| 7b Pay page (Telegram user with account) | `f3-pay-tg-00-page.png` · "Pay with Suwappu · Pay from Main $4,218.40", **then the full "Pay from any wallet" block underneath**, MainButton "Pay $1,500.00". | — | When the payer has a funded Suwappu account, the wallet block is a dangerous distraction: two ways to pay the same invoice, one of which needs an exact 6-decimal amount. |
| 8 Pay confirm | `f3-pay-tg-01-review.png` · "Confirm payment", You pay $1,500.00, Invoice, From, Fee None. | — | Good and short. |
| 9 Pay result | `f3-pay-tg-02-result.png` · clock, "On its way… You can close this", "Still checking. We'll update this when it lands." | — | The fixture returned `transferStatus: 'confirmed'`, yet the UI shows pending because it polls `/transfers/t_pay` (unmocked) instead of trusting the response. Partly a fixture artefact, but the **trackId path ignores a terminal status already in hand** (`MoneyAction.tsx`). |
| 10 Paid page | `f3-pay-paid-00-page.png` · "Paid in full $1,500.00. Thank you… nothing more is due", items, network. | not verified | Good closure. No paid date and no receipt or transaction link for the payer's records. |
| 10b Partial | `f3-pay-partial-00-page.png` · "Still due $1,250.00 · Partly paid", "of 1,500.00 USDC · 250.00 USDC paid", "Pay the rest with Suwappu / Open in Telegram", "Wallet payment is paused." | — | Honest. The mixed "$" and "USDC" units in one block should be unified. |

**Taps.** Receive: 1 (home) + 1 (Copy or Share) = **2**.
Payment link: Receive → "Request an amount" (1) → New payment link (1, if landing on the list) → memo typing (optional) → Continue (1) → keypad "1500" (4) → Review (1) → Create (1) → Share (1) = **~10 taps, 5 screens**. Cash App's documented request is **amount → Request → note → link → Request** [C1 SEEN], which is roughly 3 screens.
Stranger paying: Copy amount (1) → switch to wallet → paste address (Copy, 1) → paste amount → send = 2 in-page taps plus a wallet app, and they must hit 6 decimals exactly.

### 3b. REMOVE (Flow 3)
1. **Step 1 "Who and what" as a separate screen** (`routes/bank/Payments.tsx`, the create wizard, `stepTitle` at line 153). Account is defaulted, and name and memo are optional. Put amount first, then a single review sheet with "For" (inline editable), "Paid into" (row with picker) and "Your name" (remembered, editable row). This goes from 3 steps to 2 and saves 1 screen and 1 tap. The user loses nothing.
2. **Escrow / Streams tabs and "I owe" from the Get paid entry point** (`Payments.tsx`). They are out of scope for this job. Move them to More/Business. The user loses one-tap access to escrows and streams from here.
3. **The "Pay from any wallet" block for a signed-in Telegram payer with a funded matching account** (`routes/bank/PayInvoice.tsx:281`). Collapse it behind "Pay from another wallet instead". Safe because the Suwappu path is 1 tap and has no exact-decimal risk.
4. **The QR on the invoice result screen** (`Payments.tsx` result). Inside Telegram the job is sharing to a chat. Keep the QR behind "Show QR" for in-person use.
5. **The serif "Payment request" header label** (`PayInvoice.tsx` header). It is a third type voice on the most public page. Use the brand sans.
6. **"1 more item" truncation when the list is ≤5 items** (`PayInvoice.tsx`). Never hide a line that is in the total on a bill.

### 3c. FIX (Flow 3, ranked)
1. **Correct the result-screen copy**: "Share it in any chat. They can pay from Suwappu, or send USDC on Base from any wallet." Files: `Payments.tsx:143` and the empty-state at `:349`. This is a trust bug.
2. **The result screen confirms what was made**: show "$1,500.00 · Logo design for Acme · Expires {date}" above the link. MainButton becomes **"Share to chat"**, with Done as secondary. File: `Payments.tsx` result.
3. **Receive leads with the handle**: the top card becomes "@mika: anyone on Telegram can pay you here" plus Share. Next comes "Request an amount". The address and QR go into a section titled "From another wallet (USDC on Base)". File: `routes/bank/Receive.tsx` (64 lines, small change).
4. **Stranger pay page**: add "Have Telegram? Pay with Suwappu" as the first option in the open state (the partial state already has "Open in Telegram"), with the wallet path second. File: `PayInvoice.tsx`.
5. **Line items must reconcile**: if `sum(lineItems) != amountMinor`, show "Adjustment −$50.00" or refuse to render items and log it. Never show two different totals. Files: `PayInvoice.tsx` (and the server should enforce this on create, in api-ts, by whoever owns it).
6. **Trust a terminal status in hand**: if the pay or send response says `confirmed`, render done immediately, and poll only when it is pending. File: `components/bank/MoneyAction.tsx` (trackId branch).
7. **Paid page**: add "Paid {date}" and a short transaction hash with an explorer link for the payer's records. File: `PayInvoice.tsx`.
8. **Live thousands separator in AmountInput** ("$1,500"). File: `components/bank/ui/AmountInput.tsx`.
9. **Review row "They pay: $1,500.00, no fee"**, so the requester knows the payer isn't surprised. File: `Payments.tsx` review.
10. **Unify units on partial**: "$1,250.00 still due of $1,500.00 · $250.00 paid". File: `PayInvoice.tsx`.

### 3d. KEEP (Flow 3)
- The exact-amount pattern with the explanation "The last digits identify your payment" and a dedicated Copy amount button. Precision is treated as precision.
- "Only send USDC on Base to this address" next to every address.
- "Creating the link does not move any money" on review. That is calm and true.
- The invoice detail sheet: progress bar, Still due, and Share as the primary.
- Partial-payment honesty ("Wallet payment is paused… Pay the rest from Suwappu instead").
- "Paid in full… nothing more is due" closure.
- "Payment page by Suwappu Bank" footer (no claim of being a bank-regulated product beyond the name; legal should confirm the "Bank" word, which is out of scope here).

---

## 4. Trust inventory: every number in the three flows

Legend: **Age/source** = must say how old or where from. **Precision** = must not be rounded in a way that changes meaning. **Unknown state** = must show "pending" or "—" instead of a number. **CAN'T STAND BEHIND** = we display it today without being able to defend it.

| Number (where) | Age/source | Precision | Unknown/pending state instead | Status today |
|---|---|---|---|---|
| Home total "$14,696.23" (`BankHome`) | "Updated 2 min ago" shown ✓. It must also say **"USDT counted at $1.00 (assumed)"** inline when `assumedPegAssets` is non-empty. Today that is only in the "how calculated" sheet. | Cents fine. | When `partial`/`failedSources` is set, show "Total unavailable for 1 account" rather than a smaller sum. | **Partly.** The assumed peg is silent on the hero. Peg rate age in the fixture is 190 min. |
| "+$42.18 earned this month" (`BankHome`) | Needs "accrued, not yet withdrawn" and an as-of time. | Cents. | When `earnedThisMonthMinor` is null, the line must say "Not tracked yet for older positions" (the API provides `monthReason`). Never show $0.00. | **CAN'T STAND BEHIND** without the "accrued" qualifier. It sits next to a balance and reads as cash. |
| "Not included: 120.00 BRZ" | Reason shown ✓ | Native units ✓ | — | OK. |
| Account row balance, "3,968.40 available · 250.00 on hold" | — | Add the currency symbol. | When reconcile = drift, show "Balance may not match the network" (exists ✓). | Unit missing. |
| Account detail "Balance $4,218.40" | — | — | Must show **Available** as the hero when holds > 0. | **CAN'T STAND BEHIND** as the "what I can spend" number: $250 of it is held. |
| Activity amounts | — | Cents. Exact behind the toggle. | Pending rows marked ✓. Card holds need "may change" [W4]. | Card hold amount presented as final. |
| Conversion row "$205.00" | Rate and time of conversion in detail. | Both legs. | — | One leg only, so ambiguous. |
| Tx detail "Fee $0.012" | Source: network vs Suwappu. | One rule (cents or "<$0.01"). The review says $0.01, so two values for one fee. | On failed: "Fee charged: $0.01" or "No fee charged". | **CAN'T STAND BEHIND**: inconsistent with review, and on failed rows we don't say whether it was charged. |
| Send amount helper "Max $4,218.40" | — | — | Should be **available** (minus holds and fee), not balance. | **CAN'T STAND BEHIND** (confirmed in code): `Send.tsx:237` passes `availableMinor={acct?.balanceMinor}`. "Max $4,218.40" includes the $250 hold and ignores the fee, so tapping Max produces a send that cannot succeed. Pass `availableMinor` from `/summary`, minus the quoted fee. |
| Review "Fee $0.01" | From the quote. Say "network fee". | — | When the quote fails: "Fee shown before you send" plus a disabled button, not a missing row. | OK if the quote is fresh. |
| Review "They get $25.49" | From the quote. | Exact. | Hide it when the quote doesn't match the current amount. | **CAN'T STAND BEHIND**: no amount/quote consistency guard (`Send.tsx:150`). |
| Review "Arrives About 10 seconds" | Server free text `eta`. Needs "estimate" (Wise: "not a guaranteed time" [W2]). | — | Claim links: replace with "When claimed · expires {date}". | **CAN'T STAND BEHIND** for claim links (false). It is unqualified for address sends, which depend on chain finality. |
| Result "$25.50" pending | — | — | Clock plus "Waiting for confirmation" ✓ | OK. |
| Claim "Expires Dec 7" | From `claimExpiresAt` ✓ | Date. Add time and timezone if <48 h. | — | Shown only after creation. |
| Get paid "Waiting to be paid $5,450.00 across 2 invoices" | — | — | — | OK (outstanding = $1,250 + $4,200). Label it "Outstanding" so it doesn't read as gross. |
| Invoice review "Fee: None for you" | — | — | — | OK. Add the payer side. |
| Invoice result (no number) | — | — | — | Missing amount confirmation. |
| Pay page "Amount due $1,500.00" | — | — | — | OK. |
| Pay page "Send exactly 1,500.000417 USDC" | — | **All 6 decimals mandatory**, never rounded ✓ | When `walletCheckout` ≠ available, hide it ✓ (partial does). | OK, and good. |
| Pay page "Items … Total $1,550.00" | — | — | Must equal amount due or show an adjustment line. | **CAN'T STAND BEHIND** (two totals on one bill; fixture values, unguarded UI). |
| Pay page "Pay from Main $4,218.40" | — | Should be available. | If insufficient: "Not enough in Main" before Pay. | Shows balance, not available. |
| Pay result "On its way" | — | — | Must reflect `transferStatus` when terminal. | **CAN'T STAND BEHIND**: shows pending after the server said confirmed. |
| Partial "1,500.00 USDC · 250.00 USDC paid" next to "$1,250.00" | — | One unit. | — | Mixed units. |

---

## 5. The 10 highest value-to-effort changes (ordered work list)

Each is small and has exact files. Items marked MONEY-PATH need `money-path-reviewer` before merge.

1. **Fix the false "any network" copy** on the invoice result and empty state. `terminal/src/routes/bank/Payments.tsx:143, :349`. A copy-only change.
2. **Remove "Arrives" from claim-link review and add "Expires {date}"**. `terminal/src/routes/bank/Send.tsx:151-158` (gate on `kind !== 'claim'`, read the expiry from the quote/config).
3. **Make Share the MainButton** on the claim result and the invoice result, with Done as a text button. `terminal/src/routes/bank/Send.tsx` (`ClaimLinkResult`, `renderResult`) and `terminal/src/routes/bank/Payments.tsx` (result). The invoice result also needs the amount and memo line.
4. **Failure state on the review sheet**: the error sits directly above the button, and the MainButton becomes "Change amount"/"Try again". `terminal/src/components/bank/ConfirmSheet.tsx`, `terminal/src/components/bank/MoneyAction.tsx`.
5. **Quote/amount consistency guard**: hide "They get"/"Fee" and refetch when the quote doesn't match the amount. `terminal/src/routes/bank/Send.tsx:146-161`. MONEY-PATH (display of fee math).
6. **Available, not balance**: the account detail hero (`terminal/src/routes/bank/AccountDetail.tsx`), the currency on home rows (`terminal/src/routes/bank/BankHome.tsx:132`), and the pay-from row (`terminal/src/routes/bank/PayInvoice.tsx`). Also `terminal/src/routes/bank/Send.tsx:237`, which today passes `balanceMinor` as `availableMinor`, so "Max" includes held funds. Pass the summary's `availableMinor` minus the fee.
7. **Transaction sheet cleanup**: drop the "Exact amount" row, add the failed reason and "where the money is now" plus Try again, use card-hold wording, and drop Network on card rows. `terminal/src/components/bank/activity.tsx:52-67`.
8. **Receive leads with @handle**, with the address/QR moved to a "From another wallet" section. `terminal/src/routes/bank/Receive.tsx`.
9. **Payment-link wizard from 3 steps to 2, amount first**: `terminal/src/routes/bank/Payments.tsx` (create flow, `stepTitle` line 153). Also move the Escrow/Streams/I-owe tabs out of this entry point.
10. **Pay page**: collapse the wallet block for funded Telegram payers, add "Pay with Suwappu in Telegram" for strangers in the open state, reconcile line items against amount due, and add the paid date and hash on the paid state. `terminal/src/routes/bank/PayInvoice.tsx`. Also trust a terminal `transferStatus` in `terminal/src/components/bank/MoneyAction.tsx`.

Deliberately not in the top 10 (needs a product decision): **who pays the P2P fee** (sender-pays default). It touches fee math and is MONEY-PATH. Raise it with the product owner.

---

## 6. What could not be verified about the reference apps
- No reference app was used hands-on. **Screen-level layouts** (which number is the hero, button labels, sheet vs screen, tap counts) for Wise, Revolut, Cash App and Telegram Wallet are **not verified**. Only the help-centre step lists above are sourced.
- Revolut help pages returned 403 to fetch, so all Revolut claims are SNIPPET-grade.
- The Cash App pending-payment page returned empty, so the "24 h auto-cancel" claim is SNIPPET-grade.
- Telegram Wallet: the only page I could read describes the self-custody DeFi Account (Walt), not the custodial Wallet "send to contact" flow, which is the closest analogue to our Telegram-user send. That flow is **not verified**.
- Whether Wise shows a fee and arrival estimate on the *amount* step is not stated in [W1]. It says fees and timing are shown per payment option. RECALLED: Wise shows fee, rate and "should arrive by" on the amount screen. Unverified.
- Reference transaction-detail screens (Wise tracker visuals, Revolut receipt), the public pay-page layouts (revolut.me, cash.app/$), and the "paid" confirmation for a requester are all **not verified**.
