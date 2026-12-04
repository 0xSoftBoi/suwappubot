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
| N2 | PARTIAL | wallet received exactly server `{to,data,value}` (viem adds `from`, nothing else); recipient +1,500,000; Confirmed shown; Activity row present but without a status pill (FAIL on that check, fixing) |
| N3 | PASS | one `/wallet/tx/transfer` response had its data recipient swapped; UI refused, wallet never called, no Confirm button |
| N4 | PASS | insufficient balance and zero address blocked; handle input gets the "address only" note |
| N5 | PASS | rejection -> "You declined... Nothing was sent", retry offered |
| N6 | PASS | address + QR + "Only send" warning on all 5 networks |
| N7 N8 N9 N10 N11 | NOT RUN yet | |

## Decisions
- Routes: /bank/wallet, /send, /receive, /pay, /activity, /open, /deposit (lazy chunk, wallet sessions only; Mini App never mounts them).
- `walletTx.ts assertTransfer` decodes the server `data` (viem erc20Abi): transfer(recipient, amount), exact length, value 0, `to` == token address (and == balances token address), chain and `from` match.
- Wallet-only = wallet session AND no Suwappu account (accounts query), not the display name alone.
- Handles are not resolved: the resolve endpoint returns no wallet address for a user, so Send takes an address only and says so.
