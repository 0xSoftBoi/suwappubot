# Neobank wallet live verification r2

Harness: Playwright via https://terminal.suwappu.bot -> Vite dev server (live source, port 443; proxies /bank/app + /public to api-ts :8123 only). Script: scratchpad/design/wallet-ui/r2/r2.mjs. Screens: .../wallet-ui/r2/.

| Item | Result | Evidence |
|---|---|---|
| 1 5xx during sign-in/home | PASS (all local artefacts) | 13 x 5xx, all GET /auth/me and one POST /auth/turnkey/challenge. Not /bank/app. Vite log: "http proxy error: /auth/me" (base vite config proxies /auth to a dev API that is not running; harness proxy only covers /bank/app). No api-ts 5xx in the window. |
| 2 sign-in visibility | PASS after fix | Defect fixed: server stores reduced label ("Safari on macOS"); client browserLabel re-parsed it into "Unknown browser"/"Browser on Linux". W2 revoke -> W2 401 + signed-out screen; revoke-others -> W3 401, W1 200. Also: notice mb-3, mobile sheet footer full width. |
| 3 deposit credit | PARTIAL: sync works, no credit (local artefact) | MONEY-PATH defect fixed in terminal/src/components/bank/wallet/WalletKit.tsx: useDepositSync waited on wagmi useWaitForTransactionReceipt but bankWagmi has rejecting read transports, so it never resolved and sync-deposit was never called (stuck on Confirming on chain). Now syncs with backoff from the hash. Result: 8 x POST sync-deposit 200 {creditedMinor:"0",transfer:null}; states confirming -> crediting -> Still settling (120s). No credit: syncDeposit credits onchain balance minus sum of ledger balances for the wallet group; fork balance of 0x7aFe..912e is 4.000000 USDC, seeded ledger of acct_1f89... is 126.22 USDC, delta <= 0. Seeded data, not handler. Account path: seeded user A (wallet mapped via mapProven), no CUSTODY_UNAVAILABLE hit. |
| 4 picker-390 | PASS | Sheet reads well; footer text clipped only by scroll. |

## Deposit re-run

- Ledger sum, USDC/base, wallet group 0x7aFe..912e (non-closed accounts): 284,250,000 minor (inference confirmed: on-chain 4,000,000 earlier). The handler also subtracts in-flight outgoing transfers: 9,000,000 pending/submitted with a posted submit leg. A first run at on-chain = ledger sum (then +3 USDC deposit) credited 0 for that reason (delta 3M - 9M < 0).
- Run at on-chain = 284,250,000 + 9,000,000 = 293,250,000 (delta 0): pre-sync 200 creditedMinor "0".
- Page deposit 3.00 USDC: syncs 02:53:19 200 creditedMinor "0"; 02:53:22 200 creditedMinor "3000000" creditedBasis onchain_balance_delta (xfer_84c8...). States: confirming -> credited. Done screen: "3.00 USDC credited to your Suwappu account".
- GET /bank/app/summary acct_1f89... balanceMinor 126,220,000 -> 129,220,000 (+3,000,000); total 31639 -> 31939 (USD cents, +3.00).
- Extra sync afterwards: 200 creditedMinor "0"; balance unchanged. No double credit. Screens: r2/d2-confirming.png, d2-credited.png.

## R3 deposit UI

Scope: MONEY-PATH, display and polling only (`terminal/src/components/bank/wallet/WalletKit.tsx` `useDepositSync`/`DepositSyncNotice`, `terminal/src/lib/bankApi.ts` `bank.syncDeposit`, `terminal/src/components/bank/humanError.ts`). Transfer, `assertTransfer`, intent and idempotency code untouched.
- Every sync-deposit call sends `{ txHash }`. Response `tx.status` drives the state.
- Stop rules: `reverted` -> stop at once, failed state ("This transfer failed on the network. Nothing left your wallet except the network fee." + hash/explorer link). `confirmed` + `toMatchesAccount:false` -> stop, "did not go to your Suwappu account's deposit address, so nothing was credited." `confirmed` + `toMatchesAccount:true` -> success only after a SECOND consecutive confirmed response, i.e. a sync call made after confirmation was observed has returned. `creditedMinor > 0` alone never stops the loop while status is `pending`/`not_found`.
- Same schedule as before (8 calls, waits 0/2/4/8/15/30/30/30 s, ~2 min). On timeout: calm "We haven't seen this transfer confirm yet..." state; "nothing more is needed from you" removed.
- Success amount: server `tx.amountMinor` ("X USDC deposited", registry decimals, `formatMinor`). Sum of this run's `creditedMinor` strings (BigInt) compared with `amountMinor`; if different, line "Your balance was updated with all deposits since the last update."
- Account opening: `ACCOUNT_OPENING_IN_PROGRESS` mapped in `humanError`; 503 `CUSTODY_UNAVAILABLE` already shows retry state in WalletAccount; `RATE_LIMITED` already mapped by `humanError`.

R3 live results (harness r2/r3.mjs, ONLY=DEP; Vite dev server serves live source; alignment recomputed from SQL: on-chain = ledger sum + in-flight outgoing + incoming):
- (a) 2.00 USDC real deposit: PASS. ledger 288,250,000 + outgoing 8,000,000 -> on-chain 296,250,000. Syncs: 200 credited "0" (no tx); 200 creditedMinor "2000000" onchain_balance_delta; 200 credited "0" tx {confirmed,toMatchesAccount:true,amountMinor:"2000000"} -> stop. Screen "2.00 USDC deposited to your Suwappu account." (r2/r3-real-credited.png). Balance 130,220,000 -> 132,220,000; extra sync "0". Done after the follow-up call, no second credit.
- (b) Random hash never sent: PASS. 8 syncs, all tx {not_found,toMatchesAccount:false}, creditedMinor "0"; after 120s calm not-seen copy with hash, no success (r2/r3-fake-slow.png). Balance unchanged.
- NOT verified live: reverted receipt, confirmed-but-wrong-recipient, the broader-credit secondary line, 409 ACCOUNT_OPENING_IN_PROGRESS, 429.
