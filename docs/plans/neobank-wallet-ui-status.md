# WP-W4 status: wallet connection layer + sign-in screen (terminal)

Design: `neobank-wallet-version.md` section 5. API contract: `neobank-wallet-api-status.md` (not read yet at time of this update; client is isolated in the "WP-W4" block of `terminal/src/lib/bankApi.ts` — `bankWalletLogin`, `bankWalletApprovals`, `WalletChallenge`, `WalletTypedData`).

STATE: built (`bun run build` green, tsc clean for bank files) and aligned to the verified API contract. Browser verification in progress; only scenarios marked PASS in the Verification section are verified.

## Items
| # | Item | State |
|---|---|---|
| 1 | Bank wallet list/config | written (`src/lib/bankWagmi.ts`, `bankWalletConfig.ts`); built |
| 2 | WalletConnect placeholder detection | written (id must be 32 hex chars, else option hidden + honest note); built |
| 3 | Sign-in screen (two equal choices, wallet flow + states) | written (`WebAuth.tsx`, `wallet/WalletSignIn.tsx`); built |
| 6 | CSP | analysed, no change needed so far (see below) |
| 4 | Session <-> wallet consistency, session bar, logout | written (`wallet/WalletSession.tsx`, `bankAuth.ts`, `useBankSession.ts`); built |
| 5 | Approve with wallet | written (`wallet/WalletApproval.tsx`, `ApprovalPanel.tsx`, `ConfirmSheet.tsx`); built |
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
| Anchorage Digital | RainbowKit `anchorageDigitalWallet`, its own named entry after Ledger. WalletConnect only: hidden when no real project id, and the sign-in help line names Anchorage and says WalletConnect isn't configured |
| Ambire | RainbowKit has no Ambire entry. Small named "Ambire" row (rdns `com.ambire.wallet`): uses the EIP-6963 provider when the extension announces itself, else shows an install note (extension or WalletConnect). No fake connector |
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
Finish scenarios; `bankWebCapabilities.ts` note; Ledger loader CSP check.

## Alignment to the API contract (task 1)
- Typed-data fetch unwraps `{typedData}`; uint256 fields (`expiresAt`) are converted to BigInt only; domain/types/primaryType/message otherwise exactly as returned. Challenge message signed byte for byte.
- Error codes mapped: WALLET_LOGIN_INVALID (expired), WALLET_SIGNATURE_INVALID, RATE_LIMITED/LOGIN_BUSY, 503 WALLET_VERIFY_UNAVAILABLE, APPROVAL_WRONG_WALLET, 409 not pending.
- MISMATCH FIXED: the client expected `hasAccount`/`telegramName` on `/bank/app/session`; the API sends neither. Wallet-only is now derived from the contract (displayName is the short address `0x1234...abcd`, no handle); `src/hooks/bank/useBankSession.ts`, `src/lib/bankAuth.ts`.

## WalletConnect id (task 3)
`VITE_WC_PROJECT_ID` is a Docker build ARG -> ENV (Dockerfile) fed by buildspec.yml; baked at build. Detection (`bankWalletConfig.ts`): 32 hex chars else not configured (empty, `demo`, `missing-see-docs`). Locally unset: modal fully usable for extension wallets and Coinbase; WalletConnect/Anchorage hidden.

## Verification
Harness: `scratchpad/design/wallet-ui/u.mjs` (Playwright, injected EIP-1193/6963 Test Wallet, viem signing in Node), real local API :8123, dev server :5411.
| Scenario | Result | Evidence |
|---|---|---|
| U1 sign-in choices + modal order | PASS (desktop+mobile) | two sections; order Test Wallet(once, EIP-6963) > MetaMask > Coinbase > OKX > Bitget > imToken > Ledger > More: Ambire, Browser Wallet; WC note shown |
| U2 connect + sign in, wallet-only home | PASS | challenge 200 / verify 200, "Your wallet" home |
| U10 Mini App unchanged | PASS | wallet chunk not loaded, no approval, transfer +1 |
| U6 log out -> sign-in screen | PASS (re-run this session, no reload) | sign-in screen, GET /bank/app/summary 401 |
| CRASH: reload while wallet connected, no bank session | FAIL, NOT YET FIXED | "Maximum update depth exceeded" (React #185) whole app falls to the error boundary. Dev build component stack: loop is inside RainbowKit's own `AccountModal` / `ConnectModal` (rendered by `RainbowKitProvider` in `components/bank/wallet/BankWalletProviderInner.tsx`), NOT in WalletSession/WalletSignIn/useBankSession. Trigger: the persisted connected account present at load; exactly 2 `eth_call` ENS reads hit the rejecting transport in `lib/bankWagmi.ts` (`rejectRead`), then a pure render loop with no further requests. Same with `reconnectOnMount` on or off, so it is not the reconnect setting. Normal connect (U2) does not loop. UPDATE after bisecting (code reverted, nothing changed): the earlier "2 eth_call" were from the pre-reload connect, not the loop. The loop needs the injected wallet to be ALREADY AUTHORISED on load (harness `__tw_auth`; real life: MetaMask already approved for the site): with `localStorage.__tw_auth` removed before reload the same page PASSES. After reload the wallet receives `eth_accounts`, `eth_accounts`, `eth_chainId` (something probes the authorised provider), wagmi status stays `disconnected`, and RainbowKit's `AccountModal`/`ConnectModal` loop in a `useSyncExternalStore` snapshot (`forceStoreRerender`). Ruled out (each tried, no effect): stripping persisted wagmi connections, stripping `recentConnectorId`, `reconnectOnMount` on/off, dropping the generic `injected` wallet. Not tried: pinning/upgrading wagmi 2.19.5 / @wagmi/core 2.22.1 / rainbowkit 2.2.11, or mounting RainbowKit modals only after the first user click. Repro: `BASE=http://localhost:5416 ONLY=DBG node u.mjs` against vite dev (`vite.cfg.mjs`). |
| U7 wallet approval, U9 Telegram web sign-in | cause NOT YET DIAGNOSED (err-U7.png / err-U9.png not yet inspected) | app-vs-harness verdict pending |
| U3-U5, U8, U11, U12 | NOT RUN | |
