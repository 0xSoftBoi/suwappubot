# Wallet deposit credit + picker icons — status

## Item 1 — deposit credit (MONEY-PATH)
Status: in progress. Finding so far: `useDepositSync` already exists in `terminal/src/components/bank/wallet/WalletKit.tsx` (calls `bank.syncDeposit` after confirmed status). Checking why it never credits (gating on tx.status from server vs on-chain receipt, UI states, query invalidation).
Idempotency of `POST /accounts/:id/sync-deposit` (`api-ts/src/routes/bank/core.ts:115`): not yet verified.

## Item 2 — picker icons
Status: not started.
