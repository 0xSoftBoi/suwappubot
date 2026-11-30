# Bank funnel events

Helper: `terminal/src/components/bank/track.ts` (`track({ e, p })`, typed union). Transport: `captureTerminalEvent` in `lib/posthog.ts` (no-op if PostHog has not loaded; never throws).
PRIVACY: enums, booleans and fixed buckets only. Never amounts, handles, addresses, names, account ids, memos, slugs or tokens.

| Event | Properties | Fired from |
|---|---|---|
| bank_send_started | none | Send mounts |
| bank_send_recipient_resolved | kind (user/address/claim), firstTime (bool) | recipient picked |
| bank_send_amount_entered | kind | Review tapped |
| bank_send_review_shown | gasSufficient (yes/no/unknown/not_required) | quote returned, review (or gas block) shown |
| bank_send_confirmed_tap | kind | Send/Create link tapped |
| bank_send_result | status (confirmed/pending/failed), failureCode (API error code, only on a rejected submit) | result screen, or rejected submit |
| bank_getpaid_link_started | none | create-invoice screen mounts |
| bank_getpaid_link_created | none | invoice created |
| bank_getpaid_link_shared | none | Share tapped (result screen / link block) |
| bank_pay_page_viewed | state (open/partial/paid/void/other) | public pay page loaded |
| bank_pay_tapped | method (suwappu/wallet/telegram) | pay action tapped |
| bank_pay_result | status (confirmed/pending/failed) | pay result screen |
| bank_home_viewed | stale (bool), syncIssues (bool: any account drift/unknown) | home summary loaded |
| bank_calc_sheet_opened | none | "how this is calculated" |
| bank_activity_item_opened | type (feed item type), status (feed status) | feed row opened |
