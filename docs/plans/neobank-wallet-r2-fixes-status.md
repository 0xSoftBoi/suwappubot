# Neobank wallet R2 fixes - status

Branch claude/cool-noether-mh0l2k. MONEY-PATH / auth-sensitive. Not committed. `bun run check` (api-ts) clean.

| # | Item | State |
|---|------|-------|
| 1 | "your connected wallet" label only for EOA proof or destination chain == proven chain | DONE |
| 2 | Sign-in visibility (sessions list, revoke one / others, otherActiveSessions, lastSignIn) | DONE |
| 3 | Wallet-login verify Origin: https://<BANK_WEB_HOSTS> only; localhost only if NODE_ENV is explicitly development/test | DONE (challenge route has no Origin check) |
| 4 | 0058 backfill `AND w.ownership_proof IS NULL` | DONE |
| 5 | WALLET_CHAIN_MISMATCH message names the first-proven network | DONE (message only; refusal unchanged) |

## Item 1: changes and sites comparing destination to session wallet
- `api-ts/src/services/bank/webApprovable.ts:152-163` `labelAddress(db,o,sess,address,destChain)`: destination chain id = BANK_ASSETS chain -> chainId. Session match labelled "your connected wallet" only if `sess.proof==='eoa'` or `sess.chainId === destChainId` (proof null/contract: chain must match). The second check (own proven external wallet row of the user) now also requires: row proof `siwe_eoa`, or `siwe_contract` with `proof_chain_id === destChainId`, or other proof kinds only when the session chain rule holds. Otherwise falls through to "your Suwappu wallet" / "Suwappu user" / bare full address (external recipient treatment).
- Callers updated (pass `from.acct.chain`): webApprovable.ts:210 (transfers toExternal), :251 (claim link to wallet; any "your ..." label still REFUSES, stricter is fine), :259 (remittance send address).
- Reviewed, left unchanged: webApprovable.ts:~249 (claim to session wallet: refusal, stricter, chain-agnostic); webApprovable.ts:~386 "Withdraw to your wallet" on open-account (first non-turnkey wallet of the user, not the session wallet, label only, no destination chain involved); `routes/bank/wallet.ts:47` `/wallet/me` suggestedRecipient (explicitly bound to the returned `chainId`; UI must only offer it on that chain); `BankRemittanceService` claimFor uses chainOkForProof (already chain-bound).

## Item 2: sign-in visibility (all allowed for wallet sessions; none is a money action)
- Existing `/web-sessions*` are Mini App only (bankWebPolicy MINIAPP_ONLY), so web-usable endpoints were added.
- `api-ts/src/routes/bank.ts:133` (`GET /session` now includes `otherActiveSessions`, `lastSignIn`), `:156` `GET /session/sessions`, `:161` `POST /session/revoke-others`, `:166` `POST /session/revoke`.
- `api-ts/src/middleware/bankWebPolicy.ts:11-12` WEB_SAFE (POSTs), `:60` WEB_OK_GET (`/session/sessions`).
- `api-ts/src/services/bank/webSessions.ts:126` `signInContext`, `:137` `revokeOthers`; `toSessionView` gained `authMethod`.
- Mitigation only: a non-browser relay cannot be closed server-side; this lets the user notice and kill other sessions.

## For the UI
Under the web cookie (telegram or wallet sessions), base `/webapp/bank`:
- `GET /session` -> adds `otherActiveSessions: number` (live sessions other than this one) and `lastSignIn: {at: ISO, ip?: string (masked), userAgent?: string, authMethod: 'telegram'|'wallet'} | null` = the PREVIOUS sign-in (most recent other session by created time, revoked or not). Show "New sign-in from ... - not you? Sign out everywhere" when `lastSignIn` is newer than what the UI last acknowledged.
- `GET /session/sessions` -> `{success, sessions:[{id, createdAt, lastSeenAt, expiresAt, ua, ipMasked, authMethod, current:boolean}]}` (active only).
- `POST /session/revoke` body `{"sessionId": "<id>"}` -> `{success, revoked:boolean}` (own sessions only).
- `POST /session/revoke-others` (no body needed) -> `{success, revoked:number}` (keeps current). Existing `POST /session/logout` ends the current one.
- Approx location is not stored; only `ipMasked` and `ua` exist.

## Item 3
`api-ts/src/routes/bankWalletLogin.ts:117-124`: origin must equal `https://<h>` for h in BANK_WEB_HOSTS; `http://localhost|127.0.0.1[:port]` only when raw `process.env.NODE_ENV` is `development` or `test`. Removed unused `isCorsOriginAllowed` import. The challenge route has no Origin check (unchanged).

## Item 4: 0058 SQL (edit in place; drizzle journal tag unchanged, no hash)
`api-ts/drizzle/0058_wallet_ownership_proof.sql:9`
```
UPDATE wallets w SET ownership_proof = 'signin_legacy', proved_at = w.created_at
FROM users u
WHERE u.id = w.user_id AND u.telegram_id IS NULL AND w.ownership_proof IS NULL
	AND w.wallet_provider IN ('external', 'ledger') AND w.encrypted_private_key IS NULL AND w.turnkey_sub_org_id IS NULL AND w.turnkey_wallet_id IS NULL
	AND ((w.chain_type = 'evm' AND u.username = 'web_' || left(lower(w.address), 8)) OR (w.chain_type = 'solana' AND u.username = 'sol_' || left(w.address, 8)))
	AND (SELECT count(*) FROM wallets x WHERE x.user_id = w.user_id) = 1;
```
Python `database/db.py` (~2571-2581) must add `AND w.ownership_proof IS NULL` identically (not touched here).

## Item 5
`api-ts/src/routes/bankWalletLogin.ts:111` (`chainLabel`) and `:181`: message now reads "This smart-contract wallet address was first signed in on network <id> (<name>), and sign-in for it is only accepted on that network. Switch your wallet to that network and sign in again." `provenChainId` field unchanged; refusal (409 WALLET_CHAIN_MISMATCH) unchanged.

## Verification
Local stack on 127.0.0.1:8123, api-ts restarted via restart.sh (log api30.log).
- `bun run check`: clean.
- `sec.ts`: 33 PASS, 0 FAIL.
- `w.ts A B C C2 E E2`: 32 PASS, 3 FAIL, all environmental: `C2 RPC unreachable -> 503` got 401 (fork RPC stays reachable here), and `E[EOA]`/`E[1271]` POST transfer got 429 APPROVAL_RATE_LIMITED (repeated local runs hit the per-owner approval limit). Not caused by these changes; not re-run after limit reset.
- Live demo (script `.../live/s_r2.ts S`, two wallet sign-ins of one fresh EOA): `GET /session` -> `otherActiveSessions:1`, `lastSignIn:{at,ip:"10.0.*.*",userAgent:"Firefox on Linux",authMethod:"wallet"}`; `GET /session/sessions` -> 2 rows, one `current:true`; `POST /session/revoke-others` -> `{revoked:1}`; the old cookie then 401, current cookie 200 with `otherActiveSessions:0`. Wallet sessions are allowed on all of these.
- Item 1 label rule: NOT VERIFIED LIVE (no contract-proof session + cross-chain withdrawal approval was driven; type-checked only).
- Items 3, 4, 5: NOT VERIFIED LIVE (Origin allowlist only exercised via the localhost dev path used by w.ts; 0058 not applied to a DB; chain-mismatch message not triggered).
