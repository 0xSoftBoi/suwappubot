# Suwappu Bank with just a wallet: API status (WP-W1 sign-in, WP-W2 approve with the wallet)

Design: `docs/plans/neobank-wallet-version.md`. api-ts only. MONEY-PATH + SECURITY (custody).

## Design as built
- Public routes under `/bank/web-login/wallet/*` (bank web host gate, IP + global + per-address limits, body <= 16 KB).
- challenge stores a single-use nonce row (`bank_wallet_login_nonces`, 5 min, sha256 of the exact EIP-4361 message). Domain is the PUBLIC host (`BANK_WEB_PUBLIC_HOST`, default `terminal.suwappu.bot`), never the request Host.
- verify: message must be byte-identical (hash) to the issued one; nonce consumed by ONE conditional UPDATE before any RPC (1 attempt per nonce); signature checked with viem `verifyMessage` (EOA via ecrecover, ERC-1271 deployed accounts, ERC-6492 undeployed accounts via the universal validator eth_call) on the RPC of the message chain; RPC failure = 503, never valid.
- User resolve/create mirrors Python `/auth/turnkey/verify`: `wallets.address ILIKE addr` -> that user, else `users(telegram_id NULL, username 'web_'||addr[:8])` + `wallets(chain_type 'evm', provider 'external', name 'Connected Wallet', default, active)`. Serialised by an advisory lock per address.
- Same `suwappu_bank_web` cookie / `bank_web_sessions` row; new columns `auth_method`, `wallet_address`, `wallet_chain_id`; token claims `am:'wallet'`, `wa`, `wc`. 12h, cap 5, revocation unchanged. Telegram notice only if the user has a Telegram id.
- Approvals: `bank_web_approvals.requester_auth_method` / `requester_wallet` stored at creation. `approve-wallet` rebuilds EIP-712 typed data from the stored row, verifies the signature for the session wallet on the session chain (EOA/1271/6492), then runs the existing `decide(..., 'approved')` with proof = sha256 of the signature in the existing unique `init_data_hash` slot. Consume-once path is unchanged.
- Decision rules: approval requested by a WALLET session -> only a wallet session with the same wallet address can sign/decline it (the Mini App can also decide it when the owner has Telegram: same owner, unchanged). Approval requested by a Telegram-approved web session -> may be signed by a wallet session of the same user (the wallet is linked to that user by construction). A Telegram web session can never use approve-wallet.
- Wallet-only users have no custody account yet (WP-W3): `POST /accounts` -> 409 `CUSTODY_WALLET_REQUIRED`.

## Types (exact)
```ts
type ApiError = { success: false; error: string; error_code: string; message: string }

// POST /bank/web-login/wallet/challenge   (public, bank web host only)
type ChallengeReq = { address: string; chainId: number }   // chainId: one of the bank EVM chains (1,10,137,8453,42161)
type ChallengeRes = {
  message: string        // EXACT EIP-4361 string to sign with personal_sign; send it back unchanged
  nonce: string
  address: string        // EIP-55
  chainId: number
  domain: string
  uri: string            // https://<domain>/bank
  expiresAt: string      // ISO
}
// errors: 400 INVALID_ADDRESS | UNSUPPORTED_CHAIN | INVALID_JSON, 429 RATE_LIMITED | LOGIN_BUSY

// POST /bank/web-login/wallet/verify      (public; sets cookie suwappu_bank_web)
type VerifyReq = { message: string; signature: `0x${string}` }   // signature <= 4096 bytes (6492 wrappers allowed)
type VerifyRes = { success: true; sessionExpiresAt: string; authMethod: 'wallet'; walletAddress: string; walletChainId: number }
// errors: 400 WALLET_LOGIN_INVALID (unknown/replayed/expired/tampered message, one code on purpose),
//         401 WALLET_SIGNATURE_INVALID, 429 RATE_LIMITED | LOGIN_BUSY, 503 WALLET_VERIFY_UNAVAILABLE (retry with a NEW challenge)

// GET /bank/app/session
type SessionRes =
  | { source: 'web'; sessionId: string; user: { displayName: string; handle?: string }; approvalsRequired: true;
      sessionExpiresAt?: string; authMethod: 'telegram' | 'wallet'; approvalMethod: 'telegram' | 'wallet';
      walletAddress?: string; walletChainId?: number }
  | { source: 'miniapp'; user: { displayName: string; handle?: string }; approvalsRequired: false; approvalMethod: 'telegram' }

// GET /bank/app/approvals/:id/typed-data   (wallet session; 403 APPROVAL_WALLET_ONLY / 404 APPROVAL_NOT_FOUND / 409 APPROVAL_NOT_PENDING)
type TypedDataRes = {
  success: true
  approvalId: string
  expiresAt: string
  typedData: {
    domain: { name: 'Suwappu Bank'; version: '1'; chainId: number }
    types: { Approval: { name: string; type: string }[] }
    primaryType: 'Approval'
    message: {
      approvalId: string; action: string; recipient: string; amount: string; amountMinor: string; asset: string
      network: string; payingAccount: string; requestHash: `0x${string}`   // bytes32
      expiresAt: number                                                    // uint256, unix seconds: pass BigInt(...) to viem
      wallet: `0x${string}`                                                // address
    }
  }
}
// POST /bank/app/approvals/:id/approve-wallet
type ApproveWalletReq = { signature: `0x${string}` }
type ApproveWalletRes = { success: true; approval: { id: string; kind: 'action'; status: 'approved'; expiresAt: string; decidedAt?: string; summary: unknown } }
// errors: 403 APPROVAL_WALLET_ONLY | APPROVAL_WRONG_WALLET, 404, 409 APPROVAL_NOT_PENDING | SIGNATURE_REPLAY,
//         401 WALLET_SIGNATURE_INVALID, 429 RATE_LIMITED, 503 WALLET_VERIFY_UNAVAILABLE
// POST /bank/app/approvals/:id/decline  : wallet session of the approval's wallet (no signature) or Mini App -> { success: true; approval }
```
After `approved`, re-submit the original request with header `X-Bank-Approval: <approvalId>` (unchanged).

## Done
(updating below)

## Remaining
Everything: implementation and live verification in progress.
