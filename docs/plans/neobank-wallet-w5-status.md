# WP-W5 status: "Your wallet" screens for wallet-only sign-in (terminal)

MONEY-PATH + SECURITY. Web only (never loaded in the Mini App). Design: neobank-wallet-version.md section 3. API: neobank-wallet-custody-status.md.

STATE (updated after the first scenario batch): all items written; `cd terminal && bun run build` green; tsc filter for bank files empty. Live verification partly run (below). Nothing is claimed verified unless it has a row marked PASS.

## Local stack (brought up this session)
- Postgres :5433 (data dir /var/lib/pgbank/data survived, started with ssl=on): UP.
- Hardhat node chainId 8453 :8545 from `hh/hardhat.nofork.config.js` (plain node, no fork): UP. Test ERC-20 `hardhat_setCode`d at the Base USDC address by `scratchpad/live/w5setup.ts` (script only, no product override).
- Signer :8099: UP. api-ts :8123 from source via `restart.sh` with ETH_RPC_URL and POLYGON_RPC_URL pointed at a closed port (dead-RPC case). Arbitrum/Optimism are read from the real public RPCs through the proxy.
- Seeded invoice by user B (slug in `scratchpad/live/w5-setup.json`), published via the API helper.
- Vite dev :5416 (`scratchpad/design/wallet-ui/vite.cfg.mjs`). Script: `scratchpad/design/wallet-ui/w5.mjs`; screenshots in `scratchpad/design/wallet-w5/`.

## Items
| # | Item | State |
|---|---|---|
| 1 | Home (Your wallet / Suwappu account, separated) | written, N1 PASS |
| 2 | Send (review, decode-and-assert, sign, record, poll) | written, N2/N3/N4/N5 run |
| 3 | Receive | written, N6 PASS |
| 4 | Pay an invoice (public page + paste page) | written, N7 NOT RUN yet |
| 5 | Wallet activity | written; N2 found the status pill missing (fixing) |
| 6 | Opt-in + deposit | written, N8/N9 NOT RUN yet |
| 7 | Navigation + capability map | written, N9/N10 NOT RUN yet |
| 8 | Exact base-unit numbers | formatMinor/parseToMinor/BigInt only |

## Scenarios
| ID | Result | Evidence |
|---|---|---|
| N1 | PASS | UI base-unit balance == direct balanceOf (123456789); block + age line shown; Ethereum shows "Can't read Ethereum right now", no zero |
| N2 | PASS (re-run) | exact server {to,data,value} to wallet; recipient +1,500,000; Confirmed + Activity row with status pill (data-status) and explorer link. The pill was already in WalletActivity.tsx; the earlier miss came from a stale build |
| N3 | PASS | one `/wallet/tx/transfer` response had its data recipient swapped; UI refused, wallet never called, no Confirm button |
| N4 | PASS | insufficient balance and zero address blocked; handle input gets the "address only" note |
| N5 | PASS | rejection -> "You declined... Nothing was sent", retry offered |
| N6 | PASS | address + QR + "Only send" warning on all 5 networks |
| N1 (re-run) | PASS | after E2 fix: 'For fees: 100 ETH' at 390 (looked at screenshot, layout OK) |
| N7 | PASS | new invoice q7xmHWK4Qv9J3491 (2500356 tagged): decode-and-assert ok, wallet got server tx, pay-to +2500356 on chain, page shows Confirmed + explorer link; local matcher marked invoice paid within ~2 min with exactly 1 bank_invoice_payments row (2500356) = credited once. The paste page ('Pay an invoice') NOT RUN |
| N8 | PASS | typed data states 'held by Suwappu', no funds move; end state designed 'Can't open accounts right now' |
| N9 | PARTIAL | wallet-only: Earn/Cards/Payroll/Get paid 'Needs a Suwappu account' + opt-in, no toast; wallet->user A: two sections, deposit decoded to A's address, 2 USDC; sync-deposit POST 200, final text Confirmed. Account credit amount and custodial send 'your connected wallet' label NOT VERIFIED (not run) |
| N10 | PARTIAL | Mini App PASS (wallet UI absent, wallet chunk not requested, /bank/send renders). Telegram web session NOT RUN |
| N11 | PARTIAL | no PAGEERR / Maximum update depth in the runs above; not audited per scenario beyond that |
| E1 | PARTIAL | 390 home viewed OK; Send/Review/Result/Activity at 390 not viewed |
| E2 | FIXED | WalletHome.tsx nativeAmt(): '100 ETH', up to 6 decimals trimmed, dust '<0.000001' |

## Decisions
- Routes: /bank/wallet, /send, /receive, /pay, /activity, /open, /deposit (lazy chunk, wallet sessions only; Mini App never mounts them).
- `walletTx.ts assertTransfer` decodes the server `data` (viem erc20Abi): transfer(recipient, amount), exact length, value 0, `to` == token address (and == balances token address), chain and `from` match.
- Wallet-only = wallet session AND no Suwappu account (accounts query), not the display name alone.
- Handles are not resolved: the resolve endpoint returns no wallet address for a user, so Send takes an address only and says so.
