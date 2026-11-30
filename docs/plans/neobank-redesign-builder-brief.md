# Bank redesign — builder brief (WP2–WP6)

The owner called the shipped bank UI "generic and vibe coded". An art director wrote the spec
and WP1 rebuilt the shell, home and shared layer. You are rebuilding ONE work package of screens
in `terminal/` (React + Vite, the live Telegram Mini App) to that spec.

## Read first (once, targeted)
1. `docs/plans/neobank-design-direction.md` — whole spec: direction, system, IA, flow pattern,
   the per-screen spec for YOUR screens, banned anti-patterns.
2. `docs/plans/neobank-redesign-wp1-status.md` — the adapter/primitive API and import examples.
3. `terminal/src/components/bank/ui/index.ts` and the primitives you use; `ui/Gallery.tsx` and
   `routes/bank/BankHome.tsx` are the reference compositions.
4. Look at the target renders: `<scratch>/design/sheets/after-a.png` and `<scratch>/design/wp1/390-full_bank-0.png`
   where `<scratch>` = `/tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad`.

## Rules
- Only edit the files of your work package (plus NEW files next to them). Other packages are
  being edited by other builders at the same time. Read-only for you: `hooks/bank/*`, `lib/bank*.ts`,
  `components/bank/ui/*`, the WP1 adapters (`BankUI`, `Amount`, `ConfirmSheet`, `MoneyAction`),
  `routes/bank/index.tsx`, `package.json`. If you need a change there, write it under
  "Requests" in your status file instead of making it.
- Presentation + interaction only. Do NOT change which API calls are made, request bodies,
  idempotency-key handling, auth, or validation rules. Every feature and action that exists on
  the screen today must still be reachable — no scope cuts. If the spec and an existing feature
  conflict, keep the feature and note it.
- Every money-moving action uses the shared flow: enter → review sheet → confirm → result
  (`MoneyAction` / `ConfirmSheet`). Destructive actions (void, revoke, freeze, cancel) get a
  confirm sheet and live in a row's detail/overflow, not as a red button on every row.
- Amounts: `AmountDisplay` / `ui/money.ts`. 2 decimals for display, full precision only in a
  detail row. Never show base units, "minor", raw enum codes, raw error strings, ids as titles.
  Errors go through `humanError`. Status pills only for non-default states.
- Every list/screen has designed loading (skeleton), empty (what this is + one action) and
  error (what happened + retry) states. Provider-not-configured (ramps, cards) gets a real
  "not available yet" state, not an error dump.
- Telegram BackButton / MainButton + haptics via `ui/telegram.ts`; safe areas; inputs must stay
  visible above the keyboard; tap targets ≥ 44px; works at 360×640.
- `bun` only (never npm/npx/tsc directly). No tests. No commits. No deploys.

## Verify (required)
- `cd terminal && bun run build` passes (if it fails only in another package's file, say so and
  re-run later; do not fix their files).
- Render your screens with the fixture harness at `<scratch>/design/harness/` (Playwright is
  pre-installed; `chromium.launch()` with no options) at 390×844 and 360×640, deviceScaleFactor 2,
  with data, empty, loading and error states, and each step of each money flow.
  Save to `<scratch>/design/<your-wp>/`. LOOK at every screenshot and fix what is off
  (overflow, truncation, misaligned numerals, cramped rows, low contrast, leftover old cards).
- Write `docs/plans/neobank-redesign-<your-wp>-status.md` EARLY and keep it current:
  done / remaining / requests / deviations from spec.

## Final reply (≤200 words)
Files changed; build result; what you looked at; deviations; requests; what is unfinished.
If you are near your turn limit, stop with the build green and the status file accurate.
