# Decision & Lessons Log

Institutional knowledge that is easy to lose: decisions we made, why, and the
incidents that taught us. Newest entries at the top of each section. When you
learn something the hard way, add it here — one short entry beats re-learning it.

Format: **What** / **Why** / **Consequence if ignored**.

Formal architecture choices (decisions with alternatives) live as ADRs in
[`docs/adr/`](adr/README.md); this file is for lessons, gotchas, and incident
learnings. The five foundational decisions below are also recorded as
ADRs 0001–0005.

## Deployment & Operations

### python-worker memory: bound it in-process, don't hunt it cold (2026-09)
- **What**: `bot/services/memory_guard.py` samples RSS every 15s. Above
  `MEMORY_GUARD_SOFT_GB` (3) it arms `tracemalloc` and logs the top allocation
  sites, live-task histogram and gc type histogram; above
  `MEMORY_GUARD_HARD_GB` (6) it logs the same and `os._exit(137)` so Railway's
  `ON_FAILURE` policy restarts it. `railway.python-worker.json` also carries
  `deploy.limitOverride.containers.memoryBytes` (8 GB) as the platform-side
  ceiling, and `api/Dockerfile.railway` sets `MALLOC_ARENA_MAX=2`.
- **Why**: the worker ballooned 2 GB → 27–31 GB on 2026-08-22 and again
  2026-09-07 ~09:39Z, then vanished from the logs with no traceback — a
  platform SIGKILL at the 32 GB plan ceiling. Two weeks of static analysis
  (cost audit F2) found nothing because a SIGKILL leaves no evidence; the
  only way to learn the cause is to have the process report *while* it is
  climbing. Railway bills RAM per minute, so a 6 GB self-restart is ~5x
  cheaper per incident than the kill it replaces, and `ON_FAILURE` only
  restarts on a nonzero exit — a graceful SIGTERM exits 0 and would stay down.
- **Consequence if ignored**: every recurrence costs a silent multi-GB-hour,
  stops `fee_sweeper`/`order_service`/`tx_poller` until the retry cap is hit,
  and teaches us nothing. When the soft report fires, read it and fix the
  loop it names; do not raise the thresholds to make it quiet.

### Railway: a service's source config is not a GitHub connection (2026-08)
- **What**: `serviceInstanceUpdate` writes `repo`/`branch` onto a service;
  `serviceConnect` performs the GitHub authorization and webhook handshake.
  They are separate mutations and only the second makes pushes deploy.
- **Why**: `showcase` in the dev environment showed
  `source: {repo, branch}` in its config and never built. The Railway MCP's
  `update-service` cannot change source, `railway-agent` has no `serviceConnect`
  tool (it says so when asked), `redeploy` explicitly cannot produce a first
  deployment, and `create-deployment` builds a *new* service. The dashboard's
  "Connect repo" is the only one-step path.
- **Also**: `serviceInstanceDeployV2` without a `commitSha` deploys "the commit
  currently associated with the service" — on a never-deployed service that is a
  well-formed no-op that reports success.
- **Consequence if ignored**: hours spent re-triggering a build that was never
  going to fire. Diagnose it by comparing against a sibling service on the same
  repo, branch and watch patterns: if the sibling builds and yours does not, the
  trigger is missing, not the config.

### Boot-time seeding must survive a schema that arrives late (2026-08)
- **What**: anything that writes to dual-owned tables (ADR 0003) at startup has
  to retry, not assume the schema exists.
- **Why**: the autopilot's agent bootstrap ran at boot, failed because
  `autopilot_agents` did not exist yet, and never tried again — leaving the
  environment permanently empty while the API served happily. The tables
  appeared about a minute later, created by the Python stack's
  `_ensure_schema()`, because that environment skips the boot-time drizzle sync.
- **Consequence if ignored**: a one-shot seed loses a race it does not know it
  is in, and the failure looks like "the feature is just empty".

### `NEXT_PUBLIC_*` must be a build arg, not only a runtime variable (2026-08)
- **What**: `showcase/Dockerfile` declares each `NEXT_PUBLIC_*` as an `ARG` and
  threads it into the build environment.
- **Why**: Next inlines these into the client bundle at build time. Setting one
  only as a platform service variable reaches server components at runtime and
  silently misses everything running in the browser.
- **Consequence if ignored**: a page that server-renders correctly and then
  polls the wrong origin forever — right on load, quietly stale after.

### Deploy target is Railway, not AWS
- **What**: All production services deploy to Railway. The `infra/` AWS CDK
  directory is legacy and unused for app deploys.
- **Why**: Migrated off AWS ECS; Railway won on iteration speed for this team.
- **Consequence**: Diagnosing a "prod" issue against AWS wastes hours on the
  wrong environment. Always state which environment you're inspecting first.

### `api.suwappu.bot` serves api-ts, not the Python bot
- **What**: The custom domain routes to the TypeScript API
  (returns `{"service":"suwappu-api-ts"}`). The Python bot has no custom
  domain in prod — use its `*.up.railway.app` host for health checks.
- **Consequence**: Curling `api.suwappu.bot/health` tells you nothing about
  whether the bot is alive. Multiple false "all clear" reports came from this.

### CI green does not mean the bot boots
- **What**: The "Tests & Quality Gates" job never exercises `bot/main.py`'s
  startup import chain. A bad import passes CI, then crashes the bot on deploy.
- **Consequence**: After every deploy run `python3 scripts/status.py` and check
  Railway logs for `ImportError|ModuleNotFound`. The `/ship` skill automates this.

### Polling mode means exactly one bot instance
- **What**: With `USE_WEBHOOK=false` (default) the bot polls Telegram; two
  replicas produce duplicate message handling. Webhook mode is replica-safe.
- **Consequence**: Scaling the python service horizontally without switching to
  webhook mode double-fires every command, including swaps.

## Database

### No Alembic — runtime migrations only
- **What**: Schema changes live in `database/db.py` `_ensure_schema()` and must
  be additive + idempotent. TS side mirrors schema in Drizzle.
- **Why**: One process, zero migration tooling to operate; the DB is shared
  between the Python and TS stacks, so both schemas must stay in sync.
- **Consequence**: A destructive or non-idempotent migration breaks every boot,
  not just one deploy. Dual-ORM changes must touch both stacks (`db-migrate`
  agent, `docs/development/migrations.md`).

## Security & Wallets

### Envelope encryption via KMS is the default
- **What**: Wallet keys use `kms_aesgcm_v2` (KMS envelope encryption); legacy
  `legacy_fernet_v1` blobs auto-migrate on touch. See `docs/KMS_AWS_MIGRATION.md`.
- **Consequence**: Any change touching key material is MONEY-PATH and gets an
  adversarial review before merge.

## Engineering practice

### Public API shapes are mapped explicitly, never serialised ORM rows (2026-08)
- **What**: every field a route returns is written by a `toPublicX()` mapper in
  snake_case. Returning a Drizzle row, or an internal type like
  `OpenPositionSummary`, is not allowed even when the fields happen to look right.
- **Why**: the autopilot shipped twice with camelCase leaking onto the wire. The
  first time, a consumer read `gate_passed` as `undefined` and rendered **every
  fill as a refusal** — the dashboard looked plausible and was completely wrong.
  The second was the same bug in the positions route, found only because the UI
  was built. Neither was caught by types or tests: both sides compiled fine.
- **Consequence if ignored**: a silently wrong client, and column names become
  API surface that breaks the moment the schema is renamed. Pin the casing with
  a test that iterates `Object.keys()` — that is what now catches it.

### A canonical form is a spec, and string encoding is part of it (2026-08)
- **What**: `sha256-canonical-v1` is keys sorted lexicographically, no
  whitespace, and **strings as raw UTF-8** — non-ASCII is not `\uXXXX`-escaped.
- **Why**: verifying a live autopilot commitment with an idiomatic Python
  checker returned MISMATCH on honest data, because `json.dumps` escapes
  non-ASCII by default and every generated thesis contains an em dash. Go's
  `encoding/json` escapes HTML characters for the same class of reason.
- **Consequence if ignored**: for anything published as verifiable, a
  library default silently produces the exact signal of a forgery. Publish the
  pre-image alongside the hash so a mismatch is a diff, not an accusation.

### A paper record must be pessimistic by construction (2026-08)
- **What**: simulated fills are directional (buys above mid, sells below), are
  booked at the fill the executor returned rather than the mid it saw, and pay a
  per-side fee. An instant round trip at an unchanged price must lose money.
- **Why**: the autopilot's paper book had all three wrong at once, each biased
  upward — sells modelled with `1 + impact`, exits marked at the mid, no fees.
- **Consequence if ignored**: the P&L you show people is manufactured, and the
  error is invisible because every individual number looks reasonable. Test the
  invariant ("a round trip loses"), not the arithmetic.

### Shared TS types live in `packages/sdk`, not `packages/shared` (2026-08)
- **What**: the old `packages/shared` directory was removed; the shared-type home for api-ts,
  webapp, and mobile is `packages/sdk/src/types.ts` (`@suwappu/sdk`). Several
  docs (incl. CLAUDE.md) cited the dead path for months, and skills
  `/migrations`, `/new-handler`, `/new-route`, `/new-page`, `/new-test` were
  deleted while docs kept recommending them.
- **Consequence**: this is exactly the drift class `scripts/check_docs_drift.py`
  (the `docs` lane of `verify.sh`) now catches — when renaming or deleting a
  path or skill, sweep the canonical docs in the same PR.

### `tsc` hangs in this repo — use `bun`
- **What**: Full-project `tsc` times out. Use `bun run check` (incremental) and
  `bun` for all JS tooling.

### Async/sync mismatches crash at import time
- **What**: A `def` containing `await` fails when the module loads — i.e. at
  bot boot, in prod, not at call time. Check the whole call chain.

### Docs drift; code is ground truth
- **What**: Design/tokenomics docs and the Anchor program lag the shipped code.
  When a doc and `git log` disagree, the code wins.
- **Consequence**: Reasoning from a stale doc has shipped wrong fee math before.
  Verify claims against current source.

### Verification standard
- **What**: "Done" requires `bash scripts/verify.sh` passing and, for deploys,
  a live check on the deployed URL. Parse/boot/CI prove code *loads*, not that
  a feature *works* — integrations need one real end-to-end exercise.

---
*Add new entries via PR. Keep each entry under ~8 lines.*

### NFT collection numbers come from chain-native ground data, not instinct
- **What**: Suwappu Positions was renumbered 10,000 → 4,444 with two-tier
  $19/$119 pricing and a 555-card on-chain-stamped Founders' Gold edition,
  against verified Robinhood Chain data (Blockscout top-50 by holders +
  cited sale economics for every major 4663 collection). Free mints there
  buy distribution, never floor; premium tiers at ~12% of units carry ~50%
  of revenue (Spritehood); durable floors only come from utility inside the
  token (StonkBrokers, Gremlin Cartel). Evidence and numbers:
  `docs/research/robinhood-chain-nft-*.md`, rationale in
  `nft/position-cards/README.md` and config comments.
- **Also**: an SVG `<rect filter=...>` with no fill defaults to black and
  cairosvg/librsvg (marketplace indexers) drop the filter — the whole
  collection rasterized as black rectangles until the art-director pass
  caught it. Always rasterize through cairosvg before shipping card art.

### Money-path state is validated by replay, against a stated number (2026-08)
- **What**: `python3 -m scripts.replay --days 1` rebuilds per-user money state from
  a deterministically ordered canonical event stream and compares it to the
  aggregates production maintains, checkpointing every 100 events and exiting 1 on
  the first divergence past epsilon. The acceptance claim, adopted from Tektonic's
  ADL reconstruction: **max divergence < $0.01 across all compared accounts at every
  checkpoint**. On a 1,200-swap fixture: 3,467 events, 40 accounts, 35 checkpoints,
  max divergence 0, ~384k events/sec.
- **Why**: incremental accounting drifts silently. An end-of-run total says something
  is wrong somewhere; a checkpoint every 100 events says which event.
- **Consequence**: without the epsilon written down, "the numbers look right" is the
  standard, and a cent of drift per swap is invisible until someone audits a year.

### A pool split must conserve the pool; a threshold must count only settled money
- **What**: two defects found by `scripts/audit/money_precision_scan.py`. The 40/60
  staking/protocol fee split was two independent float multiplications and failed to
  sum back to the net fee in 121 of 2,000 cent-stepped values — now allocated by
  largest-remainder `bot.utils.money.pro_rata` (0 of 2,000 fail). The $10 referral
  volume gate counted `submitted` swaps, which are broadcast but unconfirmed, so a
  referee could cross the payout threshold on volume that later reverted — now
  `COMPLETED` only.
- **Why**: Tektonic quantified greedy allocation as moving $45–52M unnecessarily where
  integer pro-rata cut it to ~$3M, and enforce "0.00% inflation from reverted
  executions" at ingest rather than at query time.
- **Consequence**: allocation dust accrues to whichever side rounds up, and revenue
  reported over in-flight rows is inflated by construction. Use `bot/utils/money`
  for money arithmetic; new money columns are `Numeric(38, 18)`, never `Float`.
- **Correction (2026-08-30)**: the same audit rated 48 existing `Float` money columns
  "high" on the claim that they accumulate drift. Measured, that is false at our scale —
  2,900 sequential partial sells drifted 4.8e-9 USD from exact `Decimal`. Downgraded to
  low. Prefer `Numeric` for new columns because exact representation helps audit and
  comparison, not because doubles lose money here.

### Demo hardening 2026-09-26: eight prod bugs, one root cause each (see docs/demo-readiness.md)
- **What**: On the World ID → ENS passport path alone, prod had: trust layer never
  enabled; secret set under the wrong env name; verifier sent the IDKit envelope
  instead of the bare proof; response checked for a field World never returns;
  staging token header missing; link signal derived from data created in the same
  request; `agent_link_codes.id` with no Postgres sequence (Python-created table,
  Drizzle-inserted); free-tier RPCs exhausted. Every one was invisible to CI.
- **Why**: "verified" in docs pointed at since-replaced code and a laptop, not prod;
  integrations were coded from assumed API shapes with mocked tests; two ORMs own one
  schema and the contract job compares columns, not defaults/sequences; env names
  are not checked against Railway; upstream error bodies (verifier 400, pg error)
  were dropped before logging; several sessions edit one `main` checkout in parallel.
- **Rules from now on**: (1) a claim is "verified" only with an artifact — URL/tx
  hash/request id + timestamp — and it goes stale when the file it names changes.
  (2) Every external integration gets a committed smoke script that hits the real
  sandbox and is re-run after deploy (`scripts/smoke/`). (3) One migration owner per
  table; the shared-DB CI job must diff `information_schema.columns` incl. defaults
  and identity. (4) Env parity: variable NAMES in Railway must match the env schema
  before a deploy (`.env.schema` vs `railway variables`). (5) Never drop an upstream
  error body; wrap with cause (`raise ... from e`, keep `res.text()`). (6) Parallel
  sessions use separate worktrees; `main` is PR-only.

## 2026-11-20 — Admin sign-in by Google email; why a session token alone is not enough

- **Context**: the admin dashboard needed a login a non-technical owner can use
  ("Continue with Google") instead of pasting `ADMIN_API_KEY`.
- **Trap**: the Google OAuth callback mints `src: "weak"`, the same class api-ts
  already refuses for proof-of-possession, and `POST /public/swap/auth` mints a
  token with **no** `src` for a caller-chosen user. "Any valid session JWT" must
  therefore never unlock `/admin/*`.
- **Decision** (`api-ts/src/middleware/adminSessionAuth.ts`): accept a session
  only if it verifies (HS256 pinned), carries a known `src` (absent = reject),
  the request is `GET`/`HEAD`, and the **database** says the token's user owns a
  Google identity with `is_verified = true` whose email is on `ADMIN_EMAILS`.
  Authorisation is a DB fact, not a token claim, so it survives refresh rotation
  and cannot be minted. Non-Google providers are excluded (Twitter hard-codes
  `email_verified=True`). Writes still require the key: the session is a cookie
  and this surface has no CSRF protection.
- **Also**: marketing funnel events are stored first-party in `web_events` with
  no IP/user agent/user id, so the team's own dashboard works without a PostHog
  login. See `docs/deployment/admin-dashboard.md`.


## 2026-11-20 — Dependency audit gate: fix in range, override, then one scoped exception

- **Context**: the `Dependency security scan` job blocks `CI gate`, and it had
  drifted red across six lockfiles, so nothing could merge.
- **Decision**: clear advisories in this order — in-range lockfile bump, then a
  manifest `overrides` pin for a transitive package, and only then a documented
  exception. Exceptions are one advisory and one workspace each
  (`docs/security/dependency-exceptions.md`), wired as a per-directory
  `--ignore` in `.github/workflows/test.yml`, never a global ignore.
- **Gotchas**: `npm audit fix` / `npm update` crash in `webapp/` on a corrupt
  arborist edge; delete only the affected `packages` entries from
  `package-lock.json` and run `npm install --package-lock-only` (twice — the
  first pass can leave an override's own dependencies out, which `npm ci` then
  rejects). A `[skip ci]` journal commit must never be the head of a push that
  also carries code commits: GitHub reads the head commit and skips the whole
  push, so the code is never tested.

## 2026-11-21 — Python x402 moves to the official `x402` SDK (v2); short names stay internal

- **Context**: api-ts speaks x402 v2 on `@x402/core`; the Python verifier
  (`bot/services/x402_service.py`, `POST /internal/x402/verify`) was tx-hash +
  v1 short names only.
- **Decision**: `bot/services/x402_protocol.py` wraps `x402.server.x402ResourceServer`
  + `x402.http.HTTPFacilitatorClient` (exact EVM scheme). CAIP-2 ids
  (`eip155:8453`) are accepted in x402 payloads and by `X402Service`, and
  normalized to the short chain name (`base`) via `normalize_network()`. The
  internal verify endpoint is the exception: it takes short names only (see
  the review fixes below). The internal verify
  contract is additive only: `tx_hash` still works; `payment_payload` is the new
  alternative and is verified **and settled**.
- **Gotchas**: requirements are server-built, never taken from the payload's
  `accepted`. The replay ledger keys on the canonical short name, so the same tx
  can't be consumed once as `eip155:8453` and again as `base` — api-ts must
  consume under the `chain` the verify response returns. Bot-side signed payloads
  are sender-bound **before** settlement (settling moves funds). `batch-settlement`
  vouchers are refused here; api-ts's channel manager owns them. Facilitator is
  off by default (`X402_FACILITATOR_ENABLED`).
- **Review fixes (money-path-reviewer BLOCK)**: `normalize_network` accepts only
  canonical `eip155:<id>` (`int()` let `eip155:08453`/`+8453`/`8_453` alias one
  chain into many ledger keys). The internal tx_hash path still takes **short
  names only** until api-ts consumes under the returned canonical `chain`. Settled
  payloads are re-confirmed on-chain (facilitator's word isn't enough). The
  internal endpoint takes short names on BOTH paths (a payload's settlement tx
  also passes the tx_hash path). Receipt-lag after settle is retried. A
  settlement hash the facilitator returned is recorded on the payment row, which
  stays PENDING (never FAILED) while the outcome is unverified. A facilitator
  timeout returns no hash at all: only the signer and nonce survive, in the log
  and the `x402-settle-intent` marker on `payment.receipt`, and that row needs
  manual reconciliation — no job resolves it yet. The internal payload path requires
  `expected_payers` and binds the signer before
  settling. Open: api-ts's 15s verify timeout is below the facilitator's 90s
  settle timeout — raise it before api-ts starts sending payloads.


## 2026-11-20 — Resolve a hashless swap by the hash recorded at signing, not by its nonce

- **Context**: a `SwapTransaction` whose broadcast outcome was never observed
  (RPC timeout, or the process dying between `send_raw_transaction` and the
  `tx_hash` write) has no hash. `tx_poller` filters its queue on
  `tx_hash IS NOT NULL`, so the row was unresolvable and blocked `resume_dca`.
  The first fix recorded `(sender_address, nonce)` before every EVM broadcast.
- **Trap**: a nonce identifies a *slot*, not a transaction, so that half can
  prove a swap did NOT execute but never that it DID — the recorded nonce may
  be the ERC20 approval's (executors re-fetch it for the swap), and a lost
  broadcast frees its nonce for the wallet's next send. So it concluded FAILED
  from a revert and left every success UNKNOWN.
- **Decision**: also record `intended_tx_hash` — an EVM hash is keccak256 of
  the signed payload, so it is settled at **signing**, one step before the send
  that loses it, and it names one transaction, which disposes of the
  nonce-reuse half outright. One `eth_getTransactionReceipt` on it is
  unambiguous and needs no explorer. `HASH_RESOLVED` is a deliberately
  separate verdict from the nonce path's `RESOLVED` so nobody later extends
  nonce-grade evidence to a success.
- **The trap that nearly shipped**: a hash says WHICH transaction, *not which
  leg*, and that is not the same thing. Recording happens before every send,
  approvals included, so a process killed while an approval's receipt is being
  awaited (Socket waits 120s; a Railway redeploy lands mid-swap) leaves the
  **approval's** hash on the row — mined, successful, no swap ever built.
  Resolving it and believing its success reports COMPLETED for a granted
  allowance and releases a DCA tranche that never traded: the same false
  success the nonce path refuses, reached by a different route. Hence
  `intended_tx_leg` ("swap" | "prep"), written in the same statement as the
  hash so the two can never disagree, with NULL and anything unrecognised
  treated as "prep". Only a swap leg may settle an outcome. Caught in
  money-path review, not by any gate.
- **Keep both**: they prove opposite things. The hash proves the positive but
  cannot prove a negative (a null receipt means "in the mempool" and "never
  broadcast" alike); the nonce proves exactly that negative with two RPC calls
  and no explorer, which is the common case for a lost broadcast. Resolution
  reads the hash first and falls through to the nonce on `HASH_UNMINED`.
  Pre-existing rows have no recoverable hash and stay on the nonce path.
- **Gotchas**: (1) Under the pinned `hexbytes==1.3.1`, `HexBytes.hex()` returns
  the digest with **no `0x` prefix**, so every EVM executor stores a bare hash
  while explorer- and keccak-derived hashes are prefixed. The `tx_hash` column
  holds a mix, and `_hash_claimed_elsewhere` compared the two with `==`, so the
  nonce-reuse guard its own docstring calls load-bearing was a no-op — it now
  matches both spellings and fails closed. Use `Web3.to_hex`, never
  `HexBytes.hex()`. (2) Sign sites are NOT 1:1 with nonce sites: several
  executors sign an approval then the swap, and `_send_and_wait` signs
  repeatedly under a `nonlocal nonce`, so record before *every* send.
  (3) A mined *origin* receipt is not a settled bridge. A revert concludes
  FAILED for all providers, but a **success concludes nothing here**: the hash
  is adopted and the row handed back to the ordinary pass, which owns the
  provider rules. Persisting a non-terminal verdict instead would have
  stranded a cross-chain row in CONFIRMING, which only `0x_crosschain` rows
  are ever re-selected from — a status no pass reads again.
  (4) `_hash_claimed_elsewhere` must check other rows' `intended_tx_hash`, not
  just `tx_hash`: when two rows are hashless from one wallet and only one
  broadcast landed, the row that landed holds that transaction *only* in
  `intended_tx_hash`, so a guard reading `tx_hash` alone would hand the
  transaction to the swap that never sent. (5) A column-add migration that creates its index
  only in the "column was just added" branch gives every upgraded database an
  index and every fresh one none, because `create_all` already includes the
  column — attempt the `IF NOT EXISTS` index on every boot.


## 2026-11-20 — tx_hash has two spellings: canonicalize on write, stay tolerant on read

- **Context**: `requirements.txt` pins `hexbytes==1.3.1` (via `web3==7.16.0`),
  and from hexbytes 1.x on `HexBytes.hex()` returns the digest **without** the
  `0x` prefix. Every EVM executor in `swap_engine` returns `tx_hash.hex()`, so
  EVM swap rows carry bare hashes while provider/explorer hashes are prefixed.
  `SwapTransaction.tx_hash` holds a mix, and so do `bridge_tx_hash`,
  `destination_tx_hash`, `burn_tx_hash` and the x402 payment ledger.
- **Decision**: `0x` + lowercase hex is canonical (what JSON-RPC requires, what
  explorers expect, what `Web3.to_hex` produces). **Normalize on write** at the
  single chokepoint — `swap_engine`'s `_update_tx_hash` closure, not the ~20
  executor returns — and keep **every read tolerant of both forms** via
  `tx_hash_variants()`, because existing rows are deliberately not rewritten.
  Helpers live in `bot/utils/tx_hash.py` (re-exported as
  `bot/services/swap_nonce.py`), mirrored in `api-ts/src/lib/txHash.ts` and
  `webapp/src/lib/chains.ts`.
- **Consequence if ignored**: two distinct failure modes, both verified live.
  (1) **Raw JSON-RPC rejects a bare hash, provider-dependent.**
  `ethereum-rpc.publicnode.com` accepts it; `eth.drpc.org` answers
  `json: cannot unmarshal hex string without 0x prefix into Go`. `*.drpc.org`
  is in the DEFAULT rotation for 14 chains in `bot/config/settings.py` and is
  *first* for tempo. `tx_poller._check_evm_tx` built the receipt call by hand,
  and a strict node's error response carries no `result`, which the poller read
  as "not yet mined" — the swap sat at SUBMITTED forever. This is also the
  broadcast-then-crash recovery path, so it failed exactly when needed.
  (2) **Li.Fi does not recognize a bare hash at all**: `li.quest/v1/status`
  answers "No event found, this transaction was not handled by LI.FI contracts"
  for the prefixed form but "Transaction hash is not found in any chain" for
  the bare one. Note `web3.py` *does* normalize internally, so paths going
  through web3 were never broken — only the hand-built aiohttp payloads were.
- **Gotcha — chain-awareness is not optional**: **TRON txids are canonically
  BARE 64-char hex**, the exact shape of a bare EVM hash, and Solana signatures
  are base58 and case-sensitive. A helper that prefixed any 64-hex string would
  corrupt both, so `canonical_tx_hash` refuses to add a prefix unless it can
  resolve the chain as EVM/Starknet. 43 of 46 configured chains are EVM and
  exactly one is TRON — a near-miss that fails silently.
- **Gotcha — a prefix-only fix can re-open a replay**: the x402/billing ledgers
  key payment consumption on `(chain, tx_hash)`. Switching those reads to the
  canonical key *alone* would make an already-consumed payment look unconsumed,
  re-opening the double-redeem being closed. Always: **check all variants,
  write the canonical form.**
- **Backfill**: deliberately NOT in `_ensure_schema()` — see
  `scripts/backfill_tx_hash_prefix.py`. It rewrites rows on a money-path table,
  and `_ensure_schema` runs on every boot of every replica. The obvious SQL
  (`... WHERE tx_hash NOT LIKE '0x%' AND length(tx_hash)=64`) is **wrong**: it
  matches TRON exactly. Telling EVM from TRON needs the chain registry, which
  is Python, not SQL. Reads are already tolerant, so the backfill is tidying,
  not a correctness fix — an operator runs it after reading the dry run.
- **Deploy ordering matters for the payment ledgers** (found in money-path
  review, no code fix possible): the commits that close the bare/prefixed
  double-redeem switch the ledger **write** to the canonical form in the same
  change that widens the **read**. During a rolling cutover — and separately
  between `api-ts` and `python-api`, which deploy independently — an old
  instance still doing `eq(tx_hash, 'abc…')` will miss the new instance's
  `0xabc…` row and credit the same payment twice. `onConflictDoNothing` does not
  catch it, because the two rows hold different strings. **Ship the tolerant
  readers first and the canonical writers in a later deploy, or run
  single-replica through the cutover.**
- **Cross-table hash comparisons must fold case on BOTH sides.**
  `tx_hash_variants()` carries the *incoming* value's casing plus the lowercase
  spellings — it does **not** cover a mixed-case value already sitting in the
  other column. `/swap/record` accepted any casing, so such rows exist. Review
  found that `scripts/backfill_tx_hash_prefix.py` folding
  `swap_transactions.tx_hash` to lowercase, while
  `execution_child_placements.external_tx_hash` kept its casing, would make the
  legacy-projection identity guard raise on **every** poll pass — before the
  commit, so the swap could never be written COMPLETED or FAILED and the user
  would never be notified. Use `_same_tx_identity()` in
  `bot/services/legacy_swap_execution_adapter.py` as the pattern.
- **Keep the Python and TypeScript hex checks identical.** `bot/utils/tx_hash.py`
  originally used `int(body, 16)`, which also accepts a leading sign and PEP 515
  underscore separators, while the TS `hexBody` used `/^[0-9a-fA-F]+$/`. Both
  write the same `consumed_payments` table, so `aa_bb` would have been two
  different keys for one value. Both now use the regex.


## 2026-11-21 — A broadcast that raised is not a broadcast that failed

- **What**: an exception from `send_raw_transaction` does not prove the
  transaction failed to reach the network. A client-side read timeout on a
  congested RPC raises *after* the node already has it. Every `except` around a
  broadcast treats the outcome as **unknown**, never as "nothing happened".
- **The rule**: draw a hard line at the broadcast call. Failures before it
  (quote rejected, no sponsor wallet, signing, encoding) are safe to retry or to
  fall back from, and that fallback is worth keeping. Failures at or after it
  raise a distinct type that carries `keccak(signed payload)`, computed locally
  *before* the send so the hash is known even when the RPC returned nothing.
  Callers must not retry, re-sign, refund, or fall back to another path that
  broadcasts.
- **Where it lives**: `SwapBroadcastUnknown` (`bot/utils/exceptions.py`), raised
  by `SwapEngine._send_raw_swap_tx` and `_broadcast_evm_tx`;
  `PostBroadcastAmbiguous` (`bot/services/hot_wallet.py`) for custodial
  withdrawals; `PaymasterSubmittedError` vs `PaymasterUnavailableError` on the
  Starknet gasless path. Send every swap leg through `_send_raw_swap_tx`, not
  through a bare `send_raw_transaction`.
- **The hash needs its leg**: only a swap-leg hash may be stored as a swap row's
  `tx_hash`. An approval's hash mines successfully and would settle a swap that
  was never sent. `SwapBroadcastUnknown.leg` carries this.
- **Not instances of this** (checked, don't "fix" them): the private-relay to
  public fallback in `_broadcast_evm_tx` resubmits the *same* signed bytes, so
  there is only one hash; retrying an ERC20 approval is safe because `approve()`
  sets an absolute allowance.
