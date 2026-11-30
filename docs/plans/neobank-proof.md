# Suwappu Bank independent proof (local stack)

Read-only derivation of every served figure from raw PostgreSQL rows and raw JSON-RPC, diffed against the API. Script: `/tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad/proof/proof.py` (Python, imports nothing from `api-ts/src`; `psql` for SQL, `eth_call`/`eth_getTransactionReceipt` for chain; `bun mint.ts` is used only to obtain Telegram-signed auth). Raw outputs: same dir (`rows.md`, `settling.json`, `api_{A,B,C}.json`, `feed_{A,B,C}.json`).
Target: LOCAL only (PG :5433, api-ts :8123, Hardhat fork of Base :8545). No production/dev host contacted. Note the API paths are `/webapp/bank/*` (not `/bank/app/*`) and the public invoice is `/public/bank/invoices/:slug`.

## Status: PART 1 (verify) done; settling verdict done; mutation pending (appended below when done)

## Block used
Pinned block for every `eth_call`: **64326127 (0x3d589ef)**, chainId 8453, read via `eth_blockNumber` before any call. The ledger was read in a single SQL statement (one snapshot); nothing in the app writes the ledger between runs (only 2 transfers are in flight and the fork tip is frozen). The app's own reconcile rows were also at block 64326127, so the wallet-level diff is same-block.
Token facts read on-chain at that block: USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` symbol()=USDC decimals()=6; EURC `0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42` symbol()=EURC decimals()=6. (The addresses are the public Base deployments typed into the script; correctness is proven by the on-chain symbol/decimals plus the receipts' `address` field matching.)

## Result of part 1
233 figures compared, 233 matched, 0 mismatched, 14 informational rows (no API counterpart, or by-design explanations). Full table: "Comparison table" below.

## Settling-wallet verdict (step 5)
Wallet: `0x73c7917d680b18D9a93dD3a2Cb305f851a99aC9E` (user B, Bob; also backs org "Studio ops" account), Base USDC.

Verdict: **genuinely in flight, not excused drift.** Evidence:

| item | value |
|---|---|
| in-flight transfer 1 | `xfer_c39e815f882c482994def5240935f461`, status `submitted`, 1,000,000 A->B, tx `0x62a5fc4bda7b0b456a2029e798f03c08bc5fdee93ffe12638afb4fbf491ea3c8`, receipt status 0x1, mined block 64326126 (log: USDC Transfer 0x7afe..->0x73c7.., value 1000000), 2 confirmations at tip |
| in-flight transfer 2 | `xfer_f8c903748b704fa0933fd6563189db7b`, status `submitted`, 1,000,000 A->B, tx `0x427c6a844bc4f91d579ff5c2c3aab983e0194813619b28d4a430a131947cab52`, receipt status 0x1, mined block 64326127, 1 confirmation |
| Bob wallet USDC balanceOf at blocks 64326124 / 125 / 126 / 127 | 211,750,000 / 211,750,000 / 212,750,000 / 213,750,000 |
| Σ ledger of accounts on that wallet (Bob 151,750,000 + org 60,000,000) | 211,750,000 |
| ledger entries of the two transfers | only `submit` phase: debit A 1,000,000, credit clearing account `acct_153db5ad...` 1,000,000 each. No credit to Bob until the `settle`/`confirm` phase |

So at block 64326126 (the figure in the earlier run) delta = 212,750,000 - 211,750,000 = exactly 1,000,000 = transfer 1 alone; now delta = 2,000,000 = transfers 1+2. Each is exactly accounted for by a mined, successful, ERC-20 Transfer to this wallet whose ledger credit is deferred until confirmation. Transfers confirm only after `MIN_CONFIRMATIONS.base = 10` (`api-ts/src/services/bank/BankTransferService.ts:114,564`); they have 2 and 1. Nothing is excused that the chain does not explain. The clearing account balance (2,000,000) equals the in-flight sum as well.

Why it stays "settling": the Hardhat fork does not mine blocks on its own, so the tip is stuck at 64326127 and the confirmation depth is never reached. The `stuck_transfers` invariant (`integrity.ts:328`) correctly flags `xfer_c39e815f...` (internal SLA 10 min, `updated_at` 16:26). Ops-side signal exists; it is not a mis-classification. Mining 8-9 more blocks would confirm both and flip the wallet to `in_sync` (not done: read-only).

Design weakness (not triggered here, stated for completeness): `classify()` at `api-ts/src/services/bank/integrity.ts:219` decides `settling` purely from `status in ('pending','submitted')` rows (`integrity.ts:173`) and an amount band `-inn <= delta <= out+inn`. It never looks at the receipt, the tx hash, or the age of the in-flight row. Consequences: (a) a stuck/never-mined submitted transfer excuses drift indefinitely until the separate `stuck_transfers` check fires; (b) while any inbound is in flight, an unrelated loss up to `inn` is classified `settling`, not `drift` (e.g. on Bob's wallet a -1 unit leak would give delta=-1 >= -2,000,000 => `settling`). This is why the mutation below is applied to a wallet with no in-flight transfers. (b) was reasoned from the code, NOT exercised live.
