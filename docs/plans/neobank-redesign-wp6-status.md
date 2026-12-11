# Neobank redesign: WP6 status (Business, agents, privacy, developers)

## File status (of the seven)
- `routes/bank/Business.tsx`: rewritten (org switcher chip + picker sheet, 8-tab TabBar, treasury hero, runway sentence, holdings grouped by asset, currency mix bars, members with role picker, masked invite code). tsc clean. Rendered.
- `routes/bank/BusinessExtra.tsx`: rewritten (approvals inbox with amount anchor and detail sheet, decline/cancel behind confirm sheets, policies as readable rules, bills/vendors split, books export, card budgets, org transfer through MoneyAction). tsc clean. Rendered.
- `routes/bank/Payroll.tsx`: rewritten (TabBar Runs / People / Schedules / My pay, run detail with funding line and instant pool line, 3-step new run, whole-run review in MoneyAction, archive behind confirm). tsc clean. Rendered.
- `routes/bank/PayrollExtra.tsx`: rewritten (schedule sheet with readable cadence, early pay). tsc clean. Rendered.
- `routes/bank/Agents.tsx`: rewritten (permissions as readable rules, resources with per-call price, directory, revoke behind confirm). tsc clean, rendered.
- `routes/bank/Privacy.tsx`: rewritten (outcome-first sections, keys in a must-acknowledge sheet with masked secrets, server scan collapsed behind a toggle, technical names only in a detail row). tsc clean, rendered.
- `routes/bank/Developers.tsx`: rewritten (payment address with account checklist, identity-check segmented, toggles, country tokens, API keys, partner embed with copyable values and masked secrets, off-state instead of three error boxes).
- New shared file: `routes/bank/wp6Shared.tsx` (account picker sheet, toggle/check rows, copy and masked secret rows, usePrimary for MainButton with in-page fallback).

## Verified
- `bun run build` green, tsc clean for all WP6 files. Shots in `scratchpad/design/wp6/` (390 and 360, data/empty/error/loading) for all five screens; first screen of each reviewed.

## Remaining
- Money-flow sheets (run review, approve, bill schedule, org transfer) were not rendered step by step; sheets/second and third scroll shots not all inspected. Telegram MainButton not exercised on a device (harness stubs it, so primary buttons are not visible in shots).

## Requests
- None yet.

## Deviations
- Agents: the app has no endpoints for listing agent accounts or metered usage (only mandates, priced resources, directory), so those two areas are not invented. `openAgentAccount` exists in the API client with no UI today; unchanged. Mandates carry no spend limits in the API type, so the readable rules cover where/what/until only.
- Tab label "Mandates" is "Permissions" (spec bans unexplained "mandate").
- Approvals: payload amount is only shown for payroll runs and org transfers (the only payloads with a known amount shape).
