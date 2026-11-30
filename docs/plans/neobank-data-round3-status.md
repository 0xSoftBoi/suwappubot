# Neobank data round 3 status (additive truth fields)

All 5 items DONE in code; `bun run check`, `check:openapi`, `check:mcp` green; sdk `bun run typecheck` green. api-ts restarted via live restart.sh and called as A/B/public.

Field names, exact TS types, file locations and real examples are in the "CHANGED (round 3)" sections at the top of `neobank-data-overview-status.md` (items 2) and `neobank-data-feed-status.md` (items 1, 3, 4). Envelope notes: end of `neobank-webapp-contract.md` and `neobank-module-contract.md`.

Not observed live (no such data, reseed forbidden): non-empty `holds`, non-zero in-flight amounts, a failed feed item `failureReason`, an `fx` feed item, a payment with `txHash`. `classifyFailure` was run directly on real executor strings. Earn-op failures lack `failureReason`. These changes touch money paths (holds.ts holdBreakdown, and BankRemittanceService where the claim TTL helper is now shared by quote and send). They are tagged MONEY-PATH and need a dedicated money-path-reviewer approval before merge.
