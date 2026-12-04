# Suwappu Bank with just a wallet: API status (WP-W1 sign-in, WP-W2 approve with the wallet)

## CHANGED (security round, 2026-12-04): UI MUST FOLLOW. Details/verification: `neobank-wallet-security-fixes-status.md`
```ts
// 1. SIGN-IN IS BOUND TO THE BROWSER.  POST /bank/web-login/wallet/challenge sets an HttpOnly; Secure; SameSite=Strict; host-only; Path=/bank/web-login
//    cookie `suwappu_bank_wl` (5 min). POST /bank/web-login/wallet/verify REQUIRES that cookie and an `Origin` header in ALLOWED_ORIGINS (the same list the
//    CSRF check uses; browsers send Origin on fetch POST automatically). Both calls MUST use fetch(..., { credentials: 'include' }) against the same host.
//    Refusals (verify): 403 { error_code: 'WALLET_LOGIN_ORIGIN' }  (missing / foreign Origin)
//                       403 { error_code: 'WALLET_LOGIN_BINDING' } (cookie missing / not the one set by this challenge, e.g. a relayed challenge) -> start again from challenge.
// 2. PROOF KIND + CHAIN.  verify success body gains walletProof; GET /bank/app/session (wallet session) gains walletProof too:
type WalletLoginOk = { success: true; sessionExpiresAt: string; authMethod: 'wallet'; walletAddress: string; walletChainId: number; walletProof: 'eoa' | 'contract' }
//    'eoa' = plain ecrecover (chain-independent). 'contract' = ERC-1271/6492, valid on walletChainId ONLY.
//    New verify errors (HTTP 409): { error_code: 'WALLET_CHAIN_MISMATCH'; provenChainId: number | null; message }  -> contract wallet whose account was created on another network;
//      tell the user to switch their wallet to provenChainId and sign in again (do NOT retry on this chain).
//      { error_code: 'WALLET_PROOF_MISMATCH'; message } (HTTP 409): this address already has an account proven the other way (EOA vs ERC-1271/6492 contract wallet) -> tell the user to use the wallet they first signed in with.
//    Sign-in no longer ever lands in an account that merely "watches" the address (Telegram /import) or holds it as custody: such a user gets a NEW wallet-only account.
// 3. EIP-712 DOMAIN SALT.  GET /bank/app/approvals/:id/typed-data -> typedData.domain is now { name:'Suwappu Bank', version:'1', chainId:number, salt: `0x${string}` }.
//    salt = keccak256(toHex(`suwappu-bank:${PUBLIC_HOST}`))  where PUBLIC_HOST = BANK_WEB_PUBLIC_HOST lower-case (== the SIWE `domain` returned by /challenge, may include :port).
//    Client pin:  import { keccak256, toHex } from 'viem';  const expectedSalt = keccak256(toHex(`suwappu-bank:${siweDomain.toLowerCase()}`))
//    and assert typedData.domain deep-equals { name:'Suwappu Bank', version:'1', chainId: session.walletChainId, salt: expectedSalt } (no verifyingContract). Types are unchanged.
// 4. WHO MAY DECIDE.  A wallet session may approve-wallet / decline ONLY an approval that was created by a wallet session with the SAME wallet address
//    (and, for 'contract' proofs, the same chainId). Telegram-created approvals -> 403 APPROVAL_WRONG_WALLET. (Mini App decisions are unchanged.)
// 5. WALLET-BOUND CLAIM LINKS take the recipient wallet's network:
type Recipient = /* ... */ | { kind: 'wallet'; address: string; chainId?: number }   // chainId default 8453 (Base); must be a bank EVM chain else 400 VALIDATION
//    Addresses that are Suwappu custody / deposit / hot wallets are refused at creation (400 VALIDATION). EOA ('eoa') sessions may claim on any chain;
//    'contract' sessions only when session chain == link chainId (else 403 CLAIM_WALLET_MISMATCH). claim preview/inbox apply the same rule.
// 6. Sessions issued before this round carry no proof kind and are rejected (401) -> the user signs in again once.
```

## CHANGED (wallet leftovers, 2026-12-04): wallet-bound claim links, labels, web claim/preview
```ts
// POST /bank/app/remittance/send (and webapp) recipient gains:
type Recipient = ... | { kind: 'wallet'; address: string }   // EVM; checksum or lowercase, bad mixed-case checksum -> 400 VALIDATION; never the sender's own wallet (400 VALIDATION)
// Web: wallet SESSION only -> 202 { approvalRequired, approvalId, summary } (typed data: action "Create a claim link for a wallet", recipient "Claim link for wallet 0x... [(a Suwappu user's wallet)]", amount). Telegram web session or unbound `claim`/username on web -> 403 MINIAPP_ONLY (unchanged). Mini App/agent: 200 with claimToken/claimPath like other claim links; boundRecipient.basis = 'wallet_address'.
// GET  /bank/app/remittance/claim/:token  now allowed on web (was MINIAPP_ONLY). Returns { claim: { eligible, reason?: 'wallet_required' | 'wallet_mismatch' | 'telegram_required' | ..., status, amountMinor, ... } }
// POST /bank/app/remittance/claim/:token  { choice: 'keep'; accountId?: string } -> wallet sessions ONLY and ONLY for a link bound to the session wallet. Telegram web -> 403 MINIAPP_ONLY.
//   Errors (403): CLAIM_WALLET_REQUIRED (Mini App / agent / non-wallet), CLAIM_WALLET_MISMATCH (another wallet), CLAIM_TELEGRAM_REQUIRED (wallet/web session on an unbound or telegram-bound link). Claimer must have an account (accountId) or one is opened.
// GET /bank/app/inbox for a wallet session lists wallet-bound links for that wallet (type 'claim_incoming'); telegram/username-bound links are not listed to wallet sessions.
// Approval summaries / typed-data `recipient` for sends to an address: "your connected wallet 0x...", "your Suwappu wallet 0x...", "Suwappu user 0x...", else the bare address.
// POST /bank/app/accounts/:id/sync-deposit now allowed for wallet AND Telegram web sessions (owner-scoped, rate limit 20/min per owner, idempotent): -> { success: true, creditedMinor: string, transfer: BankTransfer | null }
```

Design: `docs/plans/neobank-wallet-version.md`. api-ts only. MONEY-PATH + SECURITY (custody). Last updated: code written, `bun run check` green, live verification NOT yet run.

## Design as built
- Public routes `/bank/web-login/wallet/{challenge,verify}` (`src/routes/bankWalletLogin.ts`): bank web host gate, IP + global + per-address rate limits, body <= 16 KB (other web-login routes stay 4 KB).
- challenge stores a single-use nonce (`bank_wallet_login_nonces`, 192-bit, 5 min, sha256 of the exact EIP-4361 message, max 5 open per address). SIWE domain = PUBLIC host from new env `BANK_WEB_PUBLIC_HOST` (default `terminal.suwappu.bot`), never the request Host; uri = `https://<host>/bank`.
- verify: message must hash-equal the issued one; domain/uri/version/statement/chainId/address/expiry re-checked; nonce consumed by ONE conditional UPDATE (`consumed_at IS NULL AND expires_at > now`, exactly 1 row) BEFORE any RPC, so a nonce gets one signature attempt; then signature verification; RPC failure => 503, never valid.
- viem 2.55.10 API: `publicClient.verifyMessage({address, message, signature, mode:'eoa'})` (SIWE) and `publicClient.verifyTypedData(...)` (approvals). Both go through viem `verifyHash`: mode `eoa` tries ecrecover first (no RPC); otherwise the ERC-6492 universal validator is run by eth_call, which covers deployed ERC-1271 contracts AND undeployed ERC-6492-wrapped accounts (factory call simulated). viem returns false on `VerificationError`; any other error (RPC/timeout) throws and we answer 503. Public client uses the configured chain RPC (`rpcUrlFor(CHAIN_ID_TO_KEY[chainId])`, 8 s timeout, no retry). 6492 handling is confirmed from viem source; live check (d) pending.
- User resolve/create mirrors Python `/auth/turnkey/verify`: `wallets.address ILIKE addr` -> that wallet's user, else `users(telegram_id NULL, username 'web_'||addr[:8])` + `wallets(chain_type 'evm', provider 'external', name 'Connected Wallet', default, active)`; advisory lock per address.
- Session: same `suwappu_bank_web` cookie/`bank_web_sessions` row (new columns `auth_method`, `wallet_address`, `wallet_chain_id`); token claims `am:'wallet'`, `wa`, `wc`; 12h, cap 5, revocation as Telegram. `bankAuth` exposes `authMethod`, `walletAddress`, `walletChainId`; wallet-only users (no Telegram id) are accepted ONLY for wallet sessions.
- Approvals: `bank_web_approvals.requester_auth_method/requester_wallet` stored at creation (a pending identical request from a different wallet is not reused). `approve-wallet` rebuilds the EIP-712 typed data from the stored row, verifies the signature for the SESSION wallet on the SESSION chain, then runs the existing `decide(...,'approved')` with proof = sha256 of the signature in the unique `init_data_hash` slot. Consume-once path unchanged. `decline` from the owning wallet session needs no signature.
- Decision rules: wallet-created approval -> only a wallet session with the same address can fetch typed data / sign / decline (Mini App can still decide it when the owner has Telegram: same owner, unchanged behaviour). Telegram-web-created approval -> may be signed by a wallet session of the same user (documented allow). Telegram web session on approve-wallet/typed-data -> 403 `APPROVAL_WALLET_ONLY`.
- Wallet-only user opening an account: `POST /accounts` -> 409 `CUSTODY_WALLET_REQUIRED` (WP-W3 creates custody). Telegram notice is skipped when the user has no Telegram id (`notifyApproval`/`notifyWebSignIn` already return false).

## Types (exact)
```ts
type ApiError = { success: false; error: string; error_code: string; message: string }

// POST /bank/web-login/wallet/challenge   (public, bank web host only)
type ChallengeReq = { address: string; chainId: number }   // chainId in {1, 10, 137, 8453, 42161}
type ChallengeRes = {
  message: string        // EXACT EIP-4361 string: personal_sign it, send back unchanged
  nonce: string
  address: string        // EIP-55
  chainId: number
  domain: string
  uri: string            // https://<domain>/bank
  expiresAt: string      // ISO, now + 5 min
}
// POST /bank/web-login/wallet/verify      (public; sets cookie suwappu_bank_web)
type VerifyReq = { message: string; signature: `0x${string}` }   // signature <= 4096 bytes (6492 wrappers fit)
type VerifyRes = { success: true; sessionExpiresAt: string; authMethod: 'wallet'; walletAddress: string; walletChainId: number }

// GET /bank/app/session
type SessionRes =
  | { source: 'web'; sessionId: string; user: { displayName: string; handle?: string }; approvalsRequired: true;
      sessionExpiresAt?: string; authMethod: 'telegram' | 'wallet'; approvalMethod: 'telegram' | 'wallet';
      walletAddress?: string /* EIP-55, wallet only */; walletChainId?: number /* wallet only */ }
  | { source: 'miniapp'; user: { displayName: string; handle?: string }; approvalsRequired: false; approvalMethod: 'telegram' }
// wallet-only users: displayName is the short address (0x1234...abcd), no handle.

// GET /bank/app/approvals/:id/typed-data   (wallet sessions only)
type TypedDataRes = {
  success: true; approvalId: string; expiresAt: string
  typedData: {
    domain: { name: 'Suwappu Bank'; version: '1'; chainId: number }       // = session wallet chain
    types: { Approval: { name: string; type: string }[] }                  // approvalId,action,recipient,amount,amountMinor,asset,network,payingAccount: string; requestHash: bytes32; expiresAt: uint256; wallet: address
    primaryType: 'Approval'
    message: {
      approvalId: string; action: string; recipient: string; amount: string /* "1.00 USDC" */; amountMinor: string
      asset: string; network: string; payingAccount: string
      requestHash: `0x${string}`      // bytes32
      expiresAt: number               // uint256 unix seconds; pass BigInt(expiresAt) to viem signTypedData
      wallet: `0x${string}`           // session wallet, EIP-55
    }
  }
}
// POST /bank/app/approvals/:id/approve-wallet
type ApproveWalletReq = { signature: `0x${string}` }
type ApproveWalletRes = { success: true; approval: { id: string; kind: 'action'; status: 'approved'; expiresAt: string; decidedAt?: string; summary: unknown } }
// POST /bank/app/approvals/:id/decline  (wallet session of the approval's wallet, no body)  -> { success: true; approval: { ...; status: 'declined' } }
```
After `approved`, re-submit the original request with header `X-Bank-Approval: <approvalId>` (unchanged flow).

## Error codes (all `ApiError`)
- challenge: 400 `INVALID_ADDRESS`, `UNSUPPORTED_CHAIN`; 429 `RATE_LIMITED`, `LOGIN_BUSY`; 404 `NOT_FOUND` (wrong host).
- verify: 400 `WALLET_LOGIN_INVALID` (unknown / replayed / expired / tampered message or malformed signature: one code on purpose); 401 `WALLET_SIGNATURE_INVALID`; 429 `RATE_LIMITED`, `LOGIN_BUSY`; 503 `WALLET_VERIFY_UNAVAILABLE` (nonce is burned: request a NEW challenge); 404 wrong host.
- typed-data / approve-wallet / decline: 403 `APPROVAL_WALLET_ONLY` (not a wallet session), 403 `APPROVAL_WRONG_WALLET`, 404 `APPROVAL_NOT_FOUND`, 409 `APPROVAL_NOT_PENDING` (also expired/decided), 409 `SIGNATURE_REPLAY`, 401 `WALLET_SIGNATURE_INVALID`, 429 `RATE_LIMITED`, 503 `WALLET_VERIFY_UNAVAILABLE`.
- accounts: 409 `CUSTODY_WALLET_REQUIRED` on `POST /accounts` for a wallet-only user.

## Done / remaining
- Done (code, `bun run check` green): schema + drizzle 0056 + Python DDL `database/bank_ddl/wallet_login.py`, env `BANK_WEB_PUBLIC_HOST`, token claims, bankAuth, challenge/verify routes, session fields, policy entries, approval requester columns, typed-data / approve-wallet / decline, CUSTODY_WALLET_REQUIRED.
- Remaining: apply migration + restart local stack; live (a) EOA, (b) negatives, (c) ERC-1271; W2 (e); (d) ERC-6492; (f) regressions; check:openapi, check:mcp, env schema, SDK types, Python black/parse; empty-state checks for /summary /accounts /inbox /feed for a wallet-only user.
## Verified live (2026-12-03; local stack, plain Hardhat node chainId 8453, NO fork: the fork hung on upstream RPC via the proxy; script `scratchpad/live/w.ts`, `d.ts`)
- A EOA sign-in: PASS. EIP-4361 message (domain terminal.suwappu.bot, uri https://terminal.suwappu.bot/bank, v1, chain 8453, 192-bit nonce, issuedAt, expirationTime, statement) valid; cookie set; /bank/app/session = wallet/wallet; DB user (telegram_id NULL, `web_0x1dfea7` = Python `web_<addr[:8]>` on the lowercased 0x address) + wallet (external, 'Connected Wallet', lowercase, default) identical to Python; 2nd login same user; /summary /accounts /inbox /feed 200 empty. `POST /accounts` for a wallet-only web session answers 403 MINIAPP_ONLY (web sessions cannot open accounts at all), so 409 CUSTODY_WALLET_REQUIRED (BankLedgerService.ts:271) is NOT VERIFIED live.
- B negatives: PASS (altered domain/chainId/statement/address/nonce/uri 400; replay 400; expired 400; other key 401; other-address nonce 400; 4097-byte sig 400; chain 56 400; wrong Host 404; per-address and per-IP 429).
- C ERC-1271 (deployed minimal account): PASS owner accepted, session wallet = contract, non-owner 401. RPC dead -> was 401 (BUG, fixed: walletAuth.ts confirmRpcUp) -> now 503 WALLET_VERIFY_UNAVAILABLE.
- D ERC-6492 undeployed counterfactual (factory + wrapped sig via viem serializeErc6492Signature): PASS 200, account stays undeployed (simulation only).
- E approvals (EOA wallet and 1271 wallet, both mapped to seeded user A): PASS typed fields == server summary/row, other key / tampered amount / sig for X on Y 401, other wallet 404, Telegram web session 403 APPROVAL_WALLET_ONLY, decline works, expired 409, approve-wallet approved, replay 409, execute once (bank_transfers +1, resubmit no second). Ledger transfer is internal (DB), so no chain state needed.
- F: check.ts summary/feed ALL PASS; notifyApproval/notifyWebSignIn with NULL telegram id return false, no throw. v2.ts: 63 PASS / 5 FAIL, the failures (flexAuth 403 vs 401, g4 ledger +4 vs +2, idempotency VALIDATION_ERROR vs REQUEST_TOO_LONG) are in transfer/ledger/auth-policy code the wallet work does not touch and the (b) flexAuth one fails in the older v.out too: NOT triaged.
- Not verified: custodial on-chain execution (no fork), CUSTODY_WALLET_REQUIRED path, mobile/SDK typed-data types.
