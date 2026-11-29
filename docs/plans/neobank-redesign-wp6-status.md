# Neobank redesign: WP6 status (Business, agents, privacy, developers)

## File status (of the seven)
- `routes/bank/Business.tsx`: rewritten (org switcher chip + picker sheet, 8-tab TabBar, treasury hero, runway sentence, holdings grouped by asset, currency mix bars, members with role picker, masked invite code). tsc clean. Not yet rendered.
- `routes/bank/BusinessExtra.tsx`: rewritten (approvals inbox with amount anchor and detail sheet, decline/cancel behind confirm sheets, policies as readable rules, bills/vendors split, books export, card budgets, org transfer through MoneyAction). tsc clean. Not yet rendered.
- `routes/bank/Payroll.tsx`: rewritten (TabBar Runs / People / Schedules / My pay, run detail with funding line and instant pool line, 3-step new run, whole-run review in MoneyAction, archive behind confirm). tsc clean. Not yet rendered.
- `routes/bank/PayrollExtra.tsx`: rewritten (schedule sheet with readable cadence, early pay). tsc clean. Not yet rendered.
- `routes/bank/Agents.tsx`: rewritten (permissions as readable rules, resources with per-call price, directory, revoke behind confirm). Not yet type-checked or rendered.
- `routes/bank/Privacy.tsx`: rewritten (outcome-first sections, keys in a must-acknowledge sheet with masked secrets, server scan collapsed behind a toggle, technical names only in a detail row). Not yet type-checked or rendered.
- `routes/bank/Developers.tsx`: REMAINING (still the old version).
- New shared file: `routes/bank/wp6Shared.tsx` (account picker sheet, toggle/check rows, copy and masked secret rows, usePrimary for MainButton with in-page fallback).

## Remaining
- Developers rewrite, then type-check Agents/Privacy/Developers, `bun run build`, render at 390x844 and 360x640 (data, empty, loading, error), fix what looks off.

## Requests
- None yet.

## Deviations
- Agents: the app has no endpoints for listing agent accounts or metered usage (only mandates, priced resources, directory), so those two areas are not invented. `openAgentAccount` exists in the API client with no UI today; unchanged. Mandates carry no spend limits in the API type, so the readable rules cover where/what/until only.
- Tab label "Mandates" is "Permissions" (spec bans unexplained "mandate").
- Approvals: payload amount is only shown for payroll runs and org transfers (the only payloads with a known amount shape).
