# Neobank data round 3 status (additive truth fields)

All 5 items DONE in code; `bun run check`, `check:openapi`, `check:mcp` green; sdk `bun run typecheck` green. api-ts restarted via live restart.sh and called as A/B/public.

Field names, exact TS types, file locations and real examples are in the "CHANGED (round 3)" sections at the top of `neobank-data-overview-status.md` (items 2) and `neobank-data-feed-status.md` (items 1, 3, 4). Envelope notes: end of `neobank-webapp-contract.md` and `neobank-module-contract.md`.

Not observed live (no such data, reseed forbidden): non-empty `holds`, non-zero in-flight amounts, a failed feed item `failureReason`, an `fx` feed item, a payment with `txHash`. `classifyFailure` was run directly on real executor strings. Earn-op failures lack `failureReason`. Money-movement code untouched; MONEY-PATH tag not required, but holds.ts (holdBreakdown, read-only) and BankRemittanceService (claim TTL helper now shared by quote and send) are on money paths: reviewer pass advised.
