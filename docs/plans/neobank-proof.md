# Suwappu Bank independent proof (local stack)

Read-only derivation of every served figure from raw PostgreSQL rows and raw JSON-RPC, diffed against the API. Script: `/tmp/claude-0/-home-user-suwappubot/56f114d7-35df-54d5-b0c2-8208538647f9/scratchpad/proof/proof.py` (Python, imports nothing from `api-ts/src`; `psql` for SQL, `eth_call`/`eth_getTransactionReceipt` for chain; `bun mint.ts` is used only to obtain Telegram-signed auth). Raw outputs: same dir (`rows.md`, `settling.json`, `api_{A,B,C}.json`, `feed_{A,B,C}.json`).
Target: LOCAL only (PG :5433, api-ts :8123, Hardhat fork of Base :8545). No production/dev host contacted. Note the API paths are `/webapp/bank/*` (not `/bank/app/*`) and the public invoice is `/public/bank/invoices/:slug`.

## Status: complete (verify, settling verdict, mutation). The local fork now carries a deliberate 1-unit drift on wallet C (see Mutation).

## Block used
Baseline run: pinned block **64326127 (0x3d589ef)**. Re-run after the mutation (the comparison table below is from this run): **64326128 (0x3d589f0)**; both read via `eth_blockNumber` before any call and passed as the block tag on every `eth_call`. Baseline: 233/233 matched, identical to the re-run except wallet C (below). Block 64326127, chainId 8453, read via `eth_blockNumber` before any call. The ledger was read in a single SQL statement (one snapshot); nothing in the app writes the ledger between runs (only 2 transfers are in flight and the fork tip is frozen). The app's own reconcile rows were also at block 64326127, so the wallet-level diff is same-block.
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

## Mutation check (step 6) - LOCAL fork only
Wallet chosen: user C `0x66BA93B289A432f06aE3a1eA2A47A2D32bffFf6C` (USDC, no in-flight transfers, so a small leak cannot be absorbed by the settling band).
Action: `hardhat_impersonateAccount` C, `eth_sendTransaction` USDC `transfer(0x...dEaD, 1)` bypassing the app. Tx `0x01b2a680fac2c37077fdbe0dd90aa27f8a0ef37ebb47247d294b411c95a54a3f`, receipt status 0x1, block 64326128, log index 0, Transfer from 0x66ba..ff6c to 0x...dead value 1. (C already held 1 ETH on the fork, so no gas top-up.) The extra block moved the in-flight transfers to 3 and 2 confirmations; still below 10.

| time (UTC) | reconcile_state (wallet C) | `/webapp/bank/integrity` as C | alerts |
|---|---|---|---|
| before (16:41:10, block 64326127) | in_sync, ledger 65000000, on-chain 65000000, delta 0, count 0 | status `in_sync`, block 64326127 | only `invariant:stuck_transfers` (unrelated, from the 2 in-flight transfers) |
| reconcile run 1 (16:43:10, block 64326128) | drift, on-chain 64999999, delta -1, count 1 | status `drift`, block 64326128 | none yet |
| reconcile run 2 (16:45:10) | drift, delta -1, count 2 | status `drift` | **opened** `drift:0x66ba...ff6c|base|USDC`, severity critical, detail deltaMinor -1, ledger 65000000, onchain 64999999, block 64326128, consecutiveDriftRuns 2 |

Result: the check CAN fail. Precision: the wallet shows `drift` already after the first run (not after two); the two-run rule gates the critical alert (`DRIFT_CONFIRM_RUNS = 2`, `integrity.ts:22`). Reconcile interval observed 120 s (`RECONCILE_INTERVAL_S`, `BANK_RECONCILE_SECONDS=5` in env.sh is not what the job used). My independent script re-run after the mutation computed delta -1 and `drift` itself and matched the app. Files: `mut_*.json|txt`, `poll.out` in the proof dir.
**The 1-unit drift is intentionally left in place** (documented at the top of `live/README.md`). The critical alert stays open until the 1 base unit is returned to wallet C.

## Mismatches
None found between raw-derived and API figures (0 of 233). Observations that are not mismatches:
1. `classify()` leniency (`api-ts/src/services/bank/integrity.ts:219`, in-flight query at `:173`): no receipt/age check and an amount band that can mask a small leak while inbound transfers are in flight (reasoned, not run live). Recommend: require each excusing in-flight row to have a tx hash with no receipt or <N confirmations, cap by age, and compare delta to the exact sum of unconfirmed receipt values.
2. `/integrity` for users returns only status/age/block, never the delta; delta/in-flight are in `bank_reconcile_state` / `/ops/integrity`. Not a defect.
3. Feed is not a per-sub-account ledger: escrow/claim/savings sub-accounts have no feed items (their funding is an outflow on the checking account, whose Σ matches the ledger exactly); `earn_yield` feed item (11 base units at snapshot time) is unrealized yield with no ledger entry. By design, but a reader summing a savings account's feed would not get its balance.
4. Fork frozen at 64326127 meant in-flight transfers never reach 10 confirmations; `stuck_transfers` invariant open since 16:40.

## What I could NOT verify, and why
- Rates (`prices.ts:usd`: USDC 0.999612, EURC 1.086): only recomputed the arithmetic from the API's stated rate; the rate itself comes from the price service and is not independently checkable offline. Rounding confirmed as floor to cents, total = exact sum of per-account floors (33112+8688+9996=51796 for A).
- Confirmed-transfer receipts: the rows tagged `receipt` cover every feed item with a tx hash on the fork; seeded "on-chain deposit sync" items were funded by local fork txs, not real Base history.
- Collateral / credit-line hold, receivable hold, card/stream/agent holds: no live rows exist (WETH collateral line has no WETH account); my hold model for those is code-read, only the zero case was checked. Morpho collateral on-chain (`position()`) not read.
- Org-scoped summaries (Bob's org account in B's summary scope), the payroll run, and the agent API (`/v1/agent/bank/*`) were not diffed; only users A/B/C paths.
- Signer stand-in (:8099) behaviour and real KMS signing; mainnet finality semantics; behaviour when blocks advance (confirm path) not exercised (read-only constraint).
- Token addresses were typed in the script (public Base deployments), validated by on-chain `symbol()`/`decimals()` and receipt log addresses, not discovered from chain.
- Invoice payments: `bank_invoice_payments` is empty, so "total minus confirmed payments" was verified only for the zero-payment case (due = total).

## Comparison table (re-run at block 64326128; figure | raw-derived | API | result)
| section | figure | raw-derived | API | result | note |
|---|---|---|---|---|---|
| chain | pinned block | 64326128 | - | INFO | 0x3d589f0; chainId=8453 |
| ledger | transfers with non-zero net per asset (count) | 0 | 0 | MATCH | 18 (transfer,asset) groups checked |
| ledger | entries referencing unknown transfer/account | 0 | 0 | MATCH |  |
| ledger | global Σ all accounts EURC (conservation) | 0 | 0 | MATCH |  |
| ledger | global Σ all accounts USDC (conservation) | 0 | 0 | MATCH |  |
| ledger | acct_c223e1bd stored balance_minor vs Σ entries | 20000000 | 20000000 | MATCH | escrow USDC escrow:esc_fbd7ab5875ea459cbef0f95a01f02768 |
| ledger | acct_c223e1bd last entry balance_after vs Σ entries | 20000000 | 20000000 | MATCH |  |
| ledger | acct_91fbaf5f stored balance_minor vs Σ entries | 60000000 | 60000000 | MATCH | checking USDC Studio ops |
| ledger | acct_91fbaf5f last entry balance_after vs Σ entries | 60000000 | 60000000 | MATCH |  |
| ledger | acct_153db5ad stored balance_minor vs Σ entries | 2000000 | 2000000 | MATCH | treasury USDC clearing |
| ledger | acct_153db5ad last entry balance_after vs Σ entries | 2000000 | 2000000 | MATCH |  |
| ledger | acct_1f89874c stored balance_minor vs Σ entries | 331250000 | 331250000 | MATCH | checking USDC A USD main |
| ledger | acct_1f89874c last entry balance_after vs Σ entries | 331250000 | 331250000 | MATCH |  |
| ledger | acct_29da53d5 stored balance_minor vs Σ entries | -80000000 | -80000000 | MATCH | treasury EURC external |
| ledger | acct_29da53d5 last entry balance_after vs Σ entries | -80000000 | -80000000 | MATCH |  |
| ledger | acct_bbed193d stored balance_minor vs Σ entries | 80000000 | 80000000 | MATCH | checking EURC A Euro |
| ledger | acct_bbed193d last entry balance_after vs Σ entries | 80000000 | 80000000 | MATCH |  |
| ledger | acct_3b00345b stored balance_minor vs Σ entries | 100000000 | 100000000 | MATCH | checking USDC agent main |
| ledger | acct_3b00345b last entry balance_after vs Σ entries | 100000000 | 100000000 | MATCH |  |
| ledger | acct_47750efe stored balance_minor vs Σ entries | -850000000 | -850000000 | MATCH | treasury USDC external |
| ledger | acct_47750efe last entry balance_after vs Σ entries | -850000000 | -850000000 | MATCH |  |
| ledger | acct_8aec0817 stored balance_minor vs Σ entries | 100000000 | 100000000 | MATCH | savings USDC earn:ee8f4ec567 |
| ledger | acct_8aec0817 last entry balance_after vs Σ entries | 100000000 | 100000000 | MATCH |  |
| ledger | acct_69a0b39a stored balance_minor vs Σ entries | 15000000 | 15000000 | MATCH | escrow USDC remit:rem_25ff97f6375140168f7bff793f3e766a |
| ledger | acct_69a0b39a last entry balance_after vs Σ entries | 15000000 | 15000000 | MATCH |  |
| ledger | acct_0783691f stored balance_minor vs Σ entries | 5000000 | 5000000 | MATCH | escrow USDC remit:rem_4051d6f3e8994a00b7c8127d8ebfd39a |
| ledger | acct_0783691f last entry balance_after vs Σ entries | 5000000 | 5000000 | MATCH |  |
| ledger | acct_66170e8e stored balance_minor vs Σ entries | 65000000 | 65000000 | MATCH | checking USDC C USD main |
| ledger | acct_66170e8e last entry balance_after vs Σ entries | 65000000 | 65000000 | MATCH |  |
| ledger | acct_e331fd95 stored balance_minor vs Σ entries | 151750000 | 151750000 | MATCH | checking USDC B USD main |
| ledger | acct_e331fd95 last entry balance_after vs Σ entries | 151750000 | 151750000 | MATCH |  |
| holds | hold sources with rows in this DB | {"cardholds": 0, "shortfalls": 0, "escrows": 1, "agentspend": 0, "streams": 0, "lines": 1} | - | INFO | collateral hold applies only to accounts whose token == collateral token (WETH); no WETH account exists. receivable_collection: no receivable lines. escrow-hold: escrow status!=funding so 0 |
| chain | USDC token on-chain symbol() | USDC | USDC | MATCH | 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 decimals()=6 |
| chain | EURC token on-chain symbol() | EURC | EURC | MATCH | 0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42 decimals()=6 |
| earn | vault 0xeE8F4eC5 shares (db) vs balanceOf(wallet) on-chain | 89101653045488437309 vs 89101653045488437309 | - | INFO | convertToAssets=100000150 |
| wallet | 0x7afe94.. USDC ledger Σ accounts / on-chain balanceOf@64326128 / vault convertToAssets / unrealized | 471250000 / 371250000 / 100000150 / 150 | - | INFO | 5 accounts; in-flight out=2000000 in=0; my delta=0 |
| wallet | 0x7afe94.. USDC reconcile_state.ledger_sum | 471250000 | 471250000 | MATCH |  |
| wallet | 0x7afe94.. USDC reconcile_state.onchain(+vault) | 471250150 | 471250150 | MATCH |  |
| wallet | 0x7afe94.. USDC reconcile_state.delta | 0 | 0 | MATCH |  |
| wallet | 0x7afe94.. USDC reconcile_state in_flight out/in | 2000000/0 | 2000000/0 | MATCH |  |
| wallet | 0x73c791.. USDC ledger Σ accounts / on-chain balanceOf@64326128 / vault convertToAssets / unrealized | 211750000 / 213750000 / 0 / 0 | - | INFO | 2 accounts; in-flight out=0 in=2000000; my delta=2000000 |
| wallet | 0x73c791.. USDC reconcile_state.ledger_sum | 211750000 | 211750000 | MATCH |  |
| wallet | 0x73c791.. USDC reconcile_state.onchain(+vault) | 213750000 | 213750000 | MATCH |  |
| wallet | 0x73c791.. USDC reconcile_state.delta | 2000000 | 2000000 | MATCH |  |
| wallet | 0x73c791.. USDC reconcile_state in_flight out/in | 0/2000000 | 0/2000000 | MATCH |  |
| wallet | 0x7afe94.. EURC ledger Σ accounts / on-chain balanceOf@64326128 / vault convertToAssets / unrealized | 80000000 / 80000000 / 0 / 0 | - | INFO | 1 accounts; in-flight out=0 in=0; my delta=0 |
| wallet | 0x7afe94.. EURC reconcile_state.ledger_sum | 80000000 | 80000000 | MATCH |  |
| wallet | 0x7afe94.. EURC reconcile_state.onchain(+vault) | 80000000 | 80000000 | MATCH |  |
| wallet | 0x7afe94.. EURC reconcile_state.delta | 0 | 0 | MATCH |  |
| wallet | 0x7afe94.. EURC reconcile_state in_flight out/in | 0/0 | 0/0 | MATCH |  |
| wallet | 0x00d123.. USDC ledger Σ accounts / on-chain balanceOf@64326128 / vault convertToAssets / unrealized | 100000000 / 100000000 / 0 / 0 | - | INFO | 1 accounts; in-flight out=0 in=0; my delta=0 |
| wallet | 0x00d123.. USDC reconcile_state.ledger_sum | 100000000 | 100000000 | MATCH |  |
| wallet | 0x00d123.. USDC reconcile_state.onchain(+vault) | 100000000 | 100000000 | MATCH |  |
| wallet | 0x00d123.. USDC reconcile_state.delta | 0 | 0 | MATCH |  |
| wallet | 0x00d123.. USDC reconcile_state in_flight out/in | 0/0 | 0/0 | MATCH |  |
| wallet | 0x66ba93.. USDC ledger Σ accounts / on-chain balanceOf@64326128 / vault convertToAssets / unrealized | 65000000 / 64999999 / 0 / 0 | - | INFO | 1 accounts; in-flight out=0 in=0; my delta=-1 |
| wallet | 0x66ba93.. USDC reconcile_state.ledger_sum | 65000000 | 65000000 | MATCH |  |
| wallet | 0x66ba93.. USDC reconcile_state.onchain(+vault) | 64999999 | 64999999 | MATCH |  |
| wallet | 0x66ba93.. USDC reconcile_state.delta | -1 | -1 | MATCH |  |
| wallet | 0x66ba93.. USDC reconcile_state in_flight out/in | 0/0 | 0/0 | MATCH |  |
| summary A | account set (DB user-owned vs API summary) | ['acct_0783691f39194dc3b103e4e8650b8a6c', 'acct_1f89874c0735493999d2dc1cbb7c5f2f', 'acct_69a0b39ac587497a9497afff7de08653', 'acct_8aec08179873418f9063824d05168121', 'acct_bbed193d2eb242bfbbe9e3893e9e685e', 'acct_c223e1bd98a64fb7ac77eb024ef391e2'] | ['acct_0783691f39194dc3b103e4e8650b8a6c', 'acct_1f89874c0735493999d2dc1cbb7c5f2f', 'acct_69a0b39ac587497a9497afff7de08653', 'acct_8aec08179873418f9063824d05168121', 'acct_bbed193d2eb242bfbbe9e3893e9e685e', 'acct_c223e1bd98a64fb7ac77eb024ef391e2'] | MATCH |  |
| acct A | acct_1f89874c balance: Σ entries vs summary.balanceMinor | 331250000 | 331250000 | MATCH | checking USDC |
| acct A | acct_1f89874c available: balance-holds(mine) vs API | 331250000 | 331250000 | MATCH |  |
| acct A | acct_1f89874c holdsMinor | 0 | 0 | MATCH |  |
| acct A | acct_1f89874c decimals on-chain vs API | 6 | 6 | MATCH |  |
| acct A | acct_1f89874c reporting.valueMinor (BigInt floor of 331250000*0.999566) | 33110 | 33110 | MATCH | exact=331.10623750 USD; rate source prices.ts:usd |
| acct A | acct_bbed193d balance: Σ entries vs summary.balanceMinor | 80000000 | 80000000 | MATCH | checking EURC |
| acct A | acct_bbed193d available: balance-holds(mine) vs API | 80000000 | 80000000 | MATCH |  |
| acct A | acct_bbed193d holdsMinor | 0 | 0 | MATCH |  |
| acct A | acct_bbed193d decimals on-chain vs API | 6 | 6 | MATCH |  |
| acct A | acct_bbed193d reporting.valueMinor (BigInt floor of 80000000*1.086) | 8688 | 8688 | MATCH | exact=86.88000000 USD; rate source prices.ts:usd |
| acct A | acct_69a0b39a balance: Σ entries vs summary.balanceMinor | 15000000 | 15000000 | MATCH | escrow USDC |
| acct A | acct_69a0b39a available: balance-holds(mine) vs API | 15000000 | 15000000 | MATCH |  |
| acct A | acct_69a0b39a holdsMinor | 0 | 0 | MATCH |  |
| acct A | acct_69a0b39a decimals on-chain vs API | 6 | 6 | MATCH |  |
| acct A | acct_69a0b39a reporting.valueMinor (BigInt floor of 15000000*0.999566) | 1499 | 1499 | MATCH | exact=14.99349000 USD; rate source prices.ts:usd |
| acct A | acct_0783691f balance: Σ entries vs summary.balanceMinor | 5000000 | 5000000 | MATCH | escrow USDC |
| acct A | acct_0783691f available: balance-holds(mine) vs API | 5000000 | 5000000 | MATCH |  |
| acct A | acct_0783691f holdsMinor | 0 | 0 | MATCH |  |
| acct A | acct_0783691f decimals on-chain vs API | 6 | 6 | MATCH |  |
| acct A | acct_0783691f reporting.valueMinor (BigInt floor of 5000000*0.999566) | 499 | 499 | MATCH | exact=4.99783000 USD; rate source prices.ts:usd |
| acct A | acct_c223e1bd balance: Σ entries vs summary.balanceMinor | 20000000 | 20000000 | MATCH | escrow USDC |
| acct A | acct_c223e1bd available: balance-holds(mine) vs API | 20000000 | 20000000 | MATCH |  |
| acct A | acct_c223e1bd holdsMinor | 0 | 0 | MATCH |  |
| acct A | acct_c223e1bd decimals on-chain vs API | 6 | 6 | MATCH |  |
| acct A | acct_c223e1bd reporting.valueMinor (BigInt floor of 20000000*0.999566) | 1999 | 1999 | MATCH | exact=19.99132000 USD; rate source prices.ts:usd |
| acct A | acct_8aec0817 balance: Σ entries vs summary.balanceMinor | 100000000 | 100000000 | MATCH | savings USDC |
| acct A | acct_8aec0817 available: balance-holds(mine) vs API | 100000000 | 100000000 | MATCH |  |
| acct A | acct_8aec0817 holdsMinor | 0 | 0 | MATCH |  |
| acct A | acct_8aec0817 decimals on-chain vs API | 6 | 6 | MATCH |  |
| acct A | acct_8aec0817 savings value: on-chain convertToAssets vs API-implied | 100000150 | 100000150 | MATCH | (checked via earn.byPosition below) |
| acct A | acct_8aec0817 reporting.valueMinor (BigInt floor of 100000150*0.999566) | 9995 | 9995 | MATCH | exact=99.95674993 USD; rate source prices.ts:usd |
| summary A | total.totalMinor = Σ spendable floors | 51793 | 51793 | MATCH |  |
| summary A | held.totalMinor = Σ escrow/claim sub-accounts floors | 3997 | 3997 | MATCH |  |
| summary A | held items ⊂ non-spendable accounts, none in total | ['acct_0783691f39194dc3b103e4e8650b8a6c', 'acct_69a0b39ac587497a9497afff7de08653', 'acct_c223e1bd98a64fb7ac77eb024ef391e2'] | ['acct_0783691f39194dc3b103e4e8650b8a6c', 'acct_69a0b39ac587497a9497afff7de08653', 'acct_c223e1bd98a64fb7ac77eb024ef391e2'] | MATCH |  |
| summary A | held.items Σ reporting == held.totalMinor | 3997 | 3997 | MATCH |  |
| summary A | held accounts per DB (escrow/pool kind, nonzero) | ['acct_0783691f39194dc3b103e4e8650b8a6c', 'acct_69a0b39ac587497a9497afff7de08653', 'acct_c223e1bd98a64fb7ac77eb024ef391e2'] | ['acct_0783691f39194dc3b103e4e8650b8a6c', 'acct_69a0b39ac587497a9497afff7de08653', 'acct_c223e1bd98a64fb7ac77eb024ef391e2'] | MATCH |  |
| earn A | acct_8aec0817 position valueMinor (on-chain convertToAssets) vs API | 100000150 | 100000150 | MATCH |  |
| earn A | acct_8aec0817 unrealized = value - ledger principal | 150 | 150 | MATCH |  |
| acct A | acct_1f89874c /accounts balanceMinor | 331250000 | 331250000 | MATCH |  |
| acct A | acct_1f89874c /accounts/:id balanceMinor | 331250000 | 331250000 | MATCH |  |
| acct A | acct_bbed193d /accounts balanceMinor | 80000000 | 80000000 | MATCH |  |
| acct A | acct_bbed193d /accounts/:id balanceMinor | 80000000 | 80000000 | MATCH |  |
| acct A | acct_69a0b39a /accounts balanceMinor | 15000000 | 15000000 | MATCH |  |
| acct A | acct_69a0b39a /accounts/:id balanceMinor | 15000000 | 15000000 | MATCH |  |
| acct A | acct_0783691f /accounts balanceMinor | 5000000 | 5000000 | MATCH |  |
| acct A | acct_0783691f /accounts/:id balanceMinor | 5000000 | 5000000 | MATCH |  |
| acct A | acct_c223e1bd /accounts balanceMinor | 20000000 | 20000000 | MATCH |  |
| acct A | acct_c223e1bd /accounts/:id balanceMinor | 20000000 | 20000000 | MATCH |  |
| acct A | acct_8aec0817 /accounts balanceMinor | 100000000 | 100000000 | MATCH |  |
| acct A | acct_8aec0817 /accounts/:id balanceMinor | 100000000 | 100000000 | MATCH |  |
| integrity A | acct_1f89874c ledgerMinor | 331250000 | 331250000 | MATCH |  |
| integrity A | acct_1f89874c wallet status (my classify of raw delta/in-flight) | in_sync | in_sync | MATCH | delta=0 out=2000000 in=0 block API=64326128 |
| integrity A | acct_bbed193d ledgerMinor | 80000000 | 80000000 | MATCH |  |
| integrity A | acct_bbed193d wallet status (my classify of raw delta/in-flight) | in_sync | in_sync | MATCH | delta=0 out=0 in=0 block API=64326128 |
| integrity A | acct_69a0b39a ledgerMinor | 15000000 | 15000000 | MATCH |  |
| integrity A | acct_69a0b39a wallet status (my classify of raw delta/in-flight) | in_sync | in_sync | MATCH | delta=0 out=2000000 in=0 block API=64326128 |
| integrity A | acct_0783691f ledgerMinor | 5000000 | 5000000 | MATCH |  |
| integrity A | acct_0783691f wallet status (my classify of raw delta/in-flight) | in_sync | in_sync | MATCH | delta=0 out=2000000 in=0 block API=64326128 |
| integrity A | acct_c223e1bd ledgerMinor | 20000000 | 20000000 | MATCH |  |
| integrity A | acct_c223e1bd wallet status (my classify of raw delta/in-flight) | in_sync | in_sync | MATCH | delta=0 out=2000000 in=0 block API=64326128 |
| integrity A | acct_8aec0817 ledgerMinor | 100000000 | 100000000 | MATCH |  |
| integrity A | acct_8aec0817 wallet status (my classify of raw delta/in-flight) | in_sync | in_sync | MATCH | delta=0 out=2000000 in=0 block API=64326128 |
| feed A | duplicate ids across pages | 0 | 0 | MATCH | 1 pages, 14 items |
| feed A | xfer_f8c903748b704 pending signed feed vs ledger net of that transfer on account | -1000000 | -1000000 | MATCH | To @bob_b |
| feed A | xfer_c39e815f882c4 pending signed feed vs ledger net of that transfer on account | -1000000 | -1000000 | MATCH | To @bob_b |
| feed A | xfer_4e69a437a4d24 confirmed signed feed vs ledger net of that transfer on account | -1000000 | -1000000 | MATCH | To @bob_b |
| feed A | xfer_bdafa0514a624 confirmed signed feed vs ledger net of that transfer on account | -100000000 | -100000000 | MATCH | Deposit to Gauntlet USDC Prime |
| feed A | xfer_85af8b06fe794 confirmed signed feed vs ledger net of that transfer on account | -20000000 | -20000000 | MATCH | Escrow funded: Logo job |
| feed A | xfer_3ae010cdc2384 confirmed signed feed vs ledger net of that transfer on account | -5000000 | -5000000 | MATCH | Claim link sent |
| feed A | xfer_a07987e344b84 confirmed signed feed vs ledger net of that transfer on account | -15000000 | -15000000 | MATCH | Claim link sent |
| feed A | xfer_ff4d6c8703d94 confirmed signed feed vs ledger net of that transfer on account | -3000000 | -3000000 | MATCH | To @carol_c |
| feed A | xfer_609eaf88819a4 confirmed signed feed vs ledger net of that transfer on account | -7250000 | -7250000 | MATCH | To @bob_b |
| feed A | xfer_4f770dab67144 confirmed signed feed vs ledger net of that transfer on account | 10000000 | 10000000 | MATCH | From @bob_b |
| feed A | xfer_2711cc92d2fa4 confirmed signed feed vs ledger net of that transfer on account | -25500000 | -25500000 | MATCH | To @bob_b |
| feed A | xfer_e35d2907d65a4 confirmed signed feed vs ledger net of that transfer on account | 80000000 | 80000000 | MATCH | On-chain deposit |
| feed A | xfer_d67b69099d324 confirmed signed feed vs ledger net of that transfer on account | 500000000 | 500000000 | MATCH | On-chain deposit |
| feed A | acct_0783691f escrow Σ feed vs ledger | 0 vs 5000000 | - | INFO | by design: funding of escrow/claim/savings sub-accounts appears as an outflow on the parent checking account (checked above), not as feed items on the sub-account; earn_yield feed items are unrealized yield (no ledger entry) |
| feed A | acct_1f89874c Σ signed feed (excl. unposted pending inbound) vs ledger Σ entries | 331250000 | 331250000 | MATCH | feed total=331250000 unposted-pending-in=0 |
| feed A | acct_69a0b39a escrow Σ feed vs ledger | 0 vs 15000000 | - | INFO | by design: funding of escrow/claim/savings sub-accounts appears as an outflow on the parent checking account (checked above), not as feed items on the sub-account; earn_yield feed items are unrealized yield (no ledger entry) |
| feed A | acct_8aec0817 savings Σ feed vs ledger | 11 vs 100000000 | - | INFO | by design: funding of escrow/claim/savings sub-accounts appears as an outflow on the parent checking account (checked above), not as feed items on the sub-account; earn_yield feed items are unrealized yield (no ledger entry) |
| feed A | acct_bbed193d Σ signed feed (excl. unposted pending inbound) vs ledger Σ entries | 80000000 | 80000000 | MATCH | feed total=80000000 unposted-pending-in=0 |
| feed A | acct_c223e1bd escrow Σ feed vs ledger | 0 vs 20000000 | - | INFO | by design: funding of escrow/claim/savings sub-accounts appears as an outflow on the parent checking account (checked above), not as feed items on the sub-account; earn_yield feed items are unrealized yield (no ledger entry) |
| receipt A | xfer_f8c903748b704 pending log#0x0 blk 64326127 tx 0x427c6a844bc4 value | 1000000 | 1000000 | MATCH | receipt.status=0x1 |
| receipt A | xfer_f8c903748b704 pending log#0x0 blk 64326127 tx 0x427c6a844bc4 from=feed account wallet | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH |  |
| receipt A | xfer_f8c903748b704 pending log#0x0 blk 64326127 tx 0x427c6a844bc4 counterparty address vs DB transfer row | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH | db status=submitted conf@64326128=2 |
| receipt A | xfer_c39e815f882c4 pending log#0x0 blk 64326126 tx 0x62a5fc4bda7b value | 1000000 | 1000000 | MATCH | receipt.status=0x1 |
| receipt A | xfer_c39e815f882c4 pending log#0x0 blk 64326126 tx 0x62a5fc4bda7b from=feed account wallet | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH |  |
| receipt A | xfer_c39e815f882c4 pending log#0x0 blk 64326126 tx 0x62a5fc4bda7b counterparty address vs DB transfer row | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH | db status=submitted conf@64326128=3 |
| receipt A | xfer_4e69a437a4d24 confirmed log#0x0 blk 64326115 tx 0x047f49db42cc value | 1000000 | 1000000 | MATCH | receipt.status=0x1 |
| receipt A | xfer_4e69a437a4d24 confirmed log#0x0 blk 64326115 tx 0x047f49db42cc from=feed account wallet | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH |  |
| receipt A | xfer_4e69a437a4d24 confirmed log#0x0 blk 64326115 tx 0x047f49db42cc counterparty address vs DB transfer row | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH | db status=confirmed conf@64326128=14 |
| receipt A | xfer_ff4d6c8703d94 confirmed log#0x0 blk 64326106 tx 0xef0bb19e5405 value | 3000000 | 3000000 | MATCH | receipt.status=0x1 |
| receipt A | xfer_ff4d6c8703d94 confirmed log#0x0 blk 64326106 tx 0xef0bb19e5405 from=feed account wallet | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH |  |
| receipt A | xfer_ff4d6c8703d94 confirmed log#0x0 blk 64326106 tx 0xef0bb19e5405 counterparty address vs DB transfer row | 0x66ba93b289a432f06ae3a1ea2a47a2d32bffff6c | 0x66ba93b289a432f06ae3a1ea2a47a2d32bffff6c | MATCH | db status=confirmed conf@64326128=23 |
| receipt A | xfer_609eaf88819a4 confirmed log#0x0 blk 64326104 tx 0xc58acb20a0ef value | 7250000 | 7250000 | MATCH | receipt.status=0x1 |
| receipt A | xfer_609eaf88819a4 confirmed log#0x0 blk 64326104 tx 0xc58acb20a0ef from=feed account wallet | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH |  |
| receipt A | xfer_609eaf88819a4 confirmed log#0x0 blk 64326104 tx 0xc58acb20a0ef counterparty address vs DB transfer row | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH | db status=confirmed conf@64326128=25 |
| receipt A | xfer_4f770dab67144 confirmed log#0x0 blk 64326103 tx 0x472b276e7089 value | 10000000 | 10000000 | MATCH | receipt.status=0x1 |
| receipt A | xfer_4f770dab67144 confirmed log#0x0 blk 64326103 tx 0x472b276e7089 to=feed account wallet | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH |  |
| receipt A | xfer_4f770dab67144 confirmed log#0x0 blk 64326103 tx 0x472b276e7089 counterparty address vs DB transfer row | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH | db status=confirmed conf@64326128=26 |
| receipt A | xfer_2711cc92d2fa4 confirmed log#0x0 blk 64326102 tx 0xff7148f8aba2 value | 25500000 | 25500000 | MATCH | receipt.status=0x1 |
| receipt A | xfer_2711cc92d2fa4 confirmed log#0x0 blk 64326102 tx 0xff7148f8aba2 from=feed account wallet | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH |  |
| receipt A | xfer_2711cc92d2fa4 confirmed log#0x0 blk 64326102 tx 0xff7148f8aba2 counterparty address vs DB transfer row | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH | db status=confirmed conf@64326128=27 |
| summary B | account set (DB user-owned vs API summary) | ['acct_e331fd953a744e0e9cd1d825cbc4b1da'] | ['acct_e331fd953a744e0e9cd1d825cbc4b1da'] | MATCH |  |
| acct B | acct_e331fd95 balance: Σ entries vs summary.balanceMinor | 151750000 | 151750000 | MATCH | checking USDC |
| acct B | acct_e331fd95 available: balance-holds(mine) vs API | 151750000 | 151750000 | MATCH |  |
| acct B | acct_e331fd95 holdsMinor | 0 | 0 | MATCH |  |
| acct B | acct_e331fd95 decimals on-chain vs API | 6 | 6 | MATCH |  |
| acct B | acct_e331fd95 reporting.valueMinor (BigInt floor of 151750000*0.999566) | 15168 | 15168 | MATCH | exact=151.68414050 USD; rate source prices.ts:usd |
| summary B | total.totalMinor = Σ spendable floors | 15168 | 15168 | MATCH |  |
| summary B | held.totalMinor = Σ escrow/claim sub-accounts floors | 0 | 0 | MATCH |  |
| summary B | held items ⊂ non-spendable accounts, none in total | [] | [] | MATCH |  |
| summary B | held.items Σ reporting == held.totalMinor | 0 | 0 | MATCH |  |
| summary B | held accounts per DB (escrow/pool kind, nonzero) | [] | [] | MATCH |  |
| acct B | acct_e331fd95 /accounts balanceMinor | 151750000 | 151750000 | MATCH |  |
| acct B | acct_e331fd95 /accounts/:id balanceMinor | 151750000 | 151750000 | MATCH |  |
| integrity B | acct_e331fd95 ledgerMinor | 151750000 | 151750000 | MATCH |  |
| integrity B | acct_e331fd95 wallet status (my classify of raw delta/in-flight) | settling | settling | MATCH | delta=2000000 out=0 in=2000000 block API=64326128 |
| feed B | duplicate ids across pages | 0 | 0 | MATCH | 1 pages, 9 items |
| feed B | xfer_f8c903748b704 pending in 1000000 | no ledger entry on this account yet | - | INFO | in-flight inbound shown pending (feed status=pending, tx 0x427c6a844b) |
| feed B | xfer_c39e815f882c4 pending in 1000000 | no ledger entry on this account yet | - | INFO | in-flight inbound shown pending (feed status=pending, tx 0x62a5fc4bda) |
| feed B | xfer_4e69a437a4d24 confirmed signed feed vs ledger net of that transfer on account | 1000000 | 1000000 | MATCH | From @alice_a |
| feed B | xfer_f9cfcfa743944 confirmed signed feed vs ledger net of that transfer on account | -60000000 | -60000000 | MATCH | To Bob Studio |
| feed B | xfer_82ae60aff5bb4 confirmed signed feed vs ledger net of that transfer on account | -12000000 | -12000000 | MATCH | To @carol_c |
| feed B | xfer_609eaf88819a4 confirmed signed feed vs ledger net of that transfer on account | 7250000 | 7250000 | MATCH | From @alice_a |
| feed B | xfer_4f770dab67144 confirmed signed feed vs ledger net of that transfer on account | -10000000 | -10000000 | MATCH | To @alice_a |
| feed B | xfer_2711cc92d2fa4 confirmed signed feed vs ledger net of that transfer on account | 25500000 | 25500000 | MATCH | From @alice_a |
| feed B | xfer_937897cdfc4f4 confirmed signed feed vs ledger net of that transfer on account | 200000000 | 200000000 | MATCH | On-chain deposit |
| feed B | acct_e331fd95 Σ signed feed (excl. unposted pending inbound) vs ledger Σ entries | 151750000 | 151750000 | MATCH | feed total=153750000 unposted-pending-in=2000000 |
| receipt B | xfer_f8c903748b704 pending log#0x0 blk 64326127 tx 0x427c6a844bc4 value | 1000000 | 1000000 | MATCH | receipt.status=0x1 |
| receipt B | xfer_f8c903748b704 pending log#0x0 blk 64326127 tx 0x427c6a844bc4 to=feed account wallet | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH |  |
| receipt B | xfer_f8c903748b704 pending log#0x0 blk 64326127 tx 0x427c6a844bc4 counterparty address vs DB transfer row | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH | db status=submitted conf@64326128=2 |
| receipt B | xfer_c39e815f882c4 pending log#0x0 blk 64326126 tx 0x62a5fc4bda7b value | 1000000 | 1000000 | MATCH | receipt.status=0x1 |
| receipt B | xfer_c39e815f882c4 pending log#0x0 blk 64326126 tx 0x62a5fc4bda7b to=feed account wallet | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH |  |
| receipt B | xfer_c39e815f882c4 pending log#0x0 blk 64326126 tx 0x62a5fc4bda7b counterparty address vs DB transfer row | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH | db status=submitted conf@64326128=3 |
| receipt B | xfer_4e69a437a4d24 confirmed log#0x0 blk 64326115 tx 0x047f49db42cc value | 1000000 | 1000000 | MATCH | receipt.status=0x1 |
| receipt B | xfer_4e69a437a4d24 confirmed log#0x0 blk 64326115 tx 0x047f49db42cc to=feed account wallet | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH |  |
| receipt B | xfer_4e69a437a4d24 confirmed log#0x0 blk 64326115 tx 0x047f49db42cc counterparty address vs DB transfer row | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH | db status=confirmed conf@64326128=14 |
| receipt B | xfer_82ae60aff5bb4 confirmed log#0x0 blk 64326105 tx 0xde407e87eed3 value | 12000000 | 12000000 | MATCH | receipt.status=0x1 |
| receipt B | xfer_82ae60aff5bb4 confirmed log#0x0 blk 64326105 tx 0xde407e87eed3 from=feed account wallet | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH |  |
| receipt B | xfer_82ae60aff5bb4 confirmed log#0x0 blk 64326105 tx 0xde407e87eed3 counterparty address vs DB transfer row | 0x66ba93b289a432f06ae3a1ea2a47a2d32bffff6c | 0x66ba93b289a432f06ae3a1ea2a47a2d32bffff6c | MATCH | db status=confirmed conf@64326128=24 |
| receipt B | xfer_609eaf88819a4 confirmed log#0x0 blk 64326104 tx 0xc58acb20a0ef value | 7250000 | 7250000 | MATCH | receipt.status=0x1 |
| receipt B | xfer_609eaf88819a4 confirmed log#0x0 blk 64326104 tx 0xc58acb20a0ef to=feed account wallet | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH |  |
| receipt B | xfer_609eaf88819a4 confirmed log#0x0 blk 64326104 tx 0xc58acb20a0ef counterparty address vs DB transfer row | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH | db status=confirmed conf@64326128=25 |
| receipt B | xfer_4f770dab67144 confirmed log#0x0 blk 64326103 tx 0x472b276e7089 value | 10000000 | 10000000 | MATCH | receipt.status=0x1 |
| receipt B | xfer_4f770dab67144 confirmed log#0x0 blk 64326103 tx 0x472b276e7089 from=feed account wallet | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH |  |
| receipt B | xfer_4f770dab67144 confirmed log#0x0 blk 64326103 tx 0x472b276e7089 counterparty address vs DB transfer row | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH | db status=confirmed conf@64326128=26 |
| receipt B | xfer_2711cc92d2fa4 confirmed log#0x0 blk 64326102 tx 0xff7148f8aba2 value | 25500000 | 25500000 | MATCH | receipt.status=0x1 |
| receipt B | xfer_2711cc92d2fa4 confirmed log#0x0 blk 64326102 tx 0xff7148f8aba2 to=feed account wallet | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH |  |
| receipt B | xfer_2711cc92d2fa4 confirmed log#0x0 blk 64326102 tx 0xff7148f8aba2 counterparty address vs DB transfer row | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH | db status=confirmed conf@64326128=27 |
| summary C | account set (DB user-owned vs API summary) | ['acct_66170e8e127f42248f7ba793cd96a4aa'] | ['acct_66170e8e127f42248f7ba793cd96a4aa'] | MATCH |  |
| acct C | acct_66170e8e balance: Σ entries vs summary.balanceMinor | 65000000 | 65000000 | MATCH | checking USDC |
| acct C | acct_66170e8e available: balance-holds(mine) vs API | 65000000 | 65000000 | MATCH |  |
| acct C | acct_66170e8e holdsMinor | 0 | 0 | MATCH |  |
| acct C | acct_66170e8e decimals on-chain vs API | 6 | 6 | MATCH |  |
| acct C | acct_66170e8e reporting.valueMinor (BigInt floor of 65000000*0.999566) | 6497 | 6497 | MATCH | exact=64.97179000 USD; rate source prices.ts:usd |
| summary C | total.totalMinor = Σ spendable floors | 6497 | 6497 | MATCH |  |
| summary C | held.totalMinor = Σ escrow/claim sub-accounts floors | 0 | 0 | MATCH |  |
| summary C | held items ⊂ non-spendable accounts, none in total | [] | [] | MATCH |  |
| summary C | held.items Σ reporting == held.totalMinor | 0 | 0 | MATCH |  |
| summary C | held accounts per DB (escrow/pool kind, nonzero) | [] | [] | MATCH |  |
| acct C | acct_66170e8e /accounts balanceMinor | 65000000 | 65000000 | MATCH |  |
| acct C | acct_66170e8e /accounts/:id balanceMinor | 65000000 | 65000000 | MATCH |  |
| integrity C | acct_66170e8e ledgerMinor | 65000000 | 65000000 | MATCH |  |
| integrity C | acct_66170e8e wallet status (my classify of raw delta/in-flight) | drift | drift | MATCH | delta=-1 out=0 in=0 block API=64326128 |
| feed C | duplicate ids across pages | 0 | 0 | MATCH | 1 pages, 3 items |
| feed C | xfer_ff4d6c8703d94 confirmed signed feed vs ledger net of that transfer on account | 3000000 | 3000000 | MATCH | From @alice_a |
| feed C | xfer_82ae60aff5bb4 confirmed signed feed vs ledger net of that transfer on account | 12000000 | 12000000 | MATCH | From @bob_b |
| feed C | xfer_9de0b8d0de044 confirmed signed feed vs ledger net of that transfer on account | 50000000 | 50000000 | MATCH | On-chain deposit |
| feed C | acct_66170e8e Σ signed feed (excl. unposted pending inbound) vs ledger Σ entries | 65000000 | 65000000 | MATCH | feed total=65000000 unposted-pending-in=0 |
| receipt C | xfer_ff4d6c8703d94 confirmed log#0x0 blk 64326106 tx 0xef0bb19e5405 value | 3000000 | 3000000 | MATCH | receipt.status=0x1 |
| receipt C | xfer_ff4d6c8703d94 confirmed log#0x0 blk 64326106 tx 0xef0bb19e5405 to=feed account wallet | 0x66ba93b289a432f06ae3a1ea2a47a2d32bffff6c | 0x66ba93b289a432f06ae3a1ea2a47a2d32bffff6c | MATCH |  |
| receipt C | xfer_ff4d6c8703d94 confirmed log#0x0 blk 64326106 tx 0xef0bb19e5405 counterparty address vs DB transfer row | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | 0x7afe949b0dea8ea2a3c61c2ed514eaedfdde912e | MATCH | db status=confirmed conf@64326128=23 |
| receipt C | xfer_82ae60aff5bb4 confirmed log#0x0 blk 64326105 tx 0xde407e87eed3 value | 12000000 | 12000000 | MATCH | receipt.status=0x1 |
| receipt C | xfer_82ae60aff5bb4 confirmed log#0x0 blk 64326105 tx 0xde407e87eed3 to=feed account wallet | 0x66ba93b289a432f06ae3a1ea2a47a2d32bffff6c | 0x66ba93b289a432f06ae3a1ea2a47a2d32bffff6c | MATCH |  |
| receipt C | xfer_82ae60aff5bb4 confirmed log#0x0 blk 64326105 tx 0xde407e87eed3 counterparty address vs DB transfer row | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | 0x73c7917d680b18d9a93dd3a2cb305f851a99ac9e | MATCH | db status=confirmed conf@64326128=24 |
| invoice | 2KNNHTPhipxQcyxV amountMinor | 40000000 | 40000000 | MATCH |  |
| invoice | 2KNNHTPhipxQcyxV paidMinor (Σ confirmed payments) | 0 | 0 | MATCH |  |
| invoice | 2KNNHTPhipxQcyxV amountDueMinor = total - confirmed | 40000000 | 40000000 | MATCH | status db=open api=open |
| invoice | 2KNNHTPhipxQcyxV payAmountMinor = amount+tag | 40000991 | 40000991 | MATCH |  |
| invoice | 2KNNHTPhipxQcyxV invoice token in URI == on-chain USDC | 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 | 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 | MATCH |  |
| invoice | GAhdl_DcjFMSZyvt amountMinor | 9000000 | 9000000 | MATCH |  |
| invoice | GAhdl_DcjFMSZyvt paidMinor (Σ confirmed payments) | 0 | 0 | MATCH |  |
| invoice | GAhdl_DcjFMSZyvt amountDueMinor = total - confirmed | 9000000 | 9000000 | MATCH | status db=overdue api=overdue |
| invoice | GAhdl_DcjFMSZyvt payAmountMinor = amount+tag | 9000864 | 9000864 | MATCH |  |
| invoice | GAhdl_DcjFMSZyvt invoice token in URI == on-chain USDC | 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 | 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 | MATCH |  |

---

## Confirm path (blocks mined)

Run started 2026-11-30 17:12 UTC, LOCAL only (PG :5433, api-ts :8123, fork :8545). Script: `scratchpad/proof/proof.py` (reused; extended by `proof_ext.py` = snapshot/diff helpers importing proof.py). Raw snapshots: `scratchpad/proof/snap_before.json`, `snap_after.json`.

### Step 1: BEFORE (fork tip 64326134, 17:14 UTC)
Note: the stack had evolved since the first proof run (tip 64326127 -> 64326134; 8 submitted transfers instead of 2; two invoice payments; a remittance claim). Confirm depth for Base is `MIN_CONFIRMATIONS.base = 10n` (`api-ts/src/services/bank/BankTransferService.ts:114,564`); invoice scanner uses `confirmationsFor(chain)=1` for non-ethereum (`BankPaymentsService.ts:37-38,287`).

proof.py adjustments needed before the BEFORE run (script bugs, not app bugs): (a) unposted-pending-inbound was subtracted wallet-wide from every checking account of that wallet; now per account; (b) held-items list ignored that zero-balance escrow accounts are omitted by the API; (c) classify() now mirrors the receipt-based `explained/unexplained` rule (delta == Σ mined-ok inbound + Σ unmined outbound => settling). Before those fixes the run was 332 compared / 328 match / 4 mismatch (all four traced to (a),(b),(c)); after: **332 / 332 / 0**.

Non-terminal transfers:

| id | type | status | tx | amount | from -> to |
|---|---|---|---|---|---|
| xfer_c39e815f..f461 | internal | submitted | 0x62a5fc4b.. | 1,000,000 | A USDC -> B USDC |
| xfer_f8c90374..9b | internal | submitted | 0x427c6a84.. | 1,000,000 | A -> B |
| xfer_e225830a..c8bb | internal | submitted | 0x26fa76f9.. | 1,000,000 | A -> B |
| xfer_69edc4c1..f26c71 | internal | submitted | 0x66eaedbb.. | 1,000,000 | A -> B |
| xfer_65c56e38..8bad | remittance | submitted | 0xc1d81ac1.. | 1,500,000 | A -> acct_952829f4 (B 2nd checking, same wallet) |
| xfer_046d1e35..e9036de9c | remittance (claim) | submitted | 0x9161b726.. | 3,000,000 | A claim escrow acct_014fd2bb -> C USDC |
| xfer_709d9962..1ce | internal (invoice 7srQpmcbMiKQcQqc) | submitted | 0xb9ceb91e.. | 12,500,000 | A -> B |
| xfer_34882f2c..c67ca8 | internal (invoice oQa1F-aKnP1MdbW_) | submitted | 0xdfe9ea27.. | 12,500,000 | A -> B |

Invoices: 7srQpmcbMiKQcQqc open, payment `ipay_c37b4524..` pending (xfer_709d..); oQa1F-aKnP1MdbW_ open, payment `ipay_bfaf3e7e..` pending (xfer_3488..); 2KNNHTPhipxQcyxV open 40,000,000 and GAhdl_DcjFMSZyvt overdue 9,000,000 untouched.

Reconcile state (`bank_reconcile_state`): Bob wallet 0x73c7..aC9E USDC `settling_overdue` ledger 211,750,000 on-chain 242,250,000 delta 30,500,000 explained 30,500,000; wallet C 0x66ba..Ff6C USDC `drift` ledger 65,000,000 on-chain 67,999,999 (in-flight inbound 3,000,000 minus the deliberate 1-unit leak) delta 2,999,999 explained 3,000,000 unexplained -1, consecutive_drift 18; A wallet 0x7afe.. USDC in_sync 439,750,000 (on-chain 439,750,377: unrealised yield), EURC in_sync 80,000,000; 0x00d1.. USDC in_sync 100,000,000.
Open alerts: `invariant:stuck_transfers` (high, since 16:40:10), `overdue:0x73c7..|base|USDC` (warning, since 16:49:19), `drift:0x66ba..|base|USDC` (critical, since 16:45:10).

Summaries (USD cents; per-account balance = available, holds 0 everywhere): A total 48243 (held 4395) accounts USDC main 295,750,000, EURC 80,000,000, savings 100,000,000, claim/escrow subs 15,000,000 / 5,000,000 / 20,000,000 / 2,000,000 / 2,000,000 / 0; B total 15167 (e331 151,750,000; 952829f4 0); C total 6496 (65,000,000).

### Step 2: advancing the chain (17:14 UTC)
`hardhat_mine 0xc` (12 blocks, tip 64326134 -> 64326146) then 1 block / 6 s while polling. Base needs 10 confirmations (`BankTransferService.ts:114,564`). The app's own `reconcile` job (`BANK_RECONCILE_SECONDS=5`, 5 s floor in `jobs.ts:89`) confirmed all 8 transfers within 6 s (`confirmed_at` 17:14:34). No internal function was called. Other jobs: invoice `payments` job (60 s) marked both invoices paid at 17:15:29; `reconcile-chain` (120 s, `integrity.ts:25`) flipped Bob's wallet to in_sync at 17:15:29 and resolved its overdue alert the same second; `ledger-invariants` (300 s, `integrity.ts:26`) resolved `stuck_transfers` at 17:21:03 (api-ts was restarted by another agent at ~17:16, which reset the 300 s timer, so the resolve came later than the 17:19:29 expected; not a bug).

### Step 3: AFTER verdicts (tip 64326207)
| check | result |
|---|---|
| 8 formerly submitted transfers | all `confirmed`, tx receipts status 0x1 (proof.py receipt rows: from/to/value match feed and DB) |
| ledger entries per transfer | exactly 4 each: 2 `submit` (debit sender, credit clearing acct_153db5ad) + 2 `confirm` (debit clearing, credit recipient). Total entries 66 -> 82 = 8 x 2 new. No duplicate confirm entries (query: 0 rows). Clearing net per transfer 0; clearing account balance 33,500,000 -> 0 |
| balance deltas | B e331 +29,000,000 (4x1M + 2x12.5M); B 952829f4 +1,500,000; C +3,000,000 (claim, once); A checking unchanged 295,750,000 (debited at submit, as designed); clearing -33,500,000; sum of deltas 0 |
| global invariants | transfers with non-zero net: 0; accounts with balance_minor != Σ entries: 0 |
| invoices | 7srQpmcbMiKQcQqc and oQa1F-aKnP1MdbW_ `paid`, paid 12,500,000, payment confirmed; public `/public/bank/invoices/<slug>` returns status paid, `amountDueMinor` 0, `paymentRequest: null` (pub_*.json). 2KNN.. open, GAhd.. overdue unchanged |
| feed | every one of the 8 transfers shows `confirmed` for both parties (A out, B/C in) with identical amounts |
| summaries (USD cents) | A 48252, B 18215, C 6796; proof.py recomputed totals match (floor-per-account sum); held A 4395 unchanged |
| reconcile Bob 0x73c7 | settling_overdue (delta 30,500,000) -> in_sync delta 0 at 17:15:29; warn alert `overdue:0x73c7..` resolved 17:15:29.25 |
| `stuck_transfers` alert | resolved 17:21:03 |
| wallet C 0x66ba | after confirmation: ledger 68,000,000 vs on-chain 67,999,999, delta -1, explained 0, unexplained -1, status `drift` (count 21), critical alert still open |
| proof.py (block 64326207) | 329 compared / 329 matched / 0 mismatched |

### Step 4: repair of the drift
17:22:29 impersonated funded address 0xcDAC..5C43 (set 1 ETH for gas), `USDC.transfer(C, 1)`, tx `0x2003ea828d2797c837bec93ca5ab1736c9b936611993c1d12814d2aaef64f2a3`, block 64326208, status 0x1. The next reconcile-chain run (17:24:03-04) set wallet C `in_sync` (delta 0, count reset to 0) and resolved `drift:0x66ba..|base|USDC` at 17:24:03.888 (opened 16:45:10). It recovered after ONE run, not two (the 2-run rule gates raising, not resolving; `DRIFT_CONFIRM_RUNS`, `integrity.ts:22`). Final proof.py (block 64326219): 339 / 339 / 0. README note updated.

### Step 5: idempotent replay (user A, real `POST /webapp/bank/transfers`)
Entries / transfers / balA / balB / clearing before and after every call: 82 / 27 / 295,750,000 / 180,750,000 / 0, unchanged each time.
| request | response |
|---|---|
| same key `seed-midwalk-1796055965898`, exact original body incl. memo "mid-walk insert" | 200, original `xfer_c39e815f..` returned, no new entries |
| same key, same amount but memo omitted | 409 CONFLICT (request hash covers memo; expected) |
| same key, amount 2,000,000 | 409 CONFLICT, no entries |

### Anomalies / notes
1. Initial proof.py mismatches (4) were script defects (see Step 1), fixed in the script; no app defect.
2. `bank_reconcile_state` for wallet C reported explained 3,000,000 / unexplained -1 while the claim transfer was in flight: the app correctly kept `drift` where the old band logic (`integrity.ts:219` in the earlier run) would have said settling. Improvement confirmed.
3. Alert resolution latency depends on job timers that restart with the process (`jobs.ts:89`): `stuck_transfers` stayed open ~6.5 min after confirmation.
4. Not verified: agent API (`/v1/agent/bank/*`), org/payroll, real mainnet finality/reorgs, KMS signer (stand-in :8099), rate sources.
