# Neobank redesign: WP1 status

Spec: `docs/plans/neobank-design-direction.md`. WP1 (shell, home, nav, shared adapters) is code-complete. `bun run build` passes and `bun x tsc --noEmit` reports no errors in `components/bank`, `routes/bank`, `layout/Header`. Rendered at 390x844 and 360x640 against fixtures; shots in `scratchpad/design/wp1/`.

## Done
- `@phosphor-icons/react` added; `ui/Icon.tsx` is Phosphor Regular (old names kept, new: bank, borrow, invoice, people, business, agent, privacy, code, settings, terminal, activity, addMoney, cashOut, eye, eyeOff, user, download, lock, down).
- `ui/telegram.ts`: BackButton and MainButton are stacks (a sheet over a page no longer hides the page's button when it closes).
- `ui/BalanceHero.tsx`: figure scales to fit, never ellipsized. `useHideBalances()` is the shared persisted toggle.
- `ui/Sheet.tsx` ConfirmSheet: `editLabel` prop. `ui/States.tsx`: a plain 503 reads "not responding", not "not switched on".
- `ui/tokens.css`: Newsreader @font-face (`public/fonts/`); `.bk` remaps `--terminal-c-*` so un-migrated `terminal-*` classes match the bank palette.
- `BankShell` (`.bk`, BackButton, title-only header in Telegram, 44px back outside, `home`/`bare` props, safe-area `SAFE_TOP`, new signed-out screen).
- Adapters re-implemented on `ui/`: `BankUI`, `Amount`, `ConfirmSheet`, `MoneyAction` (review sheet then full-screen ResultView, live transfer outcome), `TransferTracker`, `TransferLine`. Send, Cards, Payments verified rendering through them.
- New: `routes/bank/{More,Activity,ReceivePlaceholder}.tsx`, `components/bank/{humanError.ts,activity.tsx}`; rewritten `BankHome`, `AccountDetail` (crash fixed: reconcile and statement shapes guarded), `BankSettings`; routes `/bank/more`, `/bank/activity`, `/bank/receive` added; Header Bank entry restyled (icon, accent, 44px min width).

## Not done / deviations
- `/bank/receive` is a placeholder (QR of the first account). WP2: create `routes/bank/Receive.tsx`, then swap the import in `routes/bank/index.tsx`.
- Open account has no Spending/Savings type (API call unchanged, kind stays `checking`). Settings has no Default account / Notifications / Language (no backing data).
- "Needs you" only shows ops alerts (the one existing source); approvals, overdue invoices, declined cards need new calls.
- More lists Payments as one row (Payments has no deep-link tabs yet). Home More is a screen, not a sheet.
- Activity titles are derived from transfer type and account ids (no counterparty names in the API). Activity paging bumps `limit`; the transfers hook has no cursor.
- Not exercised: Telegram MainButton on a real device (harness stubs it), Receive/Convert flows end to end.

## Adapter API for WP2-6
```tsx
// Screens: shell + legacy-compatible helpers (new look automatically)
import { BankPage, QueryState, Empty, ErrorBox, Btn, Row, Chip, Field, Input, Tabs, Sheet } from '@/components/bank/BankUI' // Select no longer exists: use AccountSelect / ChoiceSelect
<BankPage title="Cards" flush>   {/* flush = no gutter, so ui ListRow/Section run edge to edge. Omit it for legacy padded content */}
import { Money } from '@/components/bank/Amount'          // inline text, 2dp for dollars; <Money minor decimals symbol="USDC" full />
import { MoneyAction } from '@/components/bank/MoneyAction'
<MoneyAction title="Send" rows={[...]} confirmLabel="Send $25.50" run={(key) => ...} trackId={transferIdOf.transfer}
  amount={<AmountDisplay size="lg" .../>} lead="You send" successText="Sent to @mika." secondary={...} onClose={...} />
import { ConfirmSheet } from '@/components/bank/ConfirmSheet' // legacy props + amount, lead, recipient, warning, destructive, editLabel
import { humanError, humanizeKey } from '@/components/bank/humanError' // use for every error string; never render error.message
import { TransferRow, TransferDetail, describeTransfer, decimalsFor } from '@/components/bank/activity'
// Primitives (preferred for new work)
import { AmountDisplay, AmountInput, ListRow, TransactionRow, Section, DateHeader, Segmented, TabBar, StatusPill, EmptyState, ErrorState,
  SkeletonList, Sheet, ReviewRow, ResultView, QRBlock, Button, Icon, useMainButton, useBackButton, useHideBalances } from '@/components/bank/ui'
```
Notes: `Chip` renders nothing for done statuses and "Processing" for unknown ones. `Btn variant="danger"` is now a red text button, not a fill. `Card` is a hairline-separated block, not a box. `Tabs` renders Segmented for 4 or fewer, TabBar above that. One primary per screen; inside Telegram use `useMainButton` and render the in-page `Button` only when it returns false.
