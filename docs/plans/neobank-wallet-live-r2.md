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
