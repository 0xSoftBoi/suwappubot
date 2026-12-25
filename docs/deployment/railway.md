# Railway deployment

> This is the original migration history. For the current service policy, selective CI,
> watch paths, and Railway's 2026 IaC transition, use
> [Railway build reliability](build-reliability.md) and `railway.services.json`.
>
> **⚠ Config as Code (`railway.json`) is deprecated by Railway — hard cutoff 2026-12-01.**
> The `railway.*.json` files described below stop being read on that date. Read
> [`railway-best-practices.md`](./railway-best-practices.md) for the audit findings
> (including which of these files are *already* not being read) and the
> `.railway/railway.ts` migration runbook.

Migration target: **Superposition's Railway Pro org** (off AWS). This documents how each
service is built and what it needs. The AWS Dockerfiles, `buildspec.yml`s, and GitHub
Actions are intentionally left in place for reversibility — nothing here deletes them.

There are **4 app services** + **Postgres** + **Redis**. Each app service is a separate
Railway service pointing at this one repo with its own Root Directory / Dockerfile.

## Services at a glance

Each service is configured by a committed `railway.json` (config-as-code). The build +
deploy settings (Dockerfile path, healthcheck, restart policy, replicas) live in those
files. **Two settings are NOT expressible in `railway.json` and must be set per service in
the Railway dashboard:** the **Root Directory** and the **Config-as-code path** (which file
to read). Set them as below.

| Service | Root Directory (dashboard) | Config path (dashboard) | Listens on | Notes |
|---|---|---|---|---|
| **python-api** (FastAPI + Telegram bot) | `/` (repo root) | `railway.python-api.json` | `$PORT` (CMD expands it) | New self-contained image + `requirements.txt`. The old `api/Dockerfile` needs the private ECR base — do **not** use it on Railway. |
| **api-ts** (Hono + Effect) | `api-ts` | `railway.json` (auto-detected) | `$PORT` (`Bun.serve({port: env.PORT})`) | Existing Dockerfile works as-is (public ECR base, no AWS auth). |
| **terminal** (Vite + nginx) | `/` (repo root) | `railway.terminal.json` | `$PORT` (`terminal/nginx.conf` is `listen ${PORT}`, envsubst'd at start; Dockerfile defaults `PORT=8080`) | Build context is repo root (copies `packages/design-tokens`). No target-port override needed. `VITE_API_URL` is baked at build time — see below. |
| **showcase** (Next.js) | `/` (repo root) | `railway.showcase.json` | `$PORT` (`next start`) | Requires the root context for `packages/design-tokens`. |

Why distinct filenames for python-api and terminal: both build from repo root (Root
Directory `/`), so they'd both auto-pick a single `/railway.json`. Giving each its own file
+ pointing the service's Config path at it keeps them separate. Only api-ts uses an
isolated subdirectory root; showcase shares root packages and must build from `/`.
`dockerfilePath` in each file is relative to that service's Root Directory.

> Build bases use `public.ecr.aws/...` which is **publicly pullable without AWS auth**
> (originally chosen to dodge Docker Hub rate limits) — keep them; they work on Railway.

### terminal: build-time API URL
`terminal/Dockerfile` bakes `VITE_API_URL` (and optional `VITE_WC_PROJECT_ID`) at build
time via `--build-arg`. On Railway set these as **build-time variables** on the terminal
service (Railway passes service variables as build args), pointing `VITE_API_URL` at the
public python-api domain (e.g. `https://<python-api>.up.railway.app` or your custom
domain). Default in the Dockerfile is `https://api.suwappu.bot`.

## Data services

- **Postgres**: add the Railway Postgres plugin. It exposes `DATABASE_URL`. Reference it
  from python-api and api-ts as `DATABASE_URL=${{Postgres.DATABASE_URL}}`.
  - Python (`database/db.py`) uses **psycopg2** with `sslmode=require` + `connect_timeout`.
    Railway's internal `DATABASE_URL` may be plaintext on the private network; if SSL
    negotiation fails, append `?sslmode=disable` for the internal URL (the code only adds
    `sslmode=require` when no `sslmode=` is already present).
  - Schema is created/migrated at runtime by `_ensure_schema()` (Python) and
    `drizzle-kit migrate/push` in api-ts `start.sh` — no separate migration step.
  - One-time data move from the current DB: `pg_dump` the old DB → `pg_restore`/`psql`
    into Railway Postgres before first boot.
- **Redis**: add the Railway Redis plugin. Reference `REDIS_URL=${{Redis.REDIS_URL}}` on
  python-api and api-ts.

### Postgres connection budget

All services share one Postgres. Production runs with `max_connections = 500`, 3 of them
reserved for superusers (read on 2026-12-25 from the database's Stats tab, when 23 were in
use). A freshly provisioned Postgres usually allows 100, so check this number again after
any restore, migration or major-version upgrade.

| Process | Most it can open | Settings (default) |
|---|---|---|
| `python-api` | 40 | `DB_POOL_SIZE` (15) + `DB_MAX_OVERFLOW` (25) |
| `python-worker` | 41 | Same two settings, plus 1 while the ledger reconciler runs |
| `api-ts` | 81 | `DB_POOL_SIZE` (20) for each of up to 4 pools (main, route capture, World ID, agent passport), plus 1 for the boot-time wallet check |
| `pump-onchain-ingest-prod`, `signal-lab-prod`, migrations, scripts, admin sessions | about 20 (allowance, not enforced) | Set outside this repo's pools |
| **Total** | **about 182 of 497** | |

These are ceilings for one replica of each service. Each extra replica adds its row again.

- `DB_POOL_TIMEOUT_SECONDS` (10) is how long a Python caller waits for a free connection.
  Keep it short: many handlers open a session on the event loop, so a long wait blocks the
  whole process.
- `DB_EXECUTOR_WORKERS` (24) is the number of `run_in_db` threads. Keep it below
  `DB_POOL_SIZE + DB_MAX_OVERFLOW`, because other code opens sessions outside that executor.
  At the defaults it leaves 16 connections for them. Python logs a warning at boot if it
  does not.
- If the server only allows 100 connections, the defaults do not fit. Use
  `DB_POOL_SIZE=8`, `DB_MAX_OVERFLOW=12` and `DB_EXECUTOR_WORKERS=12` on both Python
  services and `DB_POOL_SIZE=8` on `api-ts`: 20 + 21 + 33 = 74, which leaves 23 of the 97
  usable connections for everything else.
- `DB_POOL_SIZE + DB_MAX_OVERFLOW` must allow at least 2 connections, because startup can hold
  one for a lock while it migrates on another. Below that, Python logs a warning and uses an
  overflow of 1.
- To go back to a default, delete the variable. Python reads a blank value as unset, but
  `api-ts` refuses to load a blank `DB_POOL_SIZE`, like its other numeric settings.

Set these per service, not as shared variables: `DB_POOL_SIZE` means a base size in Python
and a hard limit per pool in `api-ts`. They take effect on the next deploy.

## Required environment variables

### python-api (FastAPI + bot)
Required (no default — app fails to start without them):
- `TELEGRAM_BOT_TOKEN`
- `ENCRYPTION_KEY` — 32-byte key for legacy/fallback wallet encryption.

KMS (we moved off AWS KMS to a local env-var KEK — see
`docs` / the KMS migration plan):
- `KMS_PROVIDER=local`
- `WALLET_MASTER_KEK` — generate: `python3 -c "import os,base64;print(base64.b64encode(os.urandom(32)).decode())"`
- During the one-time re-wrap migration only, also set `KMS_KEY_ID`, `KMS_REGION`,
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` so `scripts/rewrap_kms_to_local.py` can
  unwrap existing AWS-wrapped DEKs once. Remove the AWS vars after cutover.

Core:
- `DATABASE_URL`, `REDIS_URL`, `INTERNAL_API_KEY` (shared secret with api-ts)
- `USE_WEBHOOK` — leave `false` (polling) only if **single instance**. For >1 replica set
  `USE_WEBHOOK=true` + `WEBHOOK_URL` + `WEBHOOK_SECRET_TOKEN`.
- Turnkey (primary key custody): `WALLET_PROVIDER=turnkey`, `TURNKEY_ORGANIZATION_ID`,
  `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`.
- RPC/keys as used: `INFURA_API_KEY`, `ALCHEMY_API_KEY`, fee collector addrs, OAuth, etc.
  (see `bot/config/settings.py` for the full field list — pydantic, case-insensitive).
- `ADMIN_TELEGRAM_IDS` — comma-separated Telegram user IDs granted bot admin
  (`/hw`, `/fee`, `/st`, `/m`, `/rewards` epoch ops, custodial hot-wallet setup).
  **Fail-closed**: unset/empty means *nobody* is admin, and features gated on admin
  setup (e.g. custodial deposit wallets via `/hw`) stay disabled. Per environment —
  set it on prod and dev separately. Takes effect on redeploy (Railway restarts the
  service automatically when a variable changes).

### api-ts
- `DATABASE_URL` (**required** at runtime), `REDIS_URL`
- `INTERNAL_API_KEY` (must match python-api), `INTERNAL_API_URL` → python-api internal URL
  (Railway private networking: `http://python-api.railway.internal:$PORT`)
- `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, `TURNKEY_ORGANIZATION_ID`
- `NODE_ENV=production` (selects `drizzle-kit migrate` over `push` in `start.sh`)
- `ALLOWED_ORIGINS` (CORS — include the terminal + showcase domains), `JWT_SECRET`,
  `FEE_WALLET_EVM`, `FEE_WALLET_SOLANA`, `POLYMARKET_CREDENTIAL_KEY` as needed.
- `DEMO_UNMETERED_AGENT_IDS` (optional) — comma-separated agent UUIDs whose
  **quote-class reads only** are exempt from x402 metering (the showcase hero's
  live-quote proxy agent). Frozen at boot: adding or revoking a uuid requires a
  redeploy, not just an env edit. Exempt calls log once per boot and carry an
  `X-Metering-Exempt: demo` response header.

### terminal (build-time)
- `VITE_API_URL` (build arg), `VITE_WC_PROJECT_ID` (build arg, optional).

### showcase
- Typically none beyond defaults; `PORT` is provided by Railway.

## Inter-service networking
Use Railway **private networking** for service-to-service calls (api-ts → python-api
`/internal/*` fallback signing). Set `INTERNAL_API_URL` to the python-api
`*.railway.internal` host so traffic stays on the private network and isn't exposed
publicly.

## Python image notes (`api/Dockerfile.railway`)
- Multi-stage: builder (with `build-essential`/`libpq-dev`) installs into `/opt/venv`;
  runtime is `python:3.12-slim-bookworm`, non-root (`botuser`), copies only `api/ bot/
  database/` + the venv.
- **Python 3.12 is pinned deliberately** — every pin in `requirements.txt` ships a cp312/abi3
  manylinux wheel (solders, pydantic_core, ckzg, cryptography, psycopg2-binary, Pillow).
  Do NOT bump to 3.13/3.14: `coincurve==21.0.0` has no cp313/cp314 wheel, pip resolution
  fails, and every python-api build dies. Dependabot keeps proposing it; it is ignored in
  `.github/dependabot.yml`.
- `requirements.txt` is a **reconstruction** (the real list lived only in the ECR base
  image). The first `docker build` is the validation step. If the pip resolver conflicts
  on a pinned line, relax that one line and rebuild. Packages added beyond the local venv
  freeze are commented inline in `requirements.txt`.
- `boto3` is **not** in the runtime image (it conflicts with the pinned `urllib3` and is
  only needed by the one-time migration). The re-wrap job installs it via
  `scripts/requirements-migrate.txt`. To switch back to AWS KMS at runtime later, add
  `boto3` to `requirements.txt` and relax the `urllib3` pin so botocore can resolve.
- `google-cloud-kms` is commented out; uncomment only if switching to GCP KMS.

## CI/CD — GitHub Action

`.github/workflows/deploy-railway.yml` is an emergency/manual `workflow_dispatch` path.
Normal main/dev deployments come from Railway's native GitHub integration after focused
watch paths and Wait for CI approve the commit. A manual run can target one service or
`all`; it does not create a second push-triggered deployment.

**One-time setup:**
1. In Railway, create a **project token** per environment (Project → Settings → Tokens),
   one scoped to the production environment and one to development.
2. In GitHub, create two **Environments** (repo → Settings → Environments):
   `production` and `development`. In each, add a secret named **`RAILWAY_TOKEN`** set to
   that environment's project token. (Environment-scoped secrets keep prod and dev tokens
   separate while the workflow references a single `RAILWAY_TOKEN` name.)
3. Ensure the Railway **service names** match the workflow's matrix values exactly:
   `python-api`, `api-ts`, `terminal`, `showcase` (rename in Railway or in the workflow).

The token is environment-scoped, so `railway up --ci --service <name>` deploys to the
right environment with no `--environment` flag. `railway up` honors each service's Root
Directory + `railway.json`, so it runs from the repo root for every service.

> The old AWS workflows (`deploy-api.yml`, `deploy-frontend.yml`) are `workflow_dispatch`
> only — they never auto-run, so they don't conflict. Left in place for reversibility.

## Provisioned this session (CLI)

Workspace **Eric Manganaro's Projects** (= Superposition), project **suwappu**
(`428680a3-dd24-4f7c-8349-e66d791b5104`), environment **production**:
- Services created: **Postgres**, **Redis**, **python-api**, **api-ts**, **terminal**,
  **showcase** (the four app services are empty — no source connected yet, so nothing
  has built).
- Variables set:
  - python-api: `KMS_PROVIDER=local`, `WALLET_MASTER_KEK` (minted), `INTERNAL_API_KEY`
    (minted), `WALLET_PROVIDER=turnkey`, `USE_WEBHOOK=false`, `PORT=8000`,
    `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `REDIS_URL=${{Redis.REDIS_URL}}`.
  - api-ts: `NODE_ENV=production`, `INTERNAL_API_KEY` (same minted value),
    `INTERNAL_API_URL=http://python-api.railway.internal:8000`,
    `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `REDIS_URL=${{Redis.REDIS_URL}}`.

> **Back up `WALLET_MASTER_KEK` now.** It was generated and written only to Railway
> (python-api → Variables) — never printed. Copy it to a password manager. After the
> re-wrap migration runs, losing this key = unrecoverable local-KMS wallets. The same
> value must be available to the migration job.

### Remaining manual steps (dashboard-only — CLI/API can't do these)

1. **Per service: Root Directory + Config-as-code path** (Service → Settings):
   | Service | Root Directory | Config-as-code path (absolute) |
   |---|---|---|
   | python-api | `/` | `/railway.python-api.json` |
   | api-ts | `api-ts` | `/api-ts/railway.json` |
   | terminal | `/` | `/railway.terminal.json` |
   | showcase | `/` | `/railway.showcase.json` |
   (Config path does **not** follow Root Directory — give the absolute repo path.)
2. **Source**: connect the GitHub repo `0xSoftBoi/suwappubot` to each service (Settings →
   Source), or deploy via the GitHub Action / `railway up`. If you use native GitHub
   deploys, the `deploy-railway.yml` Action is redundant (pick one to avoid double builds).
3. **terminal**: set **target port = 80** (Settings → Networking) and the build variable
   `VITE_API_URL` = python-api's public URL.
4. **Paste the external secrets** you hold (Variables):
   - python-api: `TELEGRAM_BOT_TOKEN`, **`ENCRYPTION_KEY` (MUST equal the current prod
     value or legacy wallets won't decrypt)**, `TURNKEY_ORGANIZATION_ID`,
     `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, `INFURA_API_KEY`,
     `ALCHEMY_API_KEY`, fee/OAuth vars as used.
   - api-ts: `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, `TURNKEY_ORGANIZATION_ID`,
     `JWT_SECRET`, `FEE_WALLET_EVM`, `FEE_WALLET_SOLANA`, `POLYMARKET_CREDENTIAL_KEY`,
     `ALLOWED_ORIGINS` (terminal + showcase domains).
5. **Generate public domains** (Settings → Networking → Generate Domain) for python-api,
   api-ts, terminal, showcase; then set `VITE_API_URL` and `ALLOWED_ORIGINS` accordingly.
6. **Data**: the Railway Postgres is empty. To carry over users/wallets, `pg_dump` the
   current DB → restore into Railway Postgres, then run the KMS re-wrap (next section)
   **before** the app serves traffic — its v2 wallets are AWS-wrapped and won't decrypt
   under `KMS_PROVIDER=local` until re-wrapped. Starting fresh (no restore) needs no
   migration.

## First deploy run — results & follow-ups

Triggered all four via `railway up` (CLI). Build validation:
- **terminal** — ✅ built and **LIVE** (nginx).
- **python-api** — ✅ build succeeded (reconstructed `requirements.txt` + `Dockerfile.railway`
  validated end-to-end). Crashes at boot only on missing required settings
  `TELEGRAM_BOT_TOKEN` + `ENCRYPTION_KEY`.
- **api-ts** — ✅ build succeeded after fixing a bun bug (see below). Boot blocked on
  missing `TELEGRAM_BOT_TOKEN`, `JWT_SECRET`, `ADMIN_API_KEY`, and a schema step (below).
- **showcase** — ✅ now built and **LIVE**. Was blocked by Railway's build-time
  vulnerability scan on `next@14.2.21` (HIGH: CVE-2025-55184, CVE-2025-67779); fixed by
  bumping to `next@^14.2.35` and regenerating `bun.lock` + `package-lock.json` (the scanner
  reads `package-lock.json`). No documented opt-out for the scan.

Fixes applied this run (committed):
- `api-ts/Dockerfile`: bun was under `/root/.bun`; non-root `USER bun` can't traverse
  `/root` → `bun: Permission denied`. Now installed to `/usr/local`. (Helps AWS too.)
- Historical note: watch paths are repository-root relative even when Root Directory is
  set. The current policy uses `/api-ts/**` for api-ts and root-context paths for showcase.

Deploy mechanics learned (for future CLI deploys):
- `railway up` (no path) for repo-root services (python-api, terminal) + a
  `RAILWAY_DOCKERFILE_PATH` service var (`api/Dockerfile.railway`, `terminal/Dockerfile`),
  since `railway up` only auto-reads a file literally named `railway.json` at the archive
  root. Do **not** pass `.` as the path arg — it errors `prefix not found`.
- `railway up ./<dir> --path-as-root --service <svc>` for subdir services (api-ts, showcase).

Open follow-ups:
- **Secrets** (still required to boot): python-api → `TELEGRAM_BOT_TOKEN`, `ENCRYPTION_KEY`
  (must equal prod); api-ts → `TELEGRAM_BOT_TOKEN`, `JWT_SECRET`, `ADMIN_API_KEY` (reuse
  prod values to avoid invalidating sessions/admin callers). `INTERNAL_API_KEY` already
  minted on both.
- **api-ts schema**: `start.sh` runs `drizzle-kit migrate` when `NODE_ENV=production`, but
  there are no committed migration files (`drizzle/` is empty) → `Can't find
  meta/_journal.json` (non-fatal, startup continues, but schema isn't created). For a fresh
  Railway DB use `drizzle-kit push`; decide migrate-files vs push before relying on api-ts.
- **showcase**: bump `next` (above).
- **Ongoing deploys**: services were deployed via CLI, not connected to GitHub. For
  auto-deploy, either connect the repo + set Root Directory/config path per service
  (dashboard), or use the `deploy-railway.yml` Action with project tokens.

## Live status + backups (clean-start migration)

All four services deploy and run on Railway (project `suwappu`, env `production`):
**terminal**, **showcase**, **api-ts**, **python-api** — all reach SUCCESS. python-api boots
fully (DB schema created, Redis + RPC up, Telegram polling `getUpdates 200`); api-ts runs
`drizzle-kit push` on the fresh DB. Secrets were freshly generated (clean start, no AWS data
carried over): `ENCRYPTION_KEY`, `JWT_SECRET`, `ADMIN_API_KEY`, plus the earlier
`TELEGRAM_BOT_TOKEN`, `WALLET_MASTER_KEK`, `INTERNAL_API_KEY`.

> **Back up `ENCRYPTION_KEY` + `WALLET_MASTER_KEK`** (python-api → Variables) into a password
> manager. Once wallets are created on Railway they're tied to these.

### Never-lose-data backups (open source, provider-portable)
The fix for "I lose data every provider switch" is: **data is durable, compute is
disposable.** You're on vanilla open-source Postgres (portable via `pg_dump`), and Turnkey
holds wallet keys in its TEE — neither is tied to Railway. Two backup layers:
1. **Railway native scheduled backups** (Pro org): Postgres service → Backups → enable.
   Zero setup, daily, retained.
2. **A copy you control** — `scripts/backup-to-r2.sh`: nightly `pg_dump` → S3-compatible
   object storage (Cloudflare R2 / Backblaze B2). Deploy as a Railway **cron service** off
   the `postgres:16` image; set `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `S3_BUCKET`,
   `S3_ENDPOINT`, `AWS_ACCESS_KEY_ID/SECRET`; schedule `0 4 * * *`. **You provide:** an
   R2/B2 bucket + access keys.
3. **Restore drill**: periodically `pg_restore` a dump into a scratch DB — an unrestored
   backup isn't a backup. Restore command is in the script header.

A future provider switch then = `pg_restore` the latest dump (or just repoint
`DATABASE_URL`) — never "start from zero."

### Known follow-ups (non-blocking)
- **Schema bug**: python-api logs `column limit_orders.wallet_id does not exist` on each
  order-check poll. The fresh schema from `_ensure_schema()` (`database/db.py`) doesn't add
  `wallet_id` to `limit_orders`, but `bot/services/orders.py` queries it — a pre-existing
  model/migration mismatch (harmless on an empty DB; limit orders won't work until fixed).
- **Bot persistence is ephemeral**: `data/bot_persistence.pickle` is on the container FS and
  resets on redeploy. Attach a Railway volume at `/app/data` if you want it to persist.
- **Full functionality** still needs (from each service's own dashboard, not prod):
  `TURNKEY_*` (wallets), `INFURA_API_KEY`/`ALCHEMY_API_KEY` (RPC), fee addresses, OAuth.
- **Public domains** not generated yet (Settings → Networking → Generate Domain); then set
  terminal's `VITE_API_URL` + api-ts `ALLOWED_ORIGINS`.

## Cutover order
1. Provision Postgres + Redis; restore data into Postgres.
2. Deploy **python-api** (KMS still `aws` if you have not run the re-wrap yet — see the
   KMS plan; otherwise `local`). Verify `/health`.
3. Run `scripts/rewrap_kms_to_local.py --dry-run --table all` then `--commit`, flip
   `KMS_PROVIDER=local`, redeploy, drop AWS vars.
4. Deploy **api-ts**; point `INTERNAL_API_URL` at python-api's internal host. Verify `/health`.
5. Build/deploy **terminal** with `VITE_API_URL` → python-api public domain (target port 80).
6. Deploy **showcase**.
7. Point custom domains; update `ALLOWED_ORIGINS` and Telegram webhook (if `USE_WEBHOOK=true`).
