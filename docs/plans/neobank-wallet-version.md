# Suwappu Bank with just a wallet (design)

Owner decisions (2026-12-03): custody = **both, user chooses**; sign-in = **wallet and Telegram
side by side, equal**. Target wallets: MetaMask, OKX Wallet, Ledger, WalletConnect, Bitget Wallet,
Anchorage Digital, imToken, Ambire, Coinbase Smart Wallet.

A person arrives at `terminal.suwappu.bot/bank` with only a wallet and can use the bank.
Telegram is never required. Everything built for the Telegram web sign-in stays.

## What exists (recon, verify before relying on it)
- terminal: wagmi + viem 2 + RainbowKit + Ledger Connect Kit; `src/lib/wagmi.ts` (connectors:
  MetaMask, Ledger, Coinbase, WalletConnect, Rainbow, injected; `VITE_WC_PROJECT_ID` — production
  value is a placeholder, so WalletConnect does not work in production today).
- Python: wallet sign-in for the trading terminal (`/auth/turnkey/challenge|verify`,
  ERC-1271 + ERC-6492 aware), creates wallet-only users (`users.telegram_id` NULL,
  `wallets.wallet_provider = 'external'`).
- api-ts: bank web session (`suwappu_bank_web` cookie, `bank_web_sessions`, `bankAuth`),
  approvals (`bank_web_approvals`: strict parse → hash → server summary → decide → consume once),
  asset registry (USDC/USDT/EURC on ethereum, base, polygon, arbitrum, optimism; Solana).
- Gaps: no wallet sign-in for the bank session; approvals can only be decided in the Mini App;
  a custodial bank account needs a Turnkey custody wallet; several paths assume a Telegram id.

## 1. Wallet sign-in (WP-W1, api-ts)
- `POST /bank/web-login/wallet/challenge {address, chainId}` → EIP-4361 (Sign-In with Ethereum)
  message: domain = the bank web host, uri, version 1, chainId, single-use nonce (stored
  server-side, 5 min), issuedAt, expirationTime, statement "Sign in to Suwappu Bank. This does
  not move funds." Same host gate and rate limits as the Telegram web login.
- `POST /bank/web-login/wallet/verify {message, signature}` → verify with a viem public client
  for the message's chain: EOA (ecrecover), deployed smart accounts (ERC-1271) and undeployed
  smart accounts (ERC-6492) — required for Coinbase Smart Wallet, Ambire, Safe-style custody
  (Anchorage via WalletConnect). Nonce consumed atomically. Domain/uri/chainId/expiry checked.
- Resolves the user by wallet address (same `wallets` table the terminal sign-in uses); creates a
  wallet-only user when none exists (no Telegram id). Mints the SAME bank web session
  (`signBankWebToken`, `bank_web_sessions`) with `auth_method = 'wallet'`, `wallet_address`,
  `wallet_chain_id`. Telegram-approved sessions get `auth_method = 'telegram'`.
- A session's wallet is fixed for its lifetime. Account or chain change in the wallet that no
  longer matches → the UI signs out.
- Linking: a Telegram user can link a wallet (signature while signed in via Telegram; approved in
  the Mini App) and a wallet user can link Telegram later. Not required for launch of W1.

## 2. Approve with the wallet (WP-W2, api-ts)
- For `auth_method = 'wallet'` sessions, an approval is decided by an EIP-712 typed-data
  signature from the session's wallet, not in the Mini App.
- Typed data (domain: name "Suwappu Bank", version "1", chainId = session chain; no
  verifyingContract): `Approval { approvalId, action, recipient, amount, asset, network,
  payingAccount, requestHash, expiresAt }` — every field is the server-built summary the user
  already sees (what-you-see-is-what-you-sign now holds inside the wallet's own prompt), and
  `requestHash` is the stored hash of the strictly parsed request.
- `GET /bank/app/approvals/:id/typed-data` (owner + wallet session only) returns exactly what to
  sign; `POST /bank/app/approvals/:id/approve-wallet {signature}` verifies (EOA / 1271 / 6492)
  against the session wallet and the stored approval, then marks it approved. Consume-once and
  everything after it are unchanged.
- Telegram sessions keep Mini App approval. A user with both can use either method that matches
  their session.

## 3. Two ways to hold money (WP-W3 api, WP-W5 ui)
- **Your wallet (non-custodial, the default for a wallet sign-in):** nothing is held by Suwappu.
  Balances are read by the server from chain for the session wallet across supported assets
  (`GET /bank/app/wallet/balances`, with block number and as-of). Send / pay an invoice are
  transactions the wallet signs (the server supplies token address, decimals and, for invoices,
  the exact tagged amount and pay-to address; the client never invents them). Receive = the
  wallet's own address. Activity = on-chain transfers of supported assets for the wallet.
  No approvals are involved: the wallet's own confirmation is the approval.
- **Suwappu account (custodial, opt-in):** "Open a Suwappu account" creates the custody wallet
  for the wallet-only user and a bank account owned by that user. Deposit = transfer from the
  connected wallet to the account's deposit address. Then every existing bank feature applies,
  with wallet-signature approvals (section 2). Withdraw defaults to the signing wallet.
- The UI always shows which mode a balance belongs to; totals are never mixed.
- Features that need a Suwappu account (earn, credit, payroll, cards, claim links, escrow,
  streams) say so and offer the opt-in.

## 4. No Telegram assumed (part of WP-W3)
- Notifications: null Telegram id is not an error; wallet users see approvals in the web UI.
- Recipients: resolve by Suwappu handle, linked wallet address, or raw address.
- Claim links to an @username still require Telegram to claim; wallet users can receive by
  address or by a claim link bound to a wallet address (signature at claim time).

## 5. Wallets (WP-W4, terminal)
- Sign-in screen: "Connect wallet" and "Sign in with Telegram" side by side.
- RainbowKit wallet list in this order: MetaMask, Coinbase Wallet (smart wallet enabled), OKX,
  Bitget, imToken, Ledger, WalletConnect (covers Anchorage Digital, Ledger Live, imToken and
  Bitget mobile, Ambire mobile), plus any EIP-6963 injected wallet (Ambire extension, others).
- Chains limited to the bank's EVM chains. RPC reads go through the bank API, not public RPCs.
- CSP: allow exactly the hosts these connectors need (WalletConnect relay/verify, Coinbase
  keys popup, Ledger); nothing broader.
- Needs from the owner: a WalletConnect (Reown) project id for production
  (`VITE_WC_PROJECT_ID`); without it WalletConnect, and therefore Anchorage / Ledger Live /
  mobile wallets, will not connect.

## 6. Verification
- Local real stack + fork of Base: an injected test-key wallet (EIP-1193 provider in the test
  browser) for the EOA path; a deployed smart account on the fork for ERC-1271; an undeployed
  counterfactual account for ERC-6492. Sign in, approve with a typed signature, non-custodial
  send, opt-in and deposit, custodial send with wallet approval.
- Security audit + money-path review before merge; production checks after deploy.
- Real wallets (hardware Ledger, Anchorage, mobile apps) can only be confirmed by people who
  hold them.
