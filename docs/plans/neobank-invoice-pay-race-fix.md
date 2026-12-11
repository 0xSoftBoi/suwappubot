# Invoice pay race fix (MONEY-PATH)

File: `api-ts/src/services/bank/BankPaymentsService.ts` (`payInvoice`, `runJob`, new `releaseIfNoTransfer`).

## Previous flow
1. Load invoice, validate status/payer/account (no lock).
2. `remaining = amount - paid` and the pending-payment sum are read in separate statements.
3. Guard: `amount + pending > remaining` -> VALIDATION (skipped when the key already has a row).
4. `xfer.transfer(...)` debits the payer and credits the payee (the debit is irreversible).
5. Only then is the pending `bank_invoice_payments` row written.
6. Two concurrent requests both pass step 3 before either row exists, so both debit and the invoice is overpaid (surplus goes to the payee).

## Change
Under `withDbLock('invoice-pay:<invoiceId>')` the request now (a) reads status, `amount - paid` and the sum of OTHER pending rows in ONE SQL statement, (b) validates (LIVE status, `amt > 0` else CONFLICT "nothing outstanding", `amt + pending <= remaining` else VALIDATION), and (c) inserts the pending row (`transferId = null`) as the reservation. The lock is then released and the transfer runs outside it. After the transfer the row gets `transferId`. Derived amount (no `amountMinor`) = remaining minus other reservations.
- Same-key replay: an existing row (own reservation excluded from the pending sum via `ref_key <>`) that has a transfer or is not failed is returned untouched, so it is never blocked by itself. A failed row without a transfer (released reservation) is re-validated and revived under the lock.
- Web approval: the middleware injects the bound amount as explicit `amountMinor`; binding is re-checked before the route (`APPROVAL_CHANGED`), and the amount is validated again under the lock.

## Lock order
Invoice lock is taken first and released before `xfer.transfer`, where the executor takes its wallet/org locks. No lock is held across a network call, and invoice -> wallet is never nested, so no deadlock.

## Release of reservations
- Transfer returns failed/reversed: existing branch marks the row failed.
- Transfer call errors (e.g. INSUFFICIENT_AVAILABLE): `releaseIfNoTransfer` looks up `bank_transfers` by (owner, idempotency key); none -> row marked failed; exists -> row linked to it and left for the job.
- Crash between reservation and transfer: `runJob` step 1 now handles pending rows with null `transferId` older than 10 min the same way (release if no transfer exists, else link). Rows with a transfer follow the existing confirm/fail reconcile.

## On-chain matcher interaction
Unchanged. An external payment landing while an internal one is reserved credits `paid_minor` via `creditOnchain` independently of the lock. Reservations only constrain internal payments, so the combination can still exceed the invoice total (pre-existing, matcher untouched); the invoice becomes `paid`.

## Verification (local stack, Mini App auth, A pays B's invoices, 5 USDC)
- Full-amount x2 concurrent, different keys, 5 rounds: every round one 200 and one 400 VALIDATION "Amount exceeds the outstanding balance" (or 409 nothing outstanding for derived amounts); each invoice has exactly 1 live payment row and 1 transfer (5000000).
- Partial 3+3 on 5: first reserved 3, second refused (400, not capped); reserved total 3.
- Derived amount x2: one 200, one 409 CONFLICT "nothing outstanding".
- Replay of winning key: 200, same payment, still 1 row.
- Forced failure (900000 USDC): 422 INSUFFICIENT_AVAILABLE, row `failed`, no transfer; another invoice payable immediately (200).
- Web approval (`web1.ts`, as live2/live3 item 1): partial between approval and execution -> 409 APPROVAL_CHANGED; approved exact-amount pay -> 200, one pending 5000000 row.
- `bun run check` green; see end of file for openapi/mcp.
- `check:openapi` in sync; `check:mcp` prints its informational list (unrelated perps tools); `check` green.
