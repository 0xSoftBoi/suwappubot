# WP-W4 status: wallet connection layer + sign-in screen (terminal)

Design: `neobank-wallet-version.md` section 5. API contract: `neobank-wallet-api-status.md` (not read yet at time of this update; client is isolated in the "WP-W4" block of `terminal/src/lib/bankApi.ts` — `bankWalletLogin`, `bankWalletApprovals`, `WalletChallenge`, `WalletTypedData`).

STATE: code written for items 1-7, NOT yet built or run. Nothing below is verified until the Verification section says so.

## Items
| # | Item | State |
|---|---|---|
| 1 | Bank wallet list/config | written (`src/lib/bankWagmi.ts`, `bankWalletConfig.ts`); unbuilt |
| 2 | WalletConnect placeholder detection | written (id must be 32 hex chars, else option hidden + honest note); unbuilt |
| 3 | Sign-in screen (two equal choices, wallet flow + states) | written (`WebAuth.tsx`, `wallet/WalletSignIn.tsx`); unbuilt |
| 6 | CSP | analysed, no change needed so far (see below) |
| 4 | Session <-> wallet consistency, session bar, logout | written (`wallet/WalletSession.tsx`, `bankAuth.ts`, `useBankSession.ts`); unbuilt |
| 5 | Approve with wallet | written (`wallet/WalletApproval.tsx`, `ApprovalPanel.tsx`, `ConfirmSheet.tsx`); unbuilt |
| 7 | "Your wallet" home | written (`wallet/WalletHome.tsx`, shown by BankShell for wallet sessions without `hasAccount: true`); `bankWebCapabilities.ts` not yet touched |

## Decisions
- Bank has its OWN wagmi config, mounted lazily by `BankWalletProvider` in browser (web) mode only around `BankRoutes`. Trading terminal `wagmi.ts`, `AuthContext`, wallet modal untouched. Separate wagmi storage key `suwappu-bank`. The Mini App never loads it.
- Chains: ethereum, base, polygon, arbitrum, optimism.
- No public RPC. No same-origin RPC proxy exists in nginx.conf or the terminal, so every chain uses a rejecting `custom` transport (wagmi makes no reads of its own; wallet calls go via the wallet's provider).
- Coinbase: RainbowKit's `coinbaseWallet` reads a shared mutable `preference`, so the bank builds its own wallet entry on wagmi's `coinbaseWallet` connector (version 4) with `preference: { options: 'smartWalletOnly' }` (verified in @coinbase/wallet-sdk 4.3.6 `Preference.options` and @wagmi/connectors 6.2.0).
- Without a WalletConnect id, QR/mobile paths are stripped from OKX/Bitget/imToken/MetaMask so the modal shows install instead of a broken pairing.

## Wallets: how each connects
| Wallet | How |
|---|---|
| MetaMask | RainbowKit `metaMaskWallet`: injected extension; mobile via WalletConnect |
| Coinbase Wallet | wagmi coinbase connector, smartWalletOnly: popup at keys.coinbase.com (ERC-1271/6492 signatures) |
| OKX Wallet | RainbowKit `okxWallet`: injected; mobile QR via WalletConnect |
| Bitget Wallet | RainbowKit `bitgetWallet`: injected; mobile via WalletConnect |
| imToken | RainbowKit `imTokenWallet`: mobile app via WalletConnect |
| Ledger | existing `ledgerConnectKitWallet` (Connect Kit loader from cdn.jsdelivr.net: extension, else Ledger Live over WalletConnect) |
| WalletConnect | RainbowKit `walletConnectWallet`, shown only when a real project id exists |
| Anchorage Digital | no branded connector (RainbowKit has an `anchorageDigitalWallet`, deliberately not used); connects via WalletConnect; helper line on the sign-in screen |
| Ambire | RainbowKit has no named Ambire wallet. Reachable via EIP-6963 (extension) and via WalletConnect (mobile) |
| Other injected | EIP-6963 discovery (wagmi 2.19.5 `multiInjectedProviderDiscovery` defaults true) + `injectedWallet` under "More"; duplicate check pending in Playwright |

## CSP additions (terminal/nginx.conf)
None so far. Reasons, from SDK source:
- Coinbase smart-wallet keys popup is `window.open` to keys.coinbase.com (not governed by connect-src/frame-src); COOP `same-origin-allow-popups` already permits the handshake. Telemetry is switched off (`cca-lite` already allowed). `rpc.wallet.coinbase.com` is only used for read RPC the bank never makes.
- Ledger Connect Kit loader: script from cdn.jsdelivr.net already in script-src (loader source check pending).
- OKX/Bitget/imToken injected: nothing. WalletConnect hosts already present.
- Permissions-Policy is `geolocation=(), microphone=(), camera=()`: does not block WebHID/WebUSB.

## Owner actions
- Set `VITE_WC_PROJECT_ID` (Reown project id, 32 hex chars) as the terminal production build arg. Until then WalletConnect is hidden ("WalletConnect isn't configured yet") and Anchorage / Ledger Live / mobile QR cannot connect.
- Real hardware/custody/mobile wallets and the Coinbase popup can only be confirmed by people holding them.

## Requests for the API
- Session (`GET /bank/app/session`) fields used: `authMethod`, `walletAddress`, `walletChainId`, `approvalMethod`, optional `hasAccount` (wallet sessions with no Suwappu account), optional `telegramName`.
- Same-origin RPC proxy or server-side reads if the browser ever needs chain reads (none now).

## Remaining
Read API status and align; build; tsc check; Playwright with injected test wallet; screenshots; `bankWebCapabilities.ts` note; finish CSP check of Ledger loader.
