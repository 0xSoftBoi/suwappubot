# Suwappu Bank: 5-participant think-aloud test (see, send, get paid)

Companion to `docs/plans/neobank-core-flows-teardown.md`. Run it once before the top-10 fixes land and once after, with the same tasks and different people.

## 1. Goal
Find out whether people can do the three core jobs inside Telegram on their own phone, without help, and which numbers they trust or misread:
1. See what they have, and find one specific past payment.
2. Send money to a known contact, to a stranger who isn't on Suwappu, and recover from a failure.
3. Get paid: receive, request a specific amount, and check that it was paid.

## 2. Recruiting profile (5 people)
- All are daily Telegram users (10+ chats a week) on their **own** phone. Mix: 3 iOS and 2 Android, at least 1 small or older device (≤6.1" or Android Go-class).
- All have sent money to a person through an app in the last 3 months (Revolut, Wise, Cash App, PayPal, Venmo, a local wallet, or Telegram Wallet).
- Crypto spread: 2 people who have never held a stablecoin, 2 casual holders (exchange app only), and 1 who self-custodies (MetaMask or similar). The never-held pair is the real target, so do not fill those seats with crypto people.
- At least 1 freelancer or small seller who invoices clients (for Task 5).
- Exclude: Suwappu staff and friends of staff, designers and PMs of fintech apps, and anyone who has used Suwappu Bank before.
- Incentive: a fixed fee paid in fiat, not dependent on performance. Say this explicitly.

## 3. Setup

**Environment**
- Staging bot (dev Railway project), opened from a Telegram chat with the bot. Not a browser URL, so the Mini App chrome, MainButton and BackButton are real.
- Create **one fresh Telegram test account per participant** (or a dedicated staging user ID mapped to the participant's own Telegram), pre-funded:
  - Main: $420.00 USDC on Base, with a $25.00 card hold pending.
  - Savings: $1,200.00.
  - 12 seeded activity items across the last 10 days: one failed on-chain send, one card hold, one incoming from "Oren Katz" for $85.00 with note "Concert tickets", and one conversion.
  - One open payment link they created ("Logo design for Acme", $150.00, unpaid).
- Accomplice accounts the moderator controls: **@oren_test** (an existing Suwappu user who has received money from the participant before), **@dana_test** (on Suwappu, never paid), and an unknown handle that does not exist on Suwappu (give it as a name only, see Task 4).
- A second phone in the moderator's hand, logged into a stranger account **outside** Telegram (mobile browser), for opening the participant's payment link and paying it on cue.
- To force the failure in Task 3b, enable the staging flag only AFTER Task 3a completes (3a is the next send and must succeed), so the next send fails with an insufficient-balance error; or rely on the $500 amount exceeding the balance and leave the flag off.

**Recording**
- Screen recording on the phone (iOS Control Centre or Android built-in), plus a room mic. Get recording consent in writing first.
- Second observer takes notes on the sheet (section 7). The moderator does not take notes.

**What the moderator must NOT say**
- Never use UI labels: "claim link", "payment link", "invoice", "Receive", "Activity", "MainButton", "review", "Base", "USDC", "handle", "available", "on hold", "network".
- Never say "bank account" for Suwappu, and never call tokenised assets "shares" or equity.
- Never confirm or deny ("yes, that's right", "almost"). Neutral prompts only: "What are you looking for?", "What do you expect to happen?", "What does that tell you?", "Keep going as you would at home."
- Do not point, touch the phone, or lean toward the screen.
- Do not explain fees, networks, or why a number looks the way it does, even when asked. Respond with "What would you do if I weren't here?"
- Only rescue after **3 minutes stuck** or two "I'd give up" statements. Record a rescue as task failure.

## 4. Session plan (45 min)
1. Intro and consent (3 min). "We're testing the app, not you. Thinking out loud helps us most."
2. Warm-up (2 min). "Open the chat with [bot] the way you'd open any bot."
3. Tasks 1–6 (30 min).
4. Post-task questions (7 min).
5. Debrief and payment (3 min).

## 5. Tasks (read verbatim; hand over a printed card with the same words)

**Task 1. Overview.** "Without opening anything else, tell me how much money you have here, and how much of it you could spend right now."
- Success: they state roughly $1,620 total, and they say **Main can spend about $395** or mention that some is held. Partial success: the total only.
- Time: from the card being read to their answer.
- Watch: do they notice the hold? Do they read the "earned this month" figure as money they can spend?

**Task 2. Find a payment.** "Oren paid you back for something recently. Find out what it was for, when it happened, and whether it fully arrived."
- Success: they open the $85.00 item and report "Concert tickets", the date, and Complete, within 90 s.
- Time: to opening the detail, and to the verbal answer.
- Watch: path taken (home → account → list, or another route). Do they use the toggle or the explorer link? Any confusion about the fee shown on an incoming payment?

**Task 3a. Send to a known person.** "Send Oren $12.50 for coffee. Do it the way you normally would."
- Success: Oren receives exactly $12.50 (or the participant knowingly accepts that he gets slightly less), with no wrong recipient and no duplicate send.
- Time: card → money sent. Count taps from the recording.
- Watch: do they notice and understand the fee and "They get"? Do they expect a note field? Where do they look for "it worked"?

**Task 3b. Failure (moderator triggers it).** "Now send Oren $500 for rent."
- Success: within 60 s they understand it did not go through, **that their money is still there**, and what they could do instead. Failure: they tap Send again on the same amount, or believe the money left.
- Watch: where their eyes go after the error. Do they find the error at all?

**Task 4. Pay someone who isn't on the app.** "Your friend Sam is in Telegram, but doesn't use this app. Get $20 to Sam so Sam can pick it up." (Sam is the moderator's spare account. Provide Sam's username only when they ask.)
- Success: they create something Sam can open, send it into a Telegram chat, and can say **what happens if Sam never opens it**.
- Time: card → shared into a chat.
- Watch: do they choose "only Sam" or "anyone with it"? Do they understand the risk of forwarding? Do they believe "arrives in about 10 seconds"? After creating it, do they find the share action without help?

**Task 5. Get paid by a client.** "A client owes you $240 for a logo. Send them something they can pay from their phone, then tell me when they've paid." (When they share it, the moderator opens it on the second phone as the client and pays.)
- Success: a request for exactly $240.00 is created and shared, and the participant later confirms "paid" from inside the app without the moderator telling them.
- Time: card → shared, and paid → participant notices.
- Watch: what they think the client sees (ask them to predict it before showing the second phone). Do they believe the client can pay "on any network"? Do they find out it was paid?

**Task 6. Receive.** "A friend at the table wants to send you $10 from their own app right now. What do you show or send them?"
- Success: they share their @handle (ideal for a Telegram friend), or show the address/QR and mention the network warning.
- Watch: which option they reach for first, and whether they understand the network warning.

## 6. What to time (per task)
- **Time on task** (card read → success or give-up).
- **Time to first meaningful tap** (hesitation signal).
- **Taps** (count from the recording) against the floor: T3a 8, T4 10, T5 10, T6 2.
- **Back-tracks** (BackButton or "Change" uses).
- **Errors**: wrong recipient, wrong amount, duplicate send, abandoned flow.
- **Moderator rescues** (each one counts as a failure).

## 7. Observation sheet (one row per observation)

| Time (mm:ss) | Participant | Task | Screen (shot name if known) | What they did | What they said (verbatim) | Expected vs actual | Number involved (which, and what they thought it meant) | Trust signal (+ / − / ?) | Severity (0–4) | Teardown item # it confirms/refutes |
|---|---|---|---|---|---|---|---|---|---|---|

Also fill this per-task summary row: P · Task · Success (Y/Partial/N) · Time · Taps · Back-tracks · Errors · Rescue (Y/N) · SEQ score (1–7).

## 8. Severity scale
- **0 Not a problem.** The observer disagrees on reflection.
- **1 Cosmetic.** Noticed and commented on, with no effect on the task.
- **2 Minor.** Hesitation or a detour under 30 s, recovered alone.
- **3 Major.** A detour over 30 s, a wrong belief about money that did not lead to loss, or the task completed only partially.
- **4 Critical.** Task failure, a rescue, a duplicate or wrong send, or a **wrong belief about where their money is** (for example, thinks a failed send went out, or thinks a held amount is spendable). Any 4 seen with 2 or more participants blocks release of that flow.

## 9. Post-task questions (ask after all tasks, in this order)
1. "Single Ease Question: overall, how easy or hard was sending money, from 1 (very hard) to 7 (very easy)? Why that number?"
2. "Was there any moment you weren't sure whether money had actually moved? Show me where."
3. "Which number on any screen did you trust least, and why?"
4. "When you sent money to Sam, what did you think would happen if Sam never opened it?"
5. "If a client got the thing you sent in Task 5, what do you think they saw and had to do?"
6. "What would stop you from using this for real money next week?"

## 10. Results template (one page)

**Round:** baseline / post-fix · **Dates:** · **Build/commit:** · **Moderator / observer:**

**Task outcomes**

| Task | P1 | P2 | P3 | P4 | P5 | Success rate | Median time | Median taps (floor) |
|---|---|---|---|---|---|---|---|---|
| T1 Overview (incl. "spendable") | | | | | | /5 | | n/a |
| T2 Find a payment | | | | | | /5 | | (3) |
| T3a Send to known | | | | | | /5 | | (8) |
| T3b Failure understood | | | | | | /5 | | n/a |
| T4 Pay non-user | | | | | | /5 | | (10) |
| T5 Request + notice paid | | | | | | /5 | | (10) |
| T6 Receive | | | | | | /5 | | (2) |

Cell code: ✓ / ~ (partial) / ✗ (fail) / R (rescued).

**Severity-4 issues (any one blocks release of that flow)**
1. Issue · tasks · participants (n/5) · teardown item · proposed fix

**Top 5 issues by severity × frequency**

| # | Issue | Severity | n/5 | Flow | Teardown item | Fix owner |
|---|---|---|---|---|---|---|

**Numbers misread** (number · how it was read · n/5 · fix)

**Teardown predictions**: confirmed / refuted / not observed (list the REMOVE/FIX item IDs)

**SEQ (send) median:** · **Post-Q6 blockers (verbatim, one line each):**

**Decision:** ship / fix-then-retest / redesign. The next round needs:
