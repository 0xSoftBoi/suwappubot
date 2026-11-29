# Neobank redesign: WP1 status

Spec: `docs/plans/neobank-design-direction.md`. Owner: WP1 (shell, home, nav, shared adapters).
Last updated mid-WP1 (build not yet re-verified after the items marked "written, unbuilt").

## Done
- `@phosphor-icons/react` added (package.json + bun.lock). `ui/Icon.tsx` is Phosphor Regular; old names kept, new names added (bank, borrow, invoice, people, business, agent, privacy, code, settings, terminal, activity, addMoney, cashOut, eye, eyeOff, user, download, lock, down).
- `ui/telegram.ts`: BackButton and MainButton are now stacks (a sheet over a page no longer hides the page's button on close).
- `ui/BalanceHero.tsx`: figure scales down to fit (never ellipsized); `useHideBalances()` shared persisted toggle (exported from `ui`).
- `ui/Sheet.tsx` ConfirmSheet: new `editLabel` prop.
- `ui/tokens.css`: Newsreader @font-face (`public/fonts/Newsreader-normal.woff2`); `.bk` remaps `--terminal-c-*` channels so un-migrated `terminal-*` classes match the bank palette.
- `BankShell.tsx` (written, unbuilt): `.bk` root, Telegram BackButton, title-only header in Telegram, 44px back icon outside, `home` and `bare` props, new signed-out screen, exported `SAFE_TOP`.
- `humanError.ts` (`humanError(e)`, `humanizeKey`) and `activity.tsx` (`TransferRow`, `TransferDetail`, `LedgerRow`, `describeTransfer`, `decimalsFor`) written, unbuilt.

## Remaining
BankUI/Amount/ConfirmSheet/MoneyAction/TransferTracker/TransferLine adapters, BankHome, More, Activity, Receive placeholder, AccountDetail, BankSettings, routes/bank/index.tsx, Header Bank entry, build, screenshots.

## Adapter API for WP2-6 (target; confirm after build)
```tsx
import { BankPage, QueryState, Empty, ErrorBox, Btn, Row, Chip } from '@/components/bank/BankUI' // old names keep working, new look
import { Money } from '@/components/bank/Amount'
import { ConfirmSheet } from '@/components/bank/ConfirmSheet'   // legacy props; optional amount/lead
import { MoneyAction } from '@/components/bank/MoneyAction'     // enter -> review -> confirm -> ResultView
import { humanError } from '@/components/bank/humanError'
import { AmountDisplay, ListRow, Section, Segmented, TabBar, useMainButton, ... } from '@/components/bank/ui'
```
`<BankPage title flush>`: `flush` removes the 16px gutter so ui primitives (ListRow, Section) run edge to edge.
