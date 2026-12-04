# WP-W5 status: "Your wallet" screens for wallet-only sign-in (terminal)

MONEY-PATH + SECURITY. Web only (never loaded in the Mini App). Design: neobank-wallet-version.md section 3. API: neobank-wallet-custody-status.md.

STATE: code built, tsc clean, build green; live verification in progress (see below).

## Plan / items
| # | Item | State |
|---|---|---|
| 1 | Home (Your wallet + Suwappu account, two separate sections) | planned |
| 2 | Send from wallet (review, decode-and-assert, sign, record, poll) | planned |
| 3 | Receive (address + QR per network) | planned |
| 4 | Pay an invoice from wallet (public page + paste page) | planned |
| 5 | Wallet activity | planned |
| 6 | Opt-in + deposit | planned |
| 7 | Navigation + capability map | planned |
| 8 | Live verification N1..N11 | planned |

## Decisions
- Routes: /bank/wallet, /send, /receive, /pay, /activity, /open, /deposit (lazy chunk, wallet sessions only).
- Safety check (defence in depth): `walletTx.ts assertTransfer` decodes the server's `data` with viem `decodeFunctionData(erc20Abi)`, requires transfer(recipient, amount), no extra bytes, value 0, `to` == token address, chainId match.
- Wallet-only means: wallet session AND no Suwappu account (accounts query), not the displayName heuristic alone.
