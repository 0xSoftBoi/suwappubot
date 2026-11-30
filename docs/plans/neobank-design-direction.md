# Suwappu Bank: design direction

Owner verdict on what shipped: "very generic and vibe coded". This doc is the fix. It is written so builders make no further design decisions. Evidence: 48 local renders (390x844 @2x, 360x640, signed-in with fixtures, plus empty / error / loading) in `scratchpad/design/before/` and contact sheets in `scratchpad/design/sheets/`. Fixture harness: `scratchpad/design/harness/{fx,shoot}.cjs` (verification-only interception; nothing mock in app code).

Scope rule: every existing feature stays reachable. Nothing here removes a capability; it moves, groups, or re-skins it.

---

## a. Diagnosis (ranked by consequence)

1. **There is no money on the home screen.** `routes/bank/BankHome.tsx` opens on a 5-tile grid + a pill strip; the total is buried inside the accounts card as `USD 14,814.814746`. A bank home whose first thing is navigation, not a balance, is the single loudest "template" tell.
2. **Six-decimal amounts everywhere.** `Amount.tsx` `Money` prints full token precision: `1,234.567891`, `2,501.234567 USDC`, `Total (USD) 123.456789` (Business treasury). Nobody reads cash to the micro-cent. It makes every screen look like a debug dump.
3. **Raw enums and internals leak as UI copy.** `BankUI.tsx` `Chip` renders `status.replace(/_/g,' ')`: `warn`, `ok`, `executed`, `complete`, `sent`, `open`. Business shows `runway days`, `burn minor`. Errors print server strings and query keys: `upstream unavailable`, `["bank","claim","abcDEF_token"] data is undefined` (`ErrorBox` -> `bankErrorText`).
4. **A status pill on every row, saying the default.** Home activity: 25 rows, 25 green `confirmed` pills. Agents: every mandate `active`. Ramps: every transfer `complete`. Pills only mean something when they are rare.
5. **Uniform bordered card around everything, cards inside cards.** `BankUI.tsx` `Card` = `bg-panel border rounded p-4` wraps every section; lists are cards of cards (Payments invoices, Agents mandates, Credit lines). The page reads as a stack of identical grey boxes.
6. **Unicode glyphs as icons.** `BankHome.tsx` links use `↗ ＋ % ▭ ⇄`; `BankShell.tsx` back is `←`; `Sheet` close is `✕`. Mixed widths, mixed baselines, no stroke system.
7. **Every row repeats its full button pair.** Payments: `Share` + `Void` (filled red) on every invoice; Agents: full-width red `Revoke` on every mandate; Credit: `Borrow / Repay / Collateral` per line. Destructive red repeated ten times per screen is alarm fatigue and visual noise.
8. **Every form is the same native-select stack.** Send, Convert, Earn, Ramps, Settings: `Select account` native `<select>` + `0.00` text input + full-width button. No amount-first entry, no account context (balance), no keypad. Send is a settings form, not a money action.
9. **Disabled primary looks broken.** `Btn` `disabled:opacity-50` on persimmon over near-black yields a muddy brown slab (`Review`, `Get quote`, `Derive one-time address`, `Clear profile`). It reads as a rendering bug, not "not ready yet".
10. **Telegram is ignored.** Zero `MainButton` / `BackButton` usage in `terminal/src`. `BankShell.tsx` draws its own back arrow and a "Terminal" exit link in every header. Inside Telegram this duplicates native chrome and the primary action floats mid-page instead of the native bottom button.
11. **Dates are raw `toLocaleString()`.** `11/29/2026, 2:56:50 AM` on every row; no grouping (Today / Yesterday). Payroll shows `11/29/2026 · USDC` as a subtitle.
12. **Account labels and currency are noise, not hierarchy.** `USDC · base`, `USDT · tempo` chain slugs in lowercase as subtitles everywhere; Business treasury is 14 identical `USDC · base` rows; FX exposure lists `EUR0..EUR5` with no amounts rendered.
13. **Empty states are dead ends.** Earn opens on `Choose an account / Vaults are listed for the account's asset and network` with no account preselected, even when the user has one. Payments `No invoices` has no explanation or action. All empty states are the same centred grey card.
14. **No brand.** Nothing on any screen says Suwappu except the word in the header. The public `/pay/:slug` invoice (the most public surface, seen by people who are not users) has no mark, no issuer identity, and no QR when partially paid. The persimmon accent is used for tabs, buttons, links and chips at once, so it carries no meaning.
15. **Everything is pill tabs.** `Tabs` (filled persimmon pill) is used for top-level sections, sub-filters (`I am owed / I owe`), and send method; Cards even uses the pill row as a card picker. Three levels of navigation look identical.

What is good and stays: the dark soil canvas and hairline-only panels from the terminal register; persimmon as the single interactive accent; Geist; `tabular-nums` on `Money`; the confirm sheet anatomy (`ConfirmSheet.tsx`: Send / Recipient / Fee / Recipient gets / Arrives, then the amount in the button label) is the right pattern and becomes the standard; scroll containment and safe-area work in `BankShell`; the plain, honest helper copy on Privacy and Cards ("We never see or store the number") is the right voice.

---

## b. Direction: "The ledger, in your pocket"

Suwappu Bank should feel like a **private ledger that lives in a chat**: calm, dark, numerical, and exact. The number is the interface. Chrome recedes to hairlines; colour is spent only where money changes state. It is the same orchard as the homepage (soil, persimmon, leaf, cream) seen at night.

It refuses:
- **Navigation before money.** The first thing on every screen is the amount that matters there.
- **Decoration that is not information.** No tiles, no gradients, no glow, no icons that only repeat the label, no pill that says "fine".
- **Alarm by default.** Red means something failed or will destroy something. It is never a resting button colour.
- **Engineering words.** No enum, slug, query key, "minor units", or server error string reaches a person.
- **Fighting Telegram.** The native BackButton and MainButton are the chrome. We do not draw a second set.

Brand tokens it reuses (sources: `terminal/src/index.css`, `showcase/src/app/globals.css` "Persimmon Orchard"):
- Canvas: terminal soil `--terminal-c-canvas 8 9 12`, panel `#0e1014`, hairline `rgba(236,237,239,.07)`.
- **Persimmon `#E58D2B`**: the one action colour. Primary button, focused input, active segment underline, links. Nothing else.
- **Leaf `#8FCC9E` (bright) / `#5E9C6F`**: money arriving and success. Replaces the trading green for the bank, because incoming cash is not PnL. Showcase already assigns leaf to "success / live".
- **Cream `#FAF3E6`**: the balance hero numeral. Showcase assigns cream to "oversized numerals"; this is that.
- **Newsreader** (homepage display serif): one use only, the greeting/title line on Bank home and the issuer line on `/pay`. Ties the bank to suwappu.bot without putting serif anywhere near data.

---

## c. System

All tokens live in `terminal/src/components/bank/ui/tokens.css` (scoped under `.bk`, applied by `BankShell`) and are mirrored as TS constants in `ui/tokens.ts`. Screens never use raw hex.

### Colour roles

| Token | Value | Use |
|---|---|---|
| `--bk-canvas` | `#0A0B0F` | page |
| `--bk-raised` | `#111318` | the one raised surface per screen (balance hero, sheet) |
| `--bk-sunk` | `#0D0E12` | inputs, keypad keys |
| `--bk-line` | `rgba(236,237,239,.07)` | row dividers, section rules |
| `--bk-line-strong` | `rgba(236,237,239,.13)` | input borders, sheet top edge |
| `--bk-ink` | `#ECEDEF` | primary text, amounts |
| `--bk-ink-2` | `#9BA1AB` | labels, secondary |
| `--bk-ink-3` | `#6B7280` | meta, decimals, placeholders (min 4.5:1 on canvas only at >=14px; use ink-2 below that) |
| `--bk-cream` | `#FAF3E6` | balance hero integer part |
| `--bk-accent` | `#E58D2B` | action |
| `--bk-accent-press` | `#C9731D` | pressed |
| `--bk-on-accent` | `#0A0B0F` | text on accent |
| `--bk-accent-wash` | `rgba(229,141,43,.10)` | selected row, focus halo |
| `--bk-in` | `#8FCC9E` | incoming amount, success |
| `--bk-in-wash` | `rgba(94,156,111,.14)` | success pill/wash |
| `--bk-pending` | `#E5A13C` | pending / awaiting you |
| `--bk-pending-wash` | `rgba(229,161,60,.12)` | |
| `--bk-fail` | `#E5484D` | failed, destructive confirm |
| `--bk-fail-wash` | `rgba(229,72,77,.10)` | |
| `--bk-disabled-bg` | `#1A1D23` | disabled primary bg (never accent at 50%) |
| `--bk-disabled-ink` | `#6B7280` | |

**Money states** (one mapping, in `ui/money.ts`, used by every row and pill):
- `in` (received, refund, yield, payout to me): amount `+1,250.00` in `--bk-in`.
- `out` (sent, card purchase, fee): amount `-25.50` in `--bk-ink`. Out is not red.
- `pending` (submitted, processing, pending_settlement, executing, awaiting approval): amount in `--bk-ink-2` + `Pending` pill.
- `failed` (failed, rejected, reversed): amount struck through `--bk-ink-3` + `Failed` pill.
- `held` (escrow funded, pledged collateral, stream unsettled): amount `--bk-ink` + `Held` pill in neutral.
- `done` (confirmed, completed, paid, claimed, executed, active): **no pill**. The time is the status.

### Type

Faces: Geist (UI, 400/500/600; add 700 is NOT needed), Geist with `font-feature-settings: "tnum" 1, "ss01" 1` for every number, JetBrains Mono only for addresses/IDs, Newsreader 500 for the two display uses above (self-host the woff2 from `showcase/src/fonts/` into `terminal/public/fonts/`, `font-display: swap`, subset Latin).

| Role | Size / line / weight / tracking |
|---|---|
| `hero` balance | 44/48, 500, -0.03em (cream integer, `ink-3` 24px decimals) |
| `amount-lg` (amount input, sheet total) | 36/40, 500, -0.02em |
| `amount-md` (account card, detail header) | 22/28, 500, -0.01em |
| `title` (screen title, Newsreader on home only) | 22/28, 500, -0.02em |
| `section` | 13/18, 600, 0 (sentence case, `ink-2`, no uppercase) |
| `body` | 15/22, 400 |
| `row-primary` | 15/20, 500 |
| `row-meta` | 13/18, 400, `ink-2` |
| `amount-row` | 15/20, 500, tnum |
| `label` (field) | 13/18, 500, `ink-2` |
| `micro` (pill, hint) | 12/16, 500 |

Amount rules (implemented once in `AmountDisplay`):
- **Display precision** = currency display decimals: fiat and USD/EUR stablecoins 2, BTC 8, ETH 6 max, everything else 4 max, trailing zeros trimmed beyond 2. Full precision only on the detail screen, behind tap-to-reveal, and in the confirm sheet when the amount is not exact at 2dp (show `~25.49` with "exact 25.488000" under it).
- Decimals render at 0.55x size in `ink-3` for `hero`, same size `ink-2` everywhere else.
- Currency: fiat-pegged assets show the symbol prefix (`$1,250.00`) with the token as meta (`USDC on Base`); non-pegged show the code suffix (`0.0412 ETH`). Never `USD 14,814.814746`.
- Sign: explicit `+` for in, `-` (U+2212 minus) for out, in lists only. Hero and inputs are unsigned.
- Chain names are proper nouns from a single map (`base` -> `Base`, `tempo` -> `Tempo`, `ethereum` -> `Ethereum`). Never a raw slug.

### Spacing, radii, elevation

- Spacing scale (px): 4, 8, 12, 16, 20, 24, 32, 48. Screen gutter 16 (20 at >=400px). Section gap 32. Row height 60 (two-line) / 48 (one-line). Touch target min 44.
- Radii, one documented rule: **controls 12** (buttons, inputs, segments, keys), **surfaces 20** (balance hero, sheet top corners, QR block), **pills 6** (square-ish flags, not capsules), **avatars 12** (rounded square, not circle).
- Elevation: flat by default. Exactly two levels: `raised` = `--bk-raised` + 1px `--bk-line-strong` top highlight; `overlay` = sheet, `0 -12px 40px rgba(0,0,0,.5)` + scrim `rgba(5,6,8,.72)`. Lists sit directly on canvas separated by `--bk-line` hairlines inset 16px from the left.

### Motion

| Token | Duration | Easing | Use |
|---|---|---|---|
| `tap` | 90ms | `cubic-bezier(.3,0,.2,1)` | press scale .97 |
| `fast` | 160ms | `cubic-bezier(.2,0,0,1)` | segment indicator, pill swap, toast in |
| `sheet-in` | 280ms | `cubic-bezier(.16,1,.3,1)` | sheet translateY 100% -> 0 |
| `sheet-out` | 200ms | `cubic-bezier(.4,0,1,1)` | |
| `count` | 420ms | `cubic-bezier(.16,1,.3,1)` | balance change roll (digits translateY, never re-layout) |
| `shimmer` | 1400ms | linear, infinite | skeleton |

`prefers-reduced-motion`: all of the above become opacity-only 120ms; no count roll, no shimmer (static `--bk-sunk` blocks).

### Primitives (`terminal/src/components/bank/ui/`)

Each is one file, exported from `ui/index.ts`. Anatomy and states are binding.

- **AmountDisplay** `{ minor, decimals, asset, chain?, size: 'hero'|'lg'|'md'|'row', direction?: 'in'|'out', state?: MoneyState, exact?: boolean }`. Renders sign, symbol, integer, decimals per rules above. `aria-label` reads the full value ("plus 1,250 US dollars 00 cents, USDC on Base"). States: normal, pending (ink-2), failed (strike), hidden (`••••` when the user toggles balance privacy; toggle persisted).
- **AmountInput** (amount-first entry). Anatomy top-down: account chip (`From Main · $1,234.56`, tap opens account sheet) / big centred-left `amount-lg` value with caret and currency / helper line (`Max $1,234.56` link, or fee/receive preview, or error in `--bk-fail`) / **Keypad** (3x4, keys 56px tall, `--bk-sunk`, digits 24px tnum, `.` and backspace; long-press backspace clears). The OS keyboard is never opened for amounts inside Telegram; on desktop the input accepts typing. States: empty (`0` in ink-3), typing, over-balance (value turns `--bk-fail`, helper "More than you have in Main"), over-decimals (key disabled with selection haptic refused), disabled.
- **BalanceHero** (AccountCard). Anatomy: `raised` surface radius 20, padding 20. Line 1 `section` label ("Total in US dollars" or account name). Line 2 `hero` AmountDisplay. Line 3 meta: `+$12.40 earned this month` in leaf when earn is active, else number of accounts. Tap the number toggles hidden. Multi-currency: one hero per currency, horizontally paged with a 2-dot indicator only if >1 currency (never summed across currencies; keep the existing "never added together" rule as a footnote on tap). Loading: skeleton bar 180x44. Error: hero shows `--` and inline "Couldn't load balances. Retry".
- **ActionRow**. Four round-square 56px buttons, label below (13/500). Fixed set on home: Send, Receive, Convert, More. Icon 24px stroke 1.75 (Phosphor Regular). Only these four. States: pressed scale, disabled (no accounts yet: Receive stays enabled, others dim to ink-3).
- **ListRow / TransactionRow**. 60px. Left: 40px rounded-square avatar (counterparty initial on `--bk-sunk`, or 20px icon for system rows like Card, Earn, Fee). Middle: primary (counterparty or human title: "To @mika", "Card at Figma", "Yield from Steakhouse Prime") + meta ("2:56 PM · Base" or "Pending approval"). Right: `amount-row` AmountDisplay with direction + optional StatusPill under it (only non-done states). Chevron only if it navigates and there is no amount. Divider hairline inset 68px. Pressed: `--bk-accent-wash` full-bleed. Grouping: `DateHeader` sticky ("Today", "Yesterday", "Wed 26 Nov", then "November 2026").
- **Sheet**. Bottom sheet, radius 20 top, grabber 36x4 `--bk-line-strong`, title 17/600 left-aligned, no close glyph (drag down, scrim tap, or Telegram BackButton closes; when `dismissible=false` the grabber hides). Max 88dvh, internal scroll, content padded `max(24px, safe-area-bottom)`. Focus trap + return (keep current behaviour). Variants: `confirm` (see flow), `picker` (list of ListRows), `info`.
- **ConfirmSheet** (built on Sheet). Anatomy: hero line "You send" + `amount-lg` / recipient block (avatar + name + handle or shortened address `0x1234…5678` mono, tap to expand full) / `ReviewRow`s: Fee, They get, Arrives, Network / optional warning band (`--bk-pending-wash`) / primary action is Telegram MainButton "Send $25.50" (in-page button fallback outside Telegram) / secondary "Edit" text button. Destructive variant: MainButton colour `--bk-fail`, label states the consequence ("Cancel card ending 4242").
- **ResultView**. Full-screen within the shell after a money action: 64px state mark (leaf check / pending clock / fail cross, drawn not emoji), `amount-lg`, one sentence ("Sent to @mika. Arrives in about 10 seconds."), TransferTracker progress for pending, actions: "Done" (MainButton) + "Share receipt" / "View details" text buttons. Success haptic only when the server says done.
- **StatusPill** `{ state }`. Height 20, radius 6, 12/500, wash bg + ink colour from the state. Labels are a fixed human map: Pending, Needs approval, Failed, Held, Frozen, Overdue, Draft, Scheduled, Partly paid, Expired, Paused. Never rendered for done states. Never a raw enum: unknown status -> neutral "Processing" + console warn in dev.
- **EmptyState** `{ title, body, action? }`. Left-aligned, no card. 20px icon in ink-3, title 15/600, body 13 ink-2 (one sentence saying what will appear and how), one text-button action in accent. Lives where the list would be.
- **Skeleton**. Shape-matched: `SkeletonRow` (avatar block + 2 bars + right bar), `SkeletonHero`, `SkeletonField`. Shimmer per motion table. Never a full-width grey slab.
- **ErrorState** `{ error, onRetry, what }`. Inline, left-aligned, no card: fail icon 16px + sentence built from `what` ("Couldn't load your cards.") + cause from a mapped table ("Suwappu Bank is not responding. Your money is safe." for 5xx/network; "This needs Telegram. Open it from the Suwappu bot." for auth; "This feature isn't on for your account yet." for not-available) + "Try again" text button. The raw error string goes to `console` and PostHog only.
- **Stepper** (multi-step flows: payroll run, KYC, org setup, open credit line). Top: "Step 2 of 4" 12px + 2px progress bar in accent. One step per screen; Telegram BackButton goes back a step.
- **RecipientPicker**. Search field at top ("Name, @username, phone or 0x address") that auto-detects the type (replaces the Username/Address/Claim tabs). Below: Recent (ListRows with avatars), Contacts from payees, and a final row "Send as a claim link" (explains: "Anyone who has the link can claim it. Locking it to a recipient only holds when the link is bound to a verified Telegram account (an existing Suwappu user); a link bound only to a @username can be claimed by whoever holds that username later, so say so on the result screen."). Address input shows checksum/ENS resolution and the CheapestChainHint inline.
- **QRBlock**. Cream `--bk-cream` 20px-radius square, QR in `#0A0B0F` at 232px, 16px quiet zone, small persimmon mark centred (PersimmonLogo `seal`, 40px, with 6px cream knockout). Under it: address in mono split into 4-char groups, "Copy" and "Share" buttons, and the network line ("Only send USDC on Base to this address").
- **Segmented**. For 2-4 sibling views on one screen. Track `--bk-sunk` radius 12 height 36, active segment `--bk-raised` with ink text (not persimmon fill), indicator slides `fast`. Over 4 options or horizontally scrolling: use **TabBar** instead (text tabs 15/500, active ink + 2px accent underline, inactive ink-2), never pills.
- **Button**. `primary` (accent bg, on-accent ink, 52px, radius 12, full width in flows), `secondary` (`--bk-raised` + line-strong border, ink), `text` (accent ink, no bg, 44px hit area), `destructive` (text button in `--bk-fail`; becomes filled fail only inside a confirm sheet). Disabled: `--bk-disabled-bg` / `--bk-disabled-ink`, never opacity. Loading: label stays, 16px spinner replaces trailing space, button keeps width. One primary per screen, and inside Telegram the primary is the MainButton.
- **Toast**. Top-anchored under the safe area, `--bk-raised`, 13/500, 2.4s, max one. Only for transient confirmations of non-money actions ("Copied", "Rules saved"). Money results use ResultView, never toast.
- **Haptics** (wrap `lib/telegramHaptics.ts`): `selection` on segment/keypad/picker change; `light impact` on primary press; `success` only on server-confirmed completion; `error` on failure result; `warning` when opening a destructive confirm.
- **Telegram chrome** (`ui/useTelegramChrome.ts`): `BackButton.show()` on every bank route except home, wired to router back / sheet close / previous step; `MainButton` driven by a hook `useMainButton({ text, enabled, loading, color, onClick })` that falls back to a sticky in-page Button when `window.Telegram?.WebApp` is absent. `setHeaderColor('#0A0B0F')`, `setBackgroundColor('#0A0B0F')`, `enableClosingConfirmation()` while a form has unsent input. The in-app header loses its `←` and "Terminal" link inside Telegram; outside Telegram it keeps a 44px back icon and moves "Terminal" into More.
- **Safe area and keyboard**: shell uses `env(safe-area-inset-*)` plus Telegram `contentSafeAreaInset` CSS vars when present (`--tg-content-safe-area-inset-top`). Text inputs (memo, handle) scroll into view on focus with 24px clearance; sheets lift with `visualViewport` height. Amount entry uses the in-app keypad so the OS keyboard never covers the MainButton.

---

## d. Information architecture

**Bank home, top to bottom:**
1. Greeting line, Newsreader 22: "Good evening, Mika" (first name from initData). Right: 40px avatar button -> Settings.
2. BalanceHero (per currency, paged).
3. ActionRow: Send, Receive, Convert, More.
4. **Needs you** (only if non-empty, max 3 rows then "See all"): approvals waiting, invoices due to me overdue, bills due, card declined in last 24h, credit line health below safe, payroll draft ready, claim links expiring. Each a ListRow with a pending pill and a direct action. This replaces `NeedsAttention` and absorbs the cross-feature "inbox" job.
5. Accounts: compact ListRows (account name, "USDC on Base", balance at 2dp). "Open account" text button in the section header.
6. Activity: last 8 TransactionRows grouped by date, "See all" -> Activity screen (AccountDetail statement merged, filterable by account).

**Navigation model: hub + More sheet, no tab bar.** A bottom tab bar fights Telegram's MainButton for the same 56px, so the home is the hub. "More" opens a `picker` Sheet with grouped ListRows (icon, title, one-line meta with live data where cheap):
- **Move money**: Send, Receive, Convert, Add money, Cash out
- **Grow**: Earn ("4.1% on Savings"), Borrow ("1 line · healthy")
- **Spend**: Cards ("2 active")
- **Get paid**: Invoices and links, Escrow, Streams (three entries that deep-link to Payments' segments)
- **Business**: Payroll, Business, Agent payments
- **Account**: Privacy, Developers, Settings, Open Terminal

All 14 areas + Terminal exit are one tap from More, two from home. The same list renders as the More screen at `/bank/more` for deep links. Secondary areas keep their own internal navigation via Segmented/TabBar.

**Money-moving flow pattern (mandatory for Send, Convert, Add money, Cash out, Earn deposit/withdraw, Borrow/Repay/Collateral, Pay invoice, Payroll run, Bill pay, Escrow fund/release, Stream start/advance, Card cap changes are not money moves):**
1. **Enter**: one screen. Recipient (RecipientPicker) if needed, then AmountInput with keypad. MainButton "Review" enabled only when valid. Quote fetches debounce 400ms; fee/receive preview appears in the helper line.
2. **Review**: ConfirmSheet. Every number the user will be charged appears here, in the units they think in. Warnings (high fee, first-time recipient, cross-currency rate) appear as a band above the action.
3. **Confirm**: MainButton with amount in label ("Send $25.50"). Shows loading in place; sheet not dismissible while submitting. Idempotency key unchanged (keep `useIdempotencyKey`).
4. **Result**: ResultView. Pending -> live TransferTracker; Done -> success haptic; Failed -> plain cause + "Try again" which returns to Enter with values intact.

---

## e. Per-screen spec

Common to all: screen title in the shell header (15/600) when not home; first block is the screen's key number; lists on canvas with hairlines; loading = shape skeletons; error = ErrorState with a `what`; empty = EmptyState with real sentence.

**Home** (`BankHome.tsx`): as section d. Copy: "Open account" sheet title "Open an account", fields "Currency" and "Type" (Spending / Savings) with one line each explaining. Empty (no accounts): hero replaced by EmptyState "Your bank starts with one account. Open a US dollar account to receive money from anyone on Telegram." + primary "Open account". Error: hero `--` + ErrorState "Couldn't load your balances."

**Account detail** (`AccountDetail.tsx`): header BalanceHero for that account (md, with full precision tap), meta "USDC on Base · Spending". Actions: Send, Receive, Statement (export). Address row with copy. Then Activity grouped by date with infinite scroll on the existing cursor. Copy: never "balanceMinor". Note: this route crashed on the review fixture (`reading 'replace'`); builder must confirm against a real `account` shape and guard optional fields.

**Send** (`Send.tsx`): Enter = RecipientPicker -> AmountInput with From chip. The three tabs disappear: type detection handles username / phone / address; claim link is the last picker row. Review = ConfirmSheet (existing rows). Result = ResultView; for claim links the result shows the link with "Copy link" and "Share to chat" (Telegram `switchInlineQuery` / share URL) and "Expires in 7 days". "Sent and received" history moves to Activity filtered by remittance, with a "Recent" row strip in the picker. Empty history: no section at all. Copy: placeholder "Name, @username, phone or address"; error "That username isn't on Suwappu yet. Send a claim link instead?" with action.

**Claim** (`Send.tsx` Claim, `/bank/claim`): centred-left composition: sender avatar + "Mika sent you" / `amount-lg` / "Claim into" account chip / MainButton "Claim $25.00". States: already claimed ("This was claimed on 26 Nov."), expired ("This link expired. Ask Mika to send it again."), bound to another user ("This link is for @someone. Open it from that Telegram account."), loading skeleton of the same shape. Never show the query key error seen in review.

**Receive** (new route `/bank/receive`, reuses existing account data and `QRCodeSVG`): account chip / QRBlock / "Your Suwappu handle: @mika" (copy) / "Request an amount" text button -> creates a payment link (Payments invoice). Bank deposit details live under Add money, linked here: "Receiving from a bank? Get account details".

**Convert** (`Convert.tsx`): two stacked amount fields with a swap handle between them (From account chip + AmountInput; To account chip + computed amount in ink-2 until quoted). Rate line under: "1 USDC = 0.9412 EUR · updated 3s ago". Review/Confirm/Result per pattern. Copy: button "Review", never "Get quote".

**Earn** (`Earn.tsx`): preselect the user's first eligible account (no "Choose an account" dead end). Top: total earning (AmountDisplay md) + "+$4.12 earned so far" leaf + blended APY. Segmented: Vaults / My positions / Auto-sweep. Vault row: name, curator meta "Steakhouse · Base", right side APY 17/600 + "net of 10% fee" micro. Deposit/withdraw = money flow. Auto-sweep: one explanatory sentence + toggles. Empty positions: "Nothing earning yet. Money in a vault earns the rate shown, paid by borrowers. It can go down." Risk copy stays honest; never "guaranteed".

**Borrow** (`Credit.tsx`, `CreditExtra.tsx`): TabBar: My lines / Markets / Credit score / Invoices. Line = raised block: "You owe" `amount-md` (2dp) / health meter (horizontal bar, safe = leaf, warning = pending, danger = fail, with the liquidation price "Collateral sold if ETH falls below $1,820.55") / three actions as a Segmented-styled button group (Borrow more, Repay, Collateral), only one line expanded at a time, others collapsed rows. Events list as TransactionRows with human titles ("Borrowed", "Repaid", "Health warning"). Replace `warn` / `ok` pills with "Watch" / nothing. Score: big number + tier word + "What moves it" list.

**Add money / Cash out** (`Ramps.tsx`): split into two entry points (both reachable from More and Receive). Add money: Segmented "From a bank" / "From crypto". Bank: virtual account details as a copyable ReviewRow block per currency ("Account number", "Routing", "Bank", "Reference"), not cards titled "USD deposits / bank / X". KYC status as a Stepper banner when not approved ("Verify your identity to get bank details. Takes about 3 minutes."). Cash out: money flow with "To" picker of linked banks (ListRows "Chase ····1234"). Bank transfers history = TransactionRows ("To Chase ····1234", pending pill only when not complete). "Verification", "Banks", "Rails" move to a "Bank settings" row at the bottom (Rails becomes "Supported currencies" info list).

**Cards** (`Cards.tsx`, `IssueCard.tsx`, `RevealCard.tsx`): card carousel at top (85% width card faces, horizontal snap): card face is a 1.586:1 surface, `--bk-raised` with a persimmon stem motif (PersimmonStemMotif, 10% opacity) bottom-right, label, `•••• 4242`, expiry; frozen = desaturated + "Frozen" pill. Under it: Available today `amount-md`, then action row Freeze / Details / Limits / More (cancel lives in More, confirm destructive). TabBar: Activity / Controls. Controls are grouped ListRows that open focused sheets: "Spending caps" (per purchase, per day; AmountInput), "Active dates" (from/until with native date pickers styled as fields), "Where it works" (allowed / blocked merchants as tokens with add field; country tokens with flag + name; categories as named chips "Gambling", "Direct marketing" mapped from MCC, raw code as meta), "Test a purchase" (the dry-run, result as a plain sentence "This would be declined: Gambling is blocked"). Activity: TransactionRows with merchant, declines show Failed pill + reason. Empty: "No cards yet. Issue a virtual card that spends from Main. You set the limits." + primary "Issue a card".

**Payments** (`Payments.tsx`, `EscrowDetail.tsx`, `StreamsPanel.tsx`): title "Get paid". Segmented: Invoices / Escrow / Streams. Invoices: Segmented-in-text toggle "Owed to me / I owe"; top summary "Outstanding $1,250.00 across 4". Rows: title (memo or reference, never "m"), meta "Due 15 Dec · Partly paid", right amount + pill. Row tap -> detail sheet with Share link, Copy, QR, Void (destructive in sheet). No per-row buttons. Primary MainButton "New payment link". Escrow: rows "Held for Logo design" with Held pill, detail = release/refund timeline. Streams: row shows rate "$1.00 per day" + accrued counter; detail has Advance / Pause. Empty: "No invoices yet. Create a link, share it in any chat, and get paid in USDC on any network."

**Payroll** (`Payroll.tsx`, `PayrollExtra.tsx`): TabBar Runs / People / Schedules / My pay. Runs: rows "November payroll" (label), meta "15 people · Base", right total + pill (Draft / Needs approval / Scheduled; executed shows date only). Run detail: total hero, funding line ("Paid from Operating · $9,000.00 available"), people list, MainButton "Approve and pay $1,000.00" (or "Request approval"). New run = Stepper (Who / Amounts / Review). People: ListRows with name, method meta "USDC on Base", status only if not active.

**Business** (`Business.tsx`, `BusinessExtra.tsx`): org switcher as a header chip ("Acme Studio · Owner", tap -> picker sheet) not a native select. TabBar: Treasury / Send / Approvals / Members / Bills / Vendors / Policies / Card budgets. Treasury: total hero in reporting currency (2dp) + runway sentence "About 120 days of runway at $1,000 a day" + holdings grouped by asset with network breakdown collapsed ("USDC $1,240.00 across 3 networks"), not 14 identical rows. FX exposure as rows with amount and share bar. Approvals: rows with requester, action in words ("Payroll run $1,000.00"), "1 of 2 approvals", Approve/Decline in detail sheet only.

**Agent payments** (`Agents.tsx`): title "Agent payments". One-line explainer at top: "Let AI agents pay for services from an account, within limits you set." TabBar Mandates / My resources / Directory. Mandate row: account + "Can pay api.example.com and 1 more", assets meta, expiry; Revoke in detail sheet. Resources: title, price "$0.01 per call". Empty: explain what a mandate is in one sentence + "Create mandate".

**Privacy** (`Privacy.tsx`): lead with the outcome, not the mechanism: "Receive privately" section first (your private address, derive one-time address), then "Find private payments" (scan on device, default), then the server-scan fallback collapsed behind "Scan can't run here?" with the existing warning kept verbatim-strong in a pending-wash band. Key fields use mono, masked by default with reveal. Key generation result in a sheet with "I saved these" confirm. Compliance export as a row at the bottom.

**Developers** (`Developers.tsx`): plain sections as grouped rows: Payment address (handle, institution, domain, accounts to advertise as a checklist with account name + "USDC on Base"), Compliance (KYC level as segmented, travel rule and sanctions as toggles, jurisdictions as tokens), API keys (one sentence + "Open API docs" text link). Platform/Customers/Usage blocks: when the org has no platform config, show EmptyState "Platform features are off for this organization." instead of three red error boxes.

**Bank settings** (`BankSettings.tsx`): grouped list: Default account, Profile (segment), Hide balances toggle, Notifications, Language. Each a row opening a picker sheet. "Clear profile" becomes a destructive text row at the bottom.

**Public pay page** (`PayInvoice.tsx`, `/pay/:slug`): the only screen non-users see; it carries the brand. Top: Persimmon mark + issuer name (Newsreader 22) + "requests". Hero: "Still due" `amount-lg` with "of $1,500.00 · $250.00 paid" meta and a partial progress bar. Due date + network line. Line items collapsed after 3 ("+9 more items"). Pay options as two clear blocks: "Pay with Suwappu" (MainButton inside Telegram; outside, "Open in Telegram" button) and "Pay from any wallet" (QRBlock + address + exact amount copy). Partial case keeps the current honest explanation but as a pending band with the action "Pay the rest from Suwappu". Paid: leaf check + "Paid on 26 Nov". Void/expired: "This link was cancelled by the issuer."
**API contract (binding):** for void and paid invoices the public API now returns `paymentRequest: null`, `walletCheckout: 'unavailable'` and `amountDueMinor: "0"`. `PayInvoice.tsx` must render the full invoice (issuer, amounts, line items, status) with no payment request: no QRBlock, no wallet address, no "Pay" actions, hero switches from "Still due" to the terminal state ("Paid $1,500.00" in leaf, or "Cancelled" with the original amount struck in ink-3). Never dereference `paymentRequest` without a null guard; drive the pay options purely off `walletCheckout !== 'unavailable' && amountDueMinor !== "0"`. Footer micro: "Payments settle in USDC on Base. Suwappu never holds this invoice's funds." (only if true for the flow; verify with code before shipping copy).

**Outside Telegram** (`BankShell.tsx` NeedsTelegram): Persimmon mark, "Suwappu Bank lives in Telegram", one sentence, primary "Open in Telegram", secondary "Back to Terminal".

Copy bans everywhere: "Something went wrong", "Oops", "minor", "upstream", "mandate" without explanation on first use, raw chain slugs, raw status enums, `toLocaleString()` dates, exclamation marks, em-dashes in UI strings.

---

## f. Anti-patterns banned

| Banned | Replacement |
|---|---|
| Bordered card around every section; cards inside cards | Sections on canvas separated by 32px + `section` label; one `raised` surface per screen max |
| Tile grid of features on home | 4-button ActionRow + More sheet grouped list |
| Pill tabs for everything | Segmented (2-4 siblings), TabBar (5+), chips only for filter tokens |
| Status pill on default states | No pill for done; pill only for pending / failed / held / attention |
| Per-row action buttons, repeated red | Row tap -> detail sheet; destructive action once, inside a confirm |
| Full-precision decimals in lists | AmountDisplay display precision; exact on demand |
| Unicode glyphs / emoji as icons | Phosphor Regular 24px / 20px, stroke 1.75 equivalent, one set |
| Native `<select>` for accounts | Account chip + picker sheet showing balances |
| Disabled = 50% opacity accent | `--bk-disabled-bg` / `--bk-disabled-ink` |
| Centred empty-state card | Left-aligned EmptyState in place of the list, with a sentence and one action |
| Server error strings in UI | ErrorState cause table |
| Drawn back arrow + exit link in Telegram | Telegram BackButton; Terminal exit inside More |
| Primary button mid-page | Telegram MainButton (sticky fallback outside Telegram) |
| Red for outgoing money | Out is ink; red only for failure/destruction |
| Gradient text, glow, glassmorphism, coloured shadows | Flat surfaces, one overlay shadow |
| Centred everything | Left-aligned text column; only the keypad and QR are centred |
| Uppercase tracked labels | Sentence-case 13/600 `ink-2` section labels |
| `toLocaleString()` timestamps | Date group headers + `2:56 PM` row times |

Executable floor (builders add to the gallery check, not tests): every screen at 360x640 has no horizontal overflow, MainButton or primary reachable, no text under 12px, no rendered string matching `/_|minor|upstream|undefined|\[\"bank/`, and ink-on-surface contrast >= 4.5:1 for all text under 18px.

---

## g. Build split (after the foundation lands)

Foundation (this task, step 4): `terminal/src/components/bank/ui/*` only, plus a local-only gallery route. Packages below each own a disjoint set of files and import from `components/bank/ui`. Shared files (`BankUI.tsx`, `Amount.tsx`, `ConfirmSheet.tsx`, `MoneyAction.tsx`) are owned by WP1 only; others must not edit them.

- **WP1 Shell, home, navigation, shared adapters** (also owns `terminal/package.json` + `bun.lock`: add `@phosphor-icons/react` and swap `ui/Icon.tsx` internals to it; until then `ui/Icon.tsx` ships a small inline set with the same names): `components/bank/BankShell.tsx`, `components/bank/BankUI.tsx` (re-export/alias old names onto ui primitives so unported screens degrade gracefully), `components/bank/Amount.tsx`, `components/bank/ConfirmSheet.tsx`, `components/bank/MoneyAction.tsx`, `components/bank/TransferTracker.tsx`, `components/bank/TransferLine.tsx`, `routes/bank/index.tsx` (add `/bank/more`, `/bank/receive`, `/bank/activity`), `routes/bank/BankHome.tsx`, `routes/bank/AccountDetail.tsx`, new `routes/bank/More.tsx`, new `routes/bank/Activity.tsx`, `routes/bank/BankSettings.tsx`.
- **WP2 Move money**: `routes/bank/Send.tsx` (Send + Claim), new `routes/bank/Receive.tsx`, `routes/bank/Convert.tsx`, `components/bank/AccountSelect.tsx`, `components/bank/CheapestChainHint.tsx`.
- **WP3 Bank rails + public pay**: `routes/bank/Ramps.tsx`, `routes/bank/PayInvoice.tsx`.
- **WP4 Grow + spend**: `routes/bank/Earn.tsx`, `routes/bank/Credit.tsx`, `components/bank/CreditExtra.tsx`, `routes/bank/Cards.tsx`, `components/bank/IssueCard.tsx`, `components/bank/RevealCard.tsx`.
- **WP5 Get paid**: `routes/bank/Payments.tsx`, `components/bank/EscrowDetail.tsx`, `components/bank/StreamsPanel.tsx`.
- **WP6 Business, agents, privacy, developers**: `routes/bank/Payroll.tsx`, `routes/bank/PayrollExtra.tsx`, `routes/bank/Business.tsx`, `routes/bank/BusinessExtra.tsx`, `routes/bank/Agents.tsx`, `routes/bank/Privacy.tsx`, `routes/bank/Developers.tsx`.

Order: WP1 lands first only for `routes/bank/index.tsx` route additions and the `BankUI` alias layer (half a day), then WP2-WP6 run in parallel. Each package ends with the shoot harness at 390 and 360, a contact sheet, and art-director review before merge. Hooks (`hooks/bank/*`) and `lib/bank*.ts` are read-only for all packages; a needed data change is raised, not made.

---

## Foundation status (built)

`terminal/src/components/bank/ui/` (new files only; no screen touched, no dependency added): `tokens.css`, `money.ts` (state map, human status labels, chain names, display precision, date grouping), `Icon.tsx` (interim inline set), `AmountDisplay`, `AmountInput` + `Keypad`, `BalanceHero` + `ActionRow`, `ListRow` / `TransactionRow` / `DateHeader` / `Section`, `Sheet` / `ConfirmSheet` / `ReviewRow`, `StatusPill`, `States` (Skeleton*, EmptyState, ErrorState + `errorCause`), `Controls` (Segmented, TabBar, Stepper, Field, `inputClass`, Toast), `Button`, `Flow` (ResultView, RecipientPicker, QRBlock, StickyAction), `telegram.ts` (useMainButton, useBackButton, useTelegramCanvas, useClosingConfirmation). Barrel: `ui/index.ts` (imports `tokens.css`; wrap the shell root in `className="bk"`).

Gallery (dev only, not in the production build): `bun run dev` then open `/src/components/bank/ui/gallery.html?v=home|send|confirm|result|receive|picker|states`. `bun run build` passes; `tsc` reports no errors in `ui/`.
