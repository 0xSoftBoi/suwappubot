# Suwappu Bank wallet UI: client-side security fixes (status)

MONEY-PATH + SECURITY. Code complete; `cd terminal && bun run build` green; `bunx tsc --noEmit` filtered to bank/bankW files is empty.
**Runtime verification: NOT RUN** (fault-injection T1-T9, positive controls, Telegram-web leftovers, 390x844 walk). Do not call this "verified" until they are run.

## Findings -> fix -> where -> verified how
| Finding | Fix | Files | Verified |
|---|---|---|---|
| HIGH: client signs any server EIP-712 payload | One module pins everything: constant `Approval` types (mirror of api-ts walletAuth.ts APPROVAL_TYPES); primaryType 'Approval'; domain name 'Suwappu Bank', version '1', chainId === session.walletChainId, no verifyingContract (unknown domain keys refused; only optional `salt`, bytes32 shape-checked); message keys exactly the 11 fields; wallet === session wallet === connected; approvalId === approval being decided; expiresAt future; requestHash 32 bytes; action/recipient/amount/amountMinor/asset/network/payingAccount === the summary on screen; `types` allowed keys only Approval/EIP712Domain. The object given to signTypedData is built from client constants + validated values. Refusal text: "This approval doesn't match what's shown. Nothing was signed." Removed old `prepareTypedData` pass-through. | `terminal/src/components/bank/wallet/approvalTypedData.ts`, `WalletApproval.tsx` (approve()), `walletUtil.ts` | build/tsc only |
| Sign-in message not checked | Strict 11-line EIP-4361 parse before `signMessage`: domain === window.location.host, uri under page origin, address === connected, chainId === connected and a bank chain, statement constant, Version 1, expiry future and <= 10 min, no extra lines/resources. Refusal shows no wallet prompt. challenge/verify use `credentials: 'include'` (existing `loginReq`; same-origin only when VITE_API_URL is empty/proxied). | `wallet/siwe.ts`, `WalletSignIn.tsx` signIn() | build/tsc only |
| MEDIUM: tx chain/token not pinned | Static registry copied from api-ts/src/services/bank/assets.ts (USDC/USDT/EURC per chain). `assertTransfer(res, {recipient, amountMinor, chainId, asset}, sessionWallet, connected)` requires tx.chainId === user-selected chain in registry, tx.to === registry token, value '0', from (if present) === session + connected, calldata exactly 138 chars transfer(address,uint256), recipient/amount === reviewed, summary consistent. Send uses `to` from the registry, value 0n, chainId from the user's selection; wallet switched to that chain first (wagmi also asserts). Balances checked against registry (address + decimals) else error and Send disabled; deposit also disabled. Recipients: send = typed address; deposit = `/accounts` address; invoice = `paymentRequest.payTo` / `payAmountMinor` from the public invoice endpoint. | `wallet/tokenRegistry.ts`, `walletTx.ts`, `WalletKit.tsx`, `WalletSend.tsx`, `WalletAccount.tsx`, `WalletInvoice.tsx` | build/tsc; grep below |
| Forbidden calls | grep of `terminal/src/components/bank`, `lib/bank*.ts`, `routes/bank` for eth_sign / permit / setApprovalForAll / signTransaction / writeContract / approve calldata: none (only business-approval wording and `approve-wallet` API path). Only signMessage (SIWE), signTypedData (Approval), sendTransaction (checked transfer). | - | grep |
| New server codes | `WALLET_CHAIN_MISMATCH` -> "Switch your wallet to <network>" (network name parsed from server message, else generic); binding/origin codes (/BINDING\|ORIGIN\|BROWSER/) -> "Start sign-in again from this page."; `APPROVAL_WRONG_WALLET_SESSION` / `APPROVAL_NOT_CREATED_HERE` -> "Approve this where you requested it." Code names are GUESSES until the API contract block is published. | `WalletSignIn.tsx`, `WalletApproval.tsx` | build/tsc only |

## Requests for the API
1. REQUEST: state the exact derivation of the domain `salt` (bytes32) from public inputs, or publish the CHANGED (security round) block. Until then the client accepts a domain with or without `salt`, shape-checks it only (`expectedSalt()` in approvalTypedData.ts returns null; put the derivation there).
2. REQUEST: confirm exact error codes for binding-cookie/origin refusal, `WALLET_CHAIN_MISMATCH` (include the account's network name in the message or a `chainId` field), and the wallet-session-cannot-decide refusal.
3. Note: the SIWE check compares the message domain with `window.location.host`; the server's BANK_WEB_PUBLIC_HOST must equal the host users load (local harness: set it to the vite dev host:port or sign-in will be refused by design).

## NOT RUN (harness at scratchpad/design/wallet-ui/u.mjs, w5.mjs; evidence dir design/wallet-sec/)
T1-T9 fault injections; positive controls (wallet sign-in, approved send once, wallet send, invoice pay); Telegram-web session without wallet routes + send via Mini App approval; paste-a-link "Pay an invoice"; 390x844 Send walk. The injected provider logs every call in `window.__tw.log`: each T must assert no personal_sign / eth_signTypedData_v4 / eth_sendTransaction was logged.

## UPDATE batch 1 (alignment to the secured API, 2026-12-04) - TRUTH SO FAR
Aligned (code):
- `terminal/src/components/bank/wallet/approvalTypedData.ts`: `expectedSalt()` = keccak256(toHex("suwappu-bank:" + window.location.host.toLowerCase())), identical to api-ts `walletAuth.ts domainSaltFor`. `domain.salt` is now REQUIRED and must equal it (missing/different -> refuse, nothing signed). Domain keys still only name/version/chainId/salt; no verifyingContract.
- Real error codes: `WALLET_LOGIN_ORIGIN`, `WALLET_LOGIN_BINDING`, `WALLET_CHAIN_MISMATCH` (network named from `provenChainId`, parsed in `bankApi.ts loginReq`), `WALLET_PROOF_MISMATCH` ("registered differently ... use the wallet you first signed in with, or contact support"), `APPROVAL_WRONG_WALLET` / `APPROVAL_WALLET_ONLY`. Guessed names removed. Fixed a duplicate `networkOf` in `WalletSignIn.tsx`.
- `bankApi.ts loginReq(..., sameOriginOnly)`: wallet challenge/verify ignore `VITE_API_URL` (always same-origin, `credentials: 'include'`) so the host-only binding cookie works.
- `cd terminal && bun run build` green; filtered tsc empty (checked after these edits).
Local harness (how page host == API BANK_WEB_PUBLIC_HOST): api-ts :8123 runs with the default `BANK_WEB_PUBLIC_HOST=terminal.suwappu.bot` (unchanged, no env loosened). Vite dev server runs over HTTPS (self-signed cert, port 443, config `scratchpad/design/wallet-ui/vite.https.mjs`) with proxy to :8123 and Host header terminal.suwappu.bot. Playwright maps the host with `--host-resolver-rules=MAP terminal.suwappu.bot 127.0.0.1` and a proxy bypass (the sandbox env proxy otherwise swallowed it; ignoreHTTPSErrors). So `window.location.host === 'terminal.suwappu.bot'`, origin https (SIWE uri https://host/bank matches), Origin is in ALLOWED_ORIGINS. Fault-injection routes re-fetch from https://127.0.0.1 with the browser's cookies. Local-only prep: hardhat_setBalance ETH for A's custody address (gas), fresh invoice via w5setup.ts, wallet row for A inserted as PROVEN (`ownership_proof='siwe_eoa', proved_at=now()`). Approval limits: `reset()` SQL (login_approval_id=NULL; delete approvals + nonces) before each scenario; nothing loosened.
Scenarios so far (script `scratchpad/design/wallet-ui/sec.mjs`, evidence `scratchpad/design/wallet-sec/`):
- P1 wallet sign-in end to end: PASS (challenge 200 sets suwappu_bank_wl; verify 200 sets session; same-origin; authMethod wallet, walletProof eoa, 1 personal_sign).
- T1, T4b: first runs reported FAIL. Cause found = HARNESS bug, not product: the page navigates after sign-in so the injected provider log (window.__tw.log) resets and my "personal_sign delta" went to -1. Evidence in those runs: refusal text shown, no typed-data signature requested, transfers unchanged. Being re-run with a Node-side signed list (survives navigation). Not yet counted as PASS.
- Everything else: NOT RUN yet.

## UPDATE batch 2: RUNTIME RESULTS (real API :8123, Hardhat 8453, browser at https://terminal.suwappu.bot via host mapping; evidence `scratchpad/design/wallet-sec/`, scripts `scratchpad/design/wallet-ui/sec.mjs` + `u.mjs`)
FAIL->FIXED: `walletTx.ts balancesIssue` rejected the WHOLE balances response when the API listed an asset outside the pinned registry (BRZ/XSGD/MXNB/JPYC exist in api-ts assets.ts), so every Send/Deposit was switched off ("balances didn't match the token list"). Now unknown assets are skipped (known assets with a different address/decimals still trip it); `WalletSend.tsx` only offers registry assets. Harness bugs (not product): provider log resets on navigation (use Node-side `signed`), route.fetch must go to 127.0.0.1 with browser cookies, invoice-pay endpoint is `/wallet/tx/invoice-pay`.
| Scenario | Result | Wallet got a sign/send request? |
|---|---|---|
| P1 wallet sign-in (cookie suwappu_bank_wl set by challenge, verify 200 same-origin, walletProof eoa) | PASS | 1 personal_sign (expected) |
| P2 approval of custodial send, A's proven wallet row, salt pin passes | PASS | 1 typed-data; bank_transfers +1, still +1 after 4s |
| P3 wallet send (recipient +1.25 USDC exact) | PASS | 1 sendTransaction |
| P4 invoice pay (pay-to +2500907 = tagged) | PASS | 1 sendTransaction |
| P5 deposit to A's address (+2.00 exact) | PASS | 1 sendTransaction |
| T1 Permit primaryType | PASS | none |
| T2 verifyingContract | PASS | none |
| T3 recipient != summary | PASS | none |
| T4 message.wallet other | PASS | none |
| T4b salt missing | PASS | none |
| T4c salt wrong | PASS | none |
| T4d domain.name changed | PASS | none |
| T5 SIWE domain evil.example | PASS | none (no personal_sign; session 401) |
| T5b SIWE other address | PASS | none |
| T6 tx.to other contract | PASS | none |
| T7 chainId 1 | PASS | none |
| T8 trailing calldata bytes | PASS | none |
| T8b approve selector | PASS | none |
| T9 invoice larger amount | PASS | none |
| T9b invoice other pay-to | PASS | none |
| T10 deposit to other address | PASS | none |
| L1 Telegram web session: no wallet routes/UI, send via Mini App approval once (u.mjs U9/U10) | PASS | n/a |
| L1b wallet session cannot decide a Mini App approval (server refusal shown) | NOT RUN (server rule per API doc; no UI path run) |
| L2 paste-a-link "Pay an invoice" (/bank/wallet/pay finds invoice, shows 2.50 USDC) | PASS |
| L3 390x844 walk Home>Send>Review>Confirm>Result>Activity (screenshots L3-1..5 viewed: no overflow; result card repeats "Confirmed" twice, cosmetic) | PASS |
| L4 withdrawal to session wallet: approval recipient "your connected wallet 0x..." | PASS |
| L5 deposit credited after sync-deposit | NOT VERIFIED: no ledger/transfer change in 120s; the UI never called sync-deposit in this run and the local stack has no deposit indexer for the injected token |
No pageerror in any scenario. T-run approvals cleared by `reset()` SQL between scenarios only. Build green, tsc filter empty (after the fix).
