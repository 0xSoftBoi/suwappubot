# WP-W4 status: wallet connection layer + sign-in screen (terminal)

Design: `neobank-wallet-version.md` section 5. API contract: `neobank-wallet-api-status.md` (NOT present when this started; the client is coded against the design and isolated in `terminal/src/lib/bankWalletApi.ts` so it is easy to align).

## Plan / decisions
- Bank gets its OWN wagmi config (`src/lib/bankWagmi.ts`) mounted by `components/bank/wallet/BankWalletProvider.tsx` only in web mode around the bank routes. The trading terminal's `src/lib/wagmi.ts`, `AuthContext` and its wallet modal are untouched. Separate wagmi storage key (`suwappu-bank`), so bank connect/disconnect never touches the trading terminal's wagmi state. The Mini App never mounts it.
- Chains: ethereum, base, polygon, arbitrum, optimism.
- Transports: no public RPC. No same-origin RPC proxy exists (nginx.conf / terminal src: none), so every chain uses a rejecting `custom` transport: wagmi never makes its own reads; wallet-driven calls (accounts, sign, switch chain) go through the wallet's provider. Reads go through the bank API.
- Wallet list order and how each connects: see table below.

## Wallets
| Wallet | How it connects |
|---|---|
| MetaMask | RainbowKit `metaMaskWallet`: injected extension; mobile via WalletConnect |
| Coinbase Wallet | wagmi `coinbaseWallet` v4 connector, `preference: { options: 'smartWalletOnly' }` (option verified in @coinbase/wallet-sdk 4.3.6 `Preference.options` and wagmi connectors 6.2.0). Popup at keys.coinbase.com. Smart-wallet signatures are ERC-1271/6492 (server verifies) |
| OKX Wallet | RainbowKit `okxWallet`: injected; mobile QR via WalletConnect |
| Bitget Wallet | RainbowKit `bitgetWallet`: injected; mobile via WalletConnect |
| imToken | RainbowKit `imTokenWallet`: mobile app via WalletConnect |
| Ledger | existing `ledgerConnectKitWallet` (Ledger Connect Kit loader from cdn.jsdelivr.net: extension, else Ledger Live over WalletConnect) |
| WalletConnect | RainbowKit `walletConnectWallet`; covers Anchorage Digital, Ledger Live, mobile wallets. Hidden when no valid project id |
| Anchorage Digital | no branded connector (RainbowKit does ship an `anchorageDigitalWallet`, not used per brief); connects through WalletConnect. Helper line on the sign-in screen |
| Ambire | RainbowKit has NO named Ambire wallet. Reachable via EIP-6963 (extension announces itself) and via WalletConnect (mobile) |
| Other injected | EIP-6963 discovery (`multiInjectedProviderDiscovery` defaults to true in wagmi 2.19.5 `createConfig`) |

## CSP additions (terminal/nginx.conf)
(filled in below once verified)

## Owner actions
- Set `VITE_WC_PROJECT_ID` (Reown/WalletConnect project id) as a build arg for the terminal in production. Until then WalletConnect is hidden with "WalletConnect isn't configured yet"; Anchorage Digital, Ledger Live and mobile-wallet QR flows cannot connect; OKX/Bitget/imToken/MetaMask work only as installed browser extensions.
- Real hardware/custody wallets (Ledger device, Anchorage, mobile apps, Coinbase Smart Wallet popup) can only be confirmed by people holding them.

## Requests for the API
- Same-origin RPC proxy or server-side reads if the UI ever needs chain reads in the browser (none required now).

## Done / remaining
(see end of file; updated as work proceeds)
