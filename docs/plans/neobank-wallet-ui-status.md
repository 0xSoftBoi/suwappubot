# WP-W4 status: wallet connection layer + sign-in screen (terminal)

Design: `neobank-wallet-version.md` section 5. API contract: `neobank-wallet-api-status.md` (not read yet at time of this update; client is isolated in the "WP-W4" block of `terminal/src/lib/bankApi.ts` — `bankWalletLogin`, `bankWalletApprovals`, `WalletChallenge`, `WalletTypedData`).

STATE: RainbowKit removed from /bank; own picker on plain wagmi. `bun run build` green, tsc clean for bank files. Browser verification (real local API) results in the Verification section; only PASS rows are verified.

## Items
| # | Item | State |
|---|---|---|
| 1 | Bank wagmi config + connectors | rewritten on plain wagmi (`src/lib/bankWagmi.ts`, `bankWalletConfig.ts`); built |
| 2 | WalletConnect placeholder detection | written (id must be 32 hex chars, else option hidden + honest note); built |
| 3 | Sign-in screen + own wallet picker | `WebAuth.tsx`, `wallet/WalletSignIn.tsx`, `wallet/WalletPicker.tsx`, `wallet/walletHooks.ts`; built |
| 6 | CSP | analysed, no change needed so far (see below) |
| 4 | Session <-> wallet consistency, session bar, logout | written (`wallet/WalletSession.tsx`, `bankAuth.ts`, `useBankSession.ts`); built |
| 5 | Approve with wallet | written (`wallet/WalletApproval.tsx`, `ApprovalPanel.tsx`, `ConfirmSheet.tsx`); built |
| 7 | "Your wallet" home | written (`wallet/WalletHome.tsx`, shown by BankShell for wallet sessions without `hasAccount: true`); `bankWebCapabilities.ts` not yet touched |

## Decisions
- The bank has its OWN wagmi config (`src/lib/bankWagmi.ts`, plain `createConfig` + wagmi connectors, `storage: null`) mounted lazily by `BankWalletProvider` -> `BankWalletProviderInner` (a bare `WagmiProvider`, `reconnectOnMount={false}`) in browser (web) mode only. **RainbowKit is not used anywhere under /bank**: no `RainbowKitProvider`, no RainbowKit modal. Cause of the old crash: RainbowKit's `AccountModal`/`ConnectModal` in a second provider nested in the terminal's own Wagmi+RainbowKit providers looped ("Maximum update depth exceeded") when an authorised wallet was present at load. Removing the provider removes the cause. The trading terminal (`wagmi.ts`, `AuthContext`, its wallet modal) is untouched.
- Nearest `WagmiProvider` wins, so every wagmi hook under /bank (`useAccount`, `useConnect`, `useSignMessage`, `useSignTypedData`, `useSwitchChain`, `disconnect(config)`) reads the BANK config. All bank wallet components render under `BankWalletProvider`.
- Wallet picker: `wallet/WalletPicker.tsx`, a bank `Sheet` (bottom sheet on phones, centred dialog on desktop) with `ListRow`s, `QRTile` for WalletConnect pairing, "Copy link", per-row spinner + Cancel, and plain-language errors (declined, locked, request already pending, not available). Lazy-loaded from `WalletSignIn`; connector code lives in the lazy provider chunk, so the Mini App loads none of it.
- No persisted wagmi connection. The bank remembers only `{id, name}` of the last wallet (`localStorage suwappu-bank.last-wallet`). Sign-in screen with no session: if that injected wallet is still authorised (`eth_accounts`, never prompts) it offers "Continue with {wallet} 0x12...ab" and "Use a different wallet"; nothing connects until a click. With a wallet session: `WalletSessionGuard` silently reconnects the same injected wallet if it still reports the session address; a different address ends the session ("Wallet changed - sign in again"); an unavailable wallet leaves the session readable and signing steps show "Reconnect wallet". Telegram web sessions ignore the wallet entirely (never connected or prompted).
- Chains: ethereum, base, polygon, arbitrum, optimism. No public RPC: every chain uses a rejecting `custom` transport.
- Coinbase: wagmi `coinbaseWallet` connector (version 4) with `preference: { options: 'smartWalletOnly', telemetry: false }`.
- Wallet icons: none hot-linked; EIP-6963 wallets use the icon they announce, named rows without a provider use a neutral monogram tile.

## Wallets: how each connects
| Wallet | How (plain wagmi connectors, no RainbowKit) |
|---|---|
| MetaMask | EIP-6963 `io.metamask` when announced, else `injected` pick of `window.ethereum` flagged MetaMask. Not installed: row disabled, "Not installed" |
| Coinbase Wallet | `coinbaseWallet` connector, smartWalletOnly: popup at keys.coinbase.com (ERC-1271/6492 signatures) |
| OKX Wallet | EIP-6963 `com.okex.wallet`, else `injected` on `window.okxwallet` |
| Bitget Wallet | EIP-6963 `com.bitget.web3`, else `injected` on `window.bitkeep.ethereum` |
| imToken | `injected` on `window.ethereum` when `isImToken` (its in-app browser); otherwise "Open this page in imToken" |
| Ledger | the existing hand-rolled wagmi connector `ledgerConnectKit` (`lib/ledgerConnectKit.ts`, Connect Kit loader from cdn.jsdelivr.net: Ledger extension, else Ledger Live). It is a plain wagmi connector (RainbowKit only appears in type imports there), so it works standalone. Real device/Live NOT tested here |
| Anchorage Digital | WalletConnect (one shared `walletConnect({showQrModal:false})` connector); the picker renders the pairing URI itself (`display_uri`) as a QR + Copy link, with "Connect from Anchorage Digital via WalletConnect". Disabled with "Needs WalletConnect setup" without a real `VITE_WC_PROJECT_ID` |
| Ambire | EIP-6963 `com.ambire.wallet` or `window.ethereum.isAmbire` (injected preferred); else WalletConnect when configured; else "Not installed" |
| WalletConnect ("Other wallets") | same connector, QR + Copy link; disabled without a project id |
| Other EIP-6963 wallets | listed once each after the named rows, deduplicated by rdns id; "Installed" |

## CSP additions (terminal/nginx.conf)
None so far. Reasons, from SDK source:
- Coinbase smart-wallet keys popup is `window.open` to keys.coinbase.com (not governed by connect-src/frame-src); COOP `same-origin-allow-popups` already permits the handshake. Telemetry is switched off (`cca-lite` already allowed). `rpc.wallet.coinbase.com` is only used for read RPC the bank never makes.
- Ledger Connect Kit loader: script from cdn.jsdelivr.net already in script-src (loader source check pending).
- OKX/Bitget/imToken injected: nothing. WalletConnect hosts already present.
- Permissions-Policy is `geolocation=(), microphone=(), camera=()`: does not block WebHID/WebUSB.

## Owner actions
- Set `VITE_WC_PROJECT_ID` (Reown project id, 32 hex chars) as the terminal production build arg. Until then the WalletConnect-backed rows (Anchorage, WalletConnect, Ambire fallback) are shown disabled with an honest note.
- Real hardware/custody/mobile wallets and the Coinbase popup can only be confirmed by people holding them.

## Requests for the API
- Session (`GET /bank/app/session`) fields used: `authMethod`, `walletAddress`, `walletChainId`, `approvalMethod`, optional `hasAccount` (wallet sessions with no Suwappu account), optional `telegramName`.
- Same-origin RPC proxy or server-side reads if the browser ever needs chain reads (none now).

## Remaining
Real-device checks (MetaMask/OKX/Bitget/imToken extensions, Ledger, Coinbase popup, Anchorage/WalletConnect) need holders and a real `VITE_WC_PROJECT_ID`. Ledger Connect Kit loader CSP check.

## Alignment to the API contract (task 1)
- Typed-data fetch unwraps `{typedData}`; uint256 fields (`expiresAt`) are converted to BigInt only; domain/types/primaryType/message otherwise exactly as returned. Challenge message signed byte for byte.
- Error codes mapped: WALLET_LOGIN_INVALID (expired), WALLET_SIGNATURE_INVALID, RATE_LIMITED/LOGIN_BUSY, 503 WALLET_VERIFY_UNAVAILABLE, APPROVAL_WRONG_WALLET, 409 not pending.
- MISMATCH FIXED: the client expected `hasAccount`/`telegramName` on `/bank/app/session`; the API sends neither. Wallet-only is now derived from the contract (displayName is the short address `0x1234...abcd`, no handle); `src/hooks/bank/useBankSession.ts`, `src/lib/bankAuth.ts`.

## WalletConnect id (task 3)
`VITE_WC_PROJECT_ID` is a Docker build ARG -> ENV (Dockerfile) fed by buildspec.yml; baked at build. Detection (`bankWalletConfig.ts`): 32 hex chars else not configured (empty, `demo`, `missing-see-docs`). Locally unset: modal fully usable for extension wallets and Coinbase; WalletConnect/Anchorage hidden.

## Verification
Harness: `scratchpad/design/wallet-ui/v.mjs` (copy of `u.mjs` + V0 cases; Playwright, injected EIP-1193/6963 Test Wallet, viem signing in Node), REAL local API :8123, Hardhat 8453 :8545, Postgres :5433, vite dev :5416 (`vite.cfg.mjs`). Screenshots in `scratchpad/design/wallet-ui/` (`u1-d-2-modal.png`, `u1-m-2-modal.png`, `v0a-1-continue*.png`, `u2-*`, `u5-changed`, `u6-loggedout`, `u7-*`, `u8-1-rejected`, `v0b-changed`, `v0c-no-wallet`, `terminal-modal`/`u11-terminal-modal`), 1440x900 and 390x844.
Causes of the two earlier failures: **U7** was the crash (the wallet sign-in it depended on never rendered); **U9** was a harness bug: the dev proxy regex `^/bank/(app|web-login)` also matched the page route `/bank/approve/...` and forwarded it to the API (404 text). Fixed in `vite.cfg.mjs` (`.../`). Not an app bug.
| ID | Scenario | Result | Evidence |
|---|---|---|---|
| V0 | pre-authorised wallet, reload /bank, no session | FAIL->FIXED (PASS) | V0a: sign-in screen with "Continue with Test Wallet 0x...", no wallet prompt before click (only `eth_accounts`/`eth_chainId`), connects on click and signs in; V0a2 (authorised, nothing remembered): plain "Connect wallet", no crash; 0 error-boundary / "Maximum update depth" messages |
| V0b | wallet session, wallet reports another address on load | PASS | summary 200 -> 401, "Wallet changed - sign in again" |
| V0c | wallet session, no wallet present | PASS | session still 200, "Your wallet" home readable |
| V0d | Telegram web session + authorised wallet, reload | PASS | still signed in as Alice, no crash, wallet only read via `eth_accounts` (never `eth_requestAccounts`, never connected) |
| V1 | picker rows + statuses | PASS | order MetaMask, Coinbase, OKX, Bitget, imToken, Ledger, Anchorage, Ambire, WalletConnect, then Test Wallet once ("Installed"); WalletConnect-backed rows disabled "Needs WalletConnect setup" (no project id locally). Not run: enabled WC QR (needs a project id) |
| V2 | connect Test Wallet -> Sign in -> wallet home | PASS | challenge 200 / verify 200, "Your wallet" |
| V3 | reject signature (4001) -> retry | PASS | "You declined...", Try again signs in |
| V4 | unsupported chain -> switch before challenge | PASS | sign-in disabled, no challenge call, switch to Base works |
| V5 | `accountsChanged` while signed in | PASS | /bank/app/summary 200 -> 401, "Wallet changed" |
| V6 | logout -> sign-in; reload | PASS | sign-in screen, summary 401, reload no crash (V0a/V0b/V0c reloads) |
| V7 | wallet approval, 1 USDC to @bob_b (wallet resolves to user A) | PASS | typed data has recipient, amount, paying account; bank_transfers +1 and still +1 after 4 s (executes once) |
| V8 | reject typed data -> retry | PASS | "Try again in your wallet" then executes, +1 |
| V9 | Telegram web sign-in end to end, extension present unused | PASS (after harness fix) | signed in as Alice, no wallet approve button, Mini App approval, transfers +1 |
| V10 | Mini App: no wallet code | PASS | wallet chunk not requested, no approval, normal send +1 |
| V11 | trading terminal modal outside /bank | PASS | lists MetaMask, Ledger, Coinbase Wallet, WalletConnect, Rainbow |
| V12 | console | PASS | 0 error-boundary / update-depth / unhandled messages across all scenarios run. Third-party noise only: Ledger Connect Kit from jsdelivr logs a WalletConnect "Project not found" (no real id), and some 4xx resource lines |
NOT RUN: real extensions/devices, Coinbase popup, enabled WalletConnect QR / Anchorage pairing (no project id), Ledger on a device.
Run notes: all rows above were run against the local API after its ~00:40 UTC restart (final API code). After the last cosmetic copy change in `WalletPicker.tsx` (shorter row notes) only V1, V2, V0a, V3, V5, V6 were re-run; the rest passed on the identical logic just before it. V0d shows the sign-in screen reads `eth_accounts` (no prompt) even in a Telegram session before the session resolves; it never connects.
