import { Schema } from '@effect/schema'
import { Context, Effect, Layer } from 'effect'
import {
	DEFAULT_AGENT_FEE_BPS,
	DEFAULT_FEE_WALLET_EVM,
	DEFAULT_FEE_WALLET_SOLANA,
} from './constants'

export const EnvSchema = Schema.Struct({
	NODE_ENV: Schema.optionalWith(Schema.Literal('development', 'test', 'production'), {
		default: () => 'development' as const,
	}),
	PORT: Schema.optionalWith(Schema.NumberFromString, { default: () => 8000 }),

	// Database
	DATABASE_URL: Schema.optional(Schema.String),
	// Max connections per postgres.js pool. Applied in src/db/client.ts, which reads
	// process.env because some callers open a pool outside Effect.
	DB_POOL_SIZE: Schema.optionalWith(Schema.NumberFromString, { default: () => 20 }),

	// Telegram
	TELEGRAM_BOT_TOKEN: Schema.optional(Schema.String),
	// Telegram bot @username (no @). Used for bank approval / web-login deep links and for
	// Stripe card checkouts started in the bot, which return through a t.me deep link.
	TELEGRAM_BOT_USERNAME: Schema.optionalWith(Schema.String, { default: () => 'suwappubot' }),
	// Where web (non-Telegram) Stripe checkouts return. Must be a page that exists:
	// the old default (first ALLOWED_ORIGINS entry, app.suwappu.bot) has no deployment.
	BILLING_WEB_RETURN_URL: Schema.optionalWith(Schema.String, { default: () => 'https://terminal.suwappu.bot' }),

	// API Keys
	ADMIN_API_KEY: Schema.optional(Schema.String),
	// Comma-separated staff emails that may open the admin dashboard by signing
	// in with Google (read-only). Unset = key-only admin access.
	ADMIN_EMAILS: Schema.optional(Schema.String),
	// Origins whose pages may use that Google session against /admin/*.
	// Defaults to https://suwappu.bot (the site that hosts /admin).
	ADMIN_SESSION_ORIGINS: Schema.optional(Schema.String),

	// Turnkey
	TURNKEY_API_PUBLIC_KEY: Schema.optional(Schema.String),
	TURNKEY_API_PRIVATE_KEY: Schema.optional(Schema.String),
	TURNKEY_ORGANIZATION_ID: Schema.optional(Schema.String),
	TURNKEY_BASE_URL: Schema.optionalWith(Schema.String, {
		default: () => 'https://api.turnkey.com',
	}),

	// Parent domain of the session cookie (must equal Python's SESSION_COOKIE_DOMAIN); used only to clear it on bank logout.
	SESSION_COOKIE_DOMAIN: Schema.optional(Schema.String),

	// JWT
	JWT_SECRET: Schema.optional(Schema.String),

	// Webapp passkey recovery (WebAuthn relying party)
	WEBAPP_RP_ID: Schema.optionalWith(Schema.String, { default: () => 'app.suwappu.bot' }),
	WEBAPP_RP_NAME: Schema.optionalWith(Schema.String, { default: () => 'Suwappu' }),

	// CORS
	ALLOWED_ORIGINS: Schema.optionalWith(Schema.String, {
		default: () =>
			'https://app.suwappu.bot,https://terminal.suwappu.bot,https://www.suwappu.bot,https://suwappu.bot,https://devfront.suwappu.bot,http://localhost:3000,http://localhost:5173',
	}),

	// Bank web (browser) surface: ONLY these hosts may use /bank/web-login/* and the bank web cookie. Comma list, lower-case, no port.
	// Includes the terminal's railway.app host: the Cloudflare Worker re-issues requests there, so terminal nginx forwards THAT Host to api-ts.
	BANK_WEB_HOSTS: Schema.optionalWith(Schema.String, { default: () => 'terminal.suwappu.bot,terminal-production-7906.up.railway.app' }),
	/** Canonical PUBLIC host of the bank web UI: the EIP-4361 `domain` (and uri host) of wallet sign-in. Never derived from the request Host. */
	BANK_WEB_PUBLIC_HOST: Schema.optionalWith(Schema.String, { default: () => 'terminal.suwappu.bot' }),

	// Showcase site base URL — used for web checkout success/cancel redirects
	SHOWCASE_BASE_URL: Schema.optionalWith(Schema.String, {
		default: () => 'https://suwappu.bot',
	}),

	// World ID verification (ETHGlobal Tokyo 2026 "Agent Swap Passport") now
	// lives entirely in ../hackathon/tokyo2026/world-id/config.ts, which reads
	// its own env vars (WORLD_APP_ID, WORLD_RP_ID, RP_SIGNING_KEY, WORLD_ENV,
	// WORLD_ACTION, WORLD_STEP_UP_ACTION, WORLD_APPROVAL_TTL_MS) directly from
	// process.env. The prior WORLD_ID_* vars here belonged to the superseded
	// hand-rolled lib/worldId.ts + middleware/worldIdAuth.ts and have been
	// removed along with those files.

	// Intercepta (ETHGlobal Tokyo 2026 "Agent Swap Passport" — hackathon Phase 2).
	// Address risk screening: GET https://api.web3antivirus.io/api/public/v2/extension/account/{address}/quick-scan.
	// Key is obtained via a self-serve Typeform (docs.web3antivirus.io/reference/getting-started-1)
	// and is NOT YET PROVISIONED as of this build. Unset means lib/intercepta.ts fails closed
	// (screening unavailable -> the metered payment is rejected, never silently allowed through).
	INTERCEPTA_API_KEY: Schema.optional(Schema.String),
	INTERCEPTA_TOXIC_SCORE_THRESHOLD: Schema.optionalWith(Schema.NumberFromString, {
		default: () => 70,
	}),

	// ENS (ETHGlobal Tokyo 2026 "Agent Swap Passport" — hackathon Phase 3).
	// Mints `<agent>.suwappu-agents.eth` ENSv2 subnames on Sepolia once an agent
	// is claimed + World ID-verified. All optional — unset means ensSubname.ts
	// fails closed (mint skipped, agent flow proceeds without an ENS name; this
	// is a nice-to-have identity anchor, never a gate on the claim flow).
	ENS_SEPOLIA_RPC_URL: Schema.optionalWith(Schema.String, {
		default: () => 'https://ethereum-sepolia-rpc.publicnode.com',
	}),
	// Private key of 0x23865aA89E79511950987CC15cd5834BE010E8E7, the account
	// that owns `suwappu-agents.eth` and holds admin roles on its subregistry.
	// Loaded from an env var in real deployments; the hackathon build sandbox
	// keeps it at scripts/.ens_sepolia_key (gitignored, chmod 600) instead.
	ENS_MINTER_PRIVATE_KEY: Schema.optional(Schema.String),
	// Subregistry contract for suwappu-agents.eth (a PermissionedRegistry
	// instance deployed as the child registry of the parent .eth registry
	// entry) — this is what register() is actually called on to mint agent
	// subnames. Deployed and wired via setSubregistry() on 2026-09-26; see
	// docs/plans/ethglobal-tokyo2026-agent-passport.md Phase 3 for tx hashes.
	ENS_SUWAPPU_AGENTS_SUBREGISTRY: Schema.optionalWith(Schema.String, {
		default: () => '0xd617a7918b89c7bac8f85c53e327d034914bd062',
	}),
	// Resolver to attach to each minted subname. Defaults to the shared
	// PublicResolverV2 on Sepolia (verified contract, confirmed via Blockscout
	// as `PublicResolverV2`) rather than PermissionedResolver, which ENSv2
	// docs describe as a per-account proxy meant to be deployed once per
	// name via a factory — unnecessary complexity for a shared hackathon
	// namespace where every subname can safely share one resolver.
	ENS_RESOLVER_ADDRESS: Schema.optionalWith(Schema.String, {
		default: () => '0xd7e590ad0e92a6ac1d81f4483a9b951d3585a50f',
	}),

	// Internal Python API
	INTERNAL_API_KEY: Schema.optional(Schema.String),
	INTERNAL_API_URL: Schema.optionalWith(Schema.String, {
		default: () => 'http://localhost:8000',
	}),

	// Autopilot — autonomous trading agent. Live execution is opt-in and goes
	// through our own agent API, so it needs that API's base URL and an agent
	// API key. Without the key an agent can only run in paper mode.
	AUTOPILOT_API_BASE_URL: Schema.optionalWith(Schema.String, {
		default: () => 'https://api.suwappu.bot',
	}),
	AUTOPILOT_AGENT_API_KEY: Schema.optional(Schema.String),
	/**
	 * Anchoring key for decision commitments. Separate from every trading and
	 * fee key by design — it only ever signs zero-value self-sends carrying the
	 * commitment memo. Unset = no anchoring.
	 */
	AUTOPILOT_ANCHOR_PRIVATE_KEY: Schema.optional(Schema.String),
	AUTOPILOT_ANCHOR_CHAIN: Schema.optionalWith(Schema.String, { default: () => 'base' }),
	/** Required only for agents whose thesis_engine is 'llm'. */
	ANTHROPIC_API_KEY: Schema.optional(Schema.String),
	AUTOPILOT_LLM_MODEL: Schema.optionalWith(Schema.String, { default: () => 'claude-opus-5' }),
	AUTOPILOT_LLM_EFFORT: Schema.optionalWith(Schema.Literal('low', 'medium', 'high'), {
		default: () => 'low' as const,
	}),
	/** Model calls per cycle. The cost ceiling for an LLM-driven agent. */
	AUTOPILOT_LLM_MAX_CALLS: Schema.optionalWith(Schema.NumberFromString, { default: () => 8 }),
	/** Minutes between scheduled cycles. 0 disables the scheduler entirely. */
	AUTOPILOT_CYCLE_MINUTES: Schema.optionalWith(Schema.NumberFromString, { default: () => 0 }),
	// Hosted white-label Telegram bots (services/TenantBotService.ts). 'true' mounts the API;
	// set it on python-api too, which answers the bots' messages.
	TENANT_BOTS_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	// Encrypts bot tokens at rest, 32+ characters. The same value must be set on python-api.
	TENANT_BOT_ENC_KEY: Schema.optional(Schema.String),
	// Public base URL of python-api, where Telegram delivers the bots' messages.
	TENANT_BOT_WEBHOOK_BASE_URL: Schema.optional(Schema.String),
	// Seconds between checks for due scheduled posts. 0 disables them.
	TENANT_BOT_TICK_SECONDS: Schema.optionalWith(Schema.NumberFromString, { default: () => 0 }),
	// Bank pending-transfer reconciler interval in seconds (0 = disabled).
	// Bank job registry (services/bank/jobs.ts). BANK_JOBS_ENABLED=false stops every bank job.
	// BANK_JOB_INTERVALS: comma list of `jobName=seconds` overrides (0 disables that job), e.g. "bills=120,partner-webhooks=0".
	BANK_JOBS_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'true' }),
	BANK_JOB_INTERVALS: Schema.optionalWith(Schema.String, { default: () => '' }),
	BANK_RECONCILE_SECONDS: Schema.optionalWith(Schema.NumberFromString, { default: () => 30 }),
	// Bank M5 ramps. All optional: unset = provider reports PROVIDER_NOT_CONFIGURED.
	BRIDGE_API_KEY: Schema.optional(Schema.String),
	BRIDGE_API_BASE_URL: Schema.optionalWith(Schema.String, { default: () => 'https://api.bridge.xyz/v0' }),
	/** PEM public key returned when the Bridge webhook endpoint was created. */
	BRIDGE_WEBHOOK_PUBLIC_KEY: Schema.optional(Schema.String),
	DUE_API_KEY: Schema.optional(Schema.String),
	DUE_ACCOUNT_ID: Schema.optional(Schema.String),
	DUE_API_BASE_URL: Schema.optionalWith(Schema.String, { default: () => 'https://api.due.network/v1' }),
	/** Comma-separated rails the operator has onboarded on Due (e.g. "sepa,spei"). Unset = Due serves no rail. */
	DUE_ENABLED_RAILS: Schema.optional(Schema.String),
	// Bank M4 remittance. Base URL used to build claim links; expiry in hours; expiry-refund job seconds (0 disables).
	BANK_CLAIM_BASE_URL: Schema.optional(Schema.String),
	// Fixed institution domain advertised in published payment-address documents.
	BANK_PAY_DOMAIN: Schema.optional(Schema.String),
	BANK_REMIT_CLAIM_TTL_HOURS: Schema.optionalWith(Schema.NumberFromString, { default: () => 168 }),
	BANK_REMIT_JOB_SECONDS: Schema.optionalWith(Schema.NumberFromString, { default: () => 300 }),
	/**
	 * JSON describing one PAPER agent this environment should have. Seeded on
	 * boot if missing, never modified if it already exists. Cannot create a live
	 * agent — see services/autopilot/bootstrap.ts.
	 */
	AUTOPILOT_BOOTSTRAP: Schema.optional(Schema.String),

	// Redis
	REDIS_URL: Schema.optional(Schema.String),

	// Sentry error tracking — fully optional. Unset = no-op (no init, no latency,
	// no behavior change). Never required in production; only wire it up when
	// operators provide a DSN.
	SENTRY_DSN: Schema.optional(Schema.String),

	// Sponge Gateway
	SPONGE_API_KEY: Schema.optional(Schema.String),
	SPONGE_WEBHOOK_SECRET: Schema.optional(Schema.String),

	// MPP (Micropayment Protocol)
	MPP_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	MPP_SWAP_PRICE_USD: Schema.optionalWith(Schema.String, { default: () => '0.001' }),

	// Limits the MCP server to read-only tools when true (routes/mcp.ts reads it
	// from process.env on every request).
	MCP_READ_ONLY: Schema.optionalWith(Schema.String, { default: () => 'false' }),

	// Agent pay-per-call metering (x402 prepaid credits).
	// Default OFF so deploying this never blocks existing free agents.
	AGENT_METERING_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	// Comma-separated agent UUIDs (agents.uuid) exempted from metering for
	// quote-class reads ONLY (see middleware/x402Payment.ts's chargeAgentForCall).
	// Purpose-built for the showcase homepage's live-quote widget, which
	// authenticates as a server-side proxy key whose prepaid credits kept
	// draining and going dark. Deliberately NOT a general bypass tier: swap
	// prep/execution and every other resource for these agents stay fully
	// metered. Unset = no exemptions, existing behavior unchanged.
	DEMO_UNMETERED_AGENT_IDS: Schema.optional(Schema.String),
	// Require a server-issued step-up challenge (approval_step_up_challenges)
	// to be presented and consumed before an owner's approve decision is
	// honored. Default OFF so existing owner approve flows are unaffected.
	APPROVAL_STEP_UP_REQUIRED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	// Address that receives USDC topups. Falls back to FEE_WALLET_EVM in code if unset.
	AGENT_METERING_COLLECTOR_ADDRESS: Schema.optional(Schema.String),
	// Network + USDC asset address used in the x402 402 challenge body.
	AGENT_METERING_NETWORK: Schema.optionalWith(Schema.String, { default: () => 'base' }),
	// Base mainnet native USDC (0x833589...2913). Override per-network as needed.
	AGENT_METERING_USDC_ADDRESS: Schema.optionalWith(Schema.String, {
		default: () => '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
	}),
	// Extra x402 payment networks advertised alongside the primary one, comma
	// separated (see config/x402Networks.ts for the registry). Empty by default:
	// enabling a payment rail is a deliberate act. e.g. "robinhood" to accept
	// Paxos USDG on Robinhood Chain (4663).
	X402_EXTRA_NETWORKS: Schema.optionalWith(Schema.String, { default: () => '' }),

	// x402 facilitator (direct on-chain settlement of a single call via the
	// X-PAYMENT header, as an alternative to prepaid credits). OFF by default —
	// when off, the only paid paths are prepaid credits + subscriptions.
	// CDP's hosted facilitator covers Base/Polygon/Arbitrum/World/Solana; our own
	// chains (e.g. Tempo) fall back to the internal Python verifier.
	X402_FACILITATOR_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	X402_FACILITATOR_URL: Schema.optionalWith(Schema.String, {
		default: () => 'https://x402.org/facilitator',
	}),
	// Optional static bearer token for facilitators that accept one. Ignored in
	// favor of CDP JWT auth below when both CDP_API_KEY_ID/SECRET are set.
	X402_FACILITATOR_API_KEY: Schema.optional(Schema.String),
	// CDP hosted mainnet facilitator auth — a CDP API key (from the CDP Portal,
	// https://portal.cdp.coinbase.com/), NOT a wallet/signing key. When both are
	// set, FacilitatorService generates a per-request JWT via @coinbase/x402
	// instead of using X402_FACILITATOR_API_KEY's static bearer token, and (unless
	// X402_FACILITATOR_URL was explicitly overridden) points at CDP's hosted
	// facilitator automatically.
	CDP_API_KEY_ID: Schema.optional(Schema.String),
	CDP_API_KEY_SECRET: Schema.optional(Schema.String),

	// ── x402 v2 batch-settlement (payment channels) ──────────────────────────
	// Agents deposit once into on-chain escrow, then pay every call with an
	// off-chain signed cumulative voucher (verified by ECDSA recovery, no chain
	// round-trip). A channel manager claims many vouchers in one tx and sweeps
	// them to the collector. Needs X402_FACILITATOR_ENABLED=true too (deposits,
	// claims and settles go through the facilitator). OFF by default.
	X402_BATCH_SETTLEMENT_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	// Comma-separated networks (short name or CAIP-2) batch-settlement is offered on.
	X402_BATCH_NETWORKS: Schema.optionalWith(Schema.String, { default: () => 'base' }),
	// Optional dedicated receiver-authorizer EOA key (signs claim/refund
	// authorizations). Recommended by the spec; when unset the facilitator's
	// advertised receiverAuthorizer is used. NOT the collector key — it holds no funds.
	X402_RECEIVER_AUTHORIZER_PK: Schema.optional(Schema.String),
	// Seconds a payer must wait after requesting a timed withdrawal. Claims run far
	// more often than this, so no voucher can be withdrawn out from under us.
	X402_BATCH_WITHDRAW_DELAY_SECS: Schema.optionalWith(Schema.String, { default: () => '86400' }),
	// Run the claim/settle/refund loop in this process. Turn off on extra replicas
	// if you want a single settlement worker (claims are cumulative + idempotent
	// on-chain, so running it on several replicas is safe, just wasteful).
	X402_BATCH_WORKER_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'true' }),
	X402_BATCH_CLAIM_INTERVAL_SECS: Schema.optionalWith(Schema.String, { default: () => '60' }),
	X402_BATCH_SETTLE_INTERVAL_SECS: Schema.optionalWith(Schema.String, { default: () => '300' }),
	X402_BATCH_REFUND_IDLE_SECS: Schema.optionalWith(Schema.String, { default: () => '86400' }),
	// Public origin used for x402 v2 `resource.url` (absolute URL per spec).
	X402_PUBLIC_ORIGIN: Schema.optionalWith(Schema.String, {
		default: () => 'https://api.suwappu.bot',
	}),
	// ERC-8021 builder code (mint at base.dev, ^[a-z0-9_]{1,32}$) — on-chain attribution of x402 settlements.
	X402_BUILDER_CODE: Schema.optional(Schema.String),
	// Dedicated EOA key that signs x402 offers + receipts (offer-receipt extension). Holds no funds.
	X402_RECEIPT_SIGNER_PK: Schema.optional(Schema.String),

	// Recurring crypto billing via Base Spend Permissions (true auto-renew). OFF by
	// default — needs a funded operator (spender) key on Base. SPEND_OPERATOR_PK is
	// the server key that submits approveWithSignature + spend() txs.
	RECURRING_BILLING_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	SPEND_OPERATOR_PK: Schema.optional(Schema.String),
	// SpendPermissionManager deployment (defaults to Base mainnet).
	SPEND_PERMISSION_MANAGER_ADDRESS: Schema.optionalWith(Schema.String, {
		default: () => '0xf85210B21cC50302F477BA56686d2019dC9b67Ad',
	}),

	// Fee Collection (defaults centralized in ./constants — single source of truth)
	FEE_WALLET_EVM: Schema.optionalWith(Schema.String, {
		default: () => DEFAULT_FEE_WALLET_EVM,
	}),
	FEE_WALLET_SOLANA: Schema.optionalWith(Schema.String, {
		default: () => DEFAULT_FEE_WALLET_SOLANA,
	}),
	// Flat agent-surface platform fee (0.3%). NOT tier-aware — see DEFAULT_AGENT_FEE_BPS.
	FEE_BPS: Schema.optionalWith(Schema.NumberFromString, { default: () => DEFAULT_AGENT_FEE_BPS }),

	// Polymarket
	POLYMARKET_CREDENTIAL_KEY: Schema.optional(Schema.String),

	// Stripe billing
	STRIPE_SECRET_KEY: Schema.optional(Schema.String),
	/** Public by design (pk_...): used by the card-reveal client SDK. */
	STRIPE_PUBLISHABLE_KEY: Schema.optional(Schema.String),
	STRIPE_WEBHOOK_SECRET: Schema.optional(Schema.String),
	STRIPE_PRO_PRICE_ID: Schema.optional(Schema.String),
	STRIPE_PREMIUM_PRICE_ID: Schema.optional(Schema.String),
	// Suwappu Bank cards (M6). All optional: absent -> typed PROVIDER_NOT_CONFIGURED errors.
	STRIPE_ISSUING_ENABLED: Schema.optional(Schema.String),
	STRIPE_ISSUING_WEBHOOK_SECRET: Schema.optional(Schema.String),
	BANK_CARD_SETTLEMENT_ADDRESS_EVM: Schema.optional(Schema.String),
	BANK_CARD_SETTLEMENT_ADDRESS_SOLANA: Schema.optional(Schema.String),
	RAIN_API_KEY: Schema.optional(Schema.String),
	RAIN_API_BASE_URL: Schema.optional(Schema.String),

	// ERC-4337 smart accounts (Kernel v0.3.1 via permissionless.js / viem).
	// OFF by default — predicting addresses is always available on supported
	// chains, but submitting UserOperations requires a configured bundler.
	SMART_ACCOUNT_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	// ERC-4337 bundler JSON-RPC endpoint (e.g. Pimlico). Required to send UserOps.
	BUNDLER_RPC_URL: Schema.optional(Schema.String),

	// On-chain fee-cashback rewards (audited SuwappuRewardsDistributor on Base).
	// Both optional — without them the rewards API still serves balances/proofs,
	// it just can't read live isClaimed() state from the chain.
	REWARDS_DISTRIBUTOR_ADDRESS: Schema.optional(Schema.String),
	REWARDS_RPC_URL: Schema.optional(Schema.String),

	// Chain-enforced agent session keys (EIP-7702 + delegation caveats, Base). Default OFF.
	// String 'true'/'false' like the other *_ENABLED flags. Seed = native wei moved from the
	// owner to the fresh session address in the setup tx (default 0.00005 ETH).
	AGENT_SESSION_EXECUTION_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	AGENT_SESSION_GAS_SEED_WEI: Schema.optionalWith(Schema.String, { default: () => '50000000000000' }),
	// Session lifetime in days (clamped 1..90; the chain enforces expiry via TimestampEnforcer).
	AGENT_SESSION_TTL_DAYS: Schema.optionalWith(Schema.String, { default: () => '30' }),
	// Ceiling for a session's daily cap in wei (default 1 ETH). per_tx <= daily <= this.
	AGENT_SESSION_MAX_DAILY_CAP_WEI: Schema.optionalWith(Schema.String, { default: () => '1000000000000000000' }),

	// OpenTelemetry tracing — fully optional, OFF by default. Unset/false = no
	// SDK init, no exporter, no network calls, no added latency (see lib/otel.ts).
	// Follows the same string 'true'/'false' convention as the other *_ENABLED
	// flags above rather than a coerced boolean, for consistency.
	OTEL_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	OTEL_SERVICE_NAME: Schema.optionalWith(Schema.String, { default: () => 'suwappu-api-ts' }),
	// OTLP/HTTP collector base URL (e.g. http://localhost:4318 or a hosted
	// collector). Traces are POSTed to `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`.
	// When unset, the exporter's own default (http://localhost:4318) is used.
	OTEL_EXPORTER_OTLP_ENDPOINT: Schema.optional(Schema.String),

	// Simulated order book at /v1/clob: no funds, in-memory only. Ignored in production.
	CLOB_SIM_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),

	// ETHGlobal Tokyo 2026 hackathon trust layer — additive, default OFF.
	// The master flag gates the whole layer; per-sponsor flags default to the
	// master and can be toggled independently. Uniswap comparison is an
	// explicit opt-in even when the master flag is on.
	HACKATHON_TRUST_LAYER: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	// NEAR Arbiter (NEAR HACKATHON 2026) — additive, default OFF.
	HACKATHON_ARBITER: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	// NEAR testnet wiring for the Arbiter demo. Empty = fixture-replay-only mode.
	NEAR_ARBITER_CONTRACT: Schema.optionalWith(Schema.String, { default: () => '' }),
	NEAR_ARBITER_WASM_URL: Schema.optionalWith(Schema.String, { default: () => '' }),
	NEAR_ARBITER_WASM_HASH: Schema.optionalWith(Schema.String, { default: () => '' }),
	HACKATHON_INTERCEPTA: Schema.optionalWith(Schema.String, { default: () => 'true' }),
	HACKATHON_ENSV2: Schema.optionalWith(Schema.String, { default: () => 'true' }),
	HACKATHON_WORLD_ID: Schema.optionalWith(Schema.String, { default: () => 'true' }),
	// JSON map of internal agent id → ENSv2 agent name, e.g.
	// {"agent_123":"agent.acme.suwappu.eth"}. A bare *.eth identifier passes
	// through directly without a mapping entry.
	HACKATHON_ENSV2_NAMES: Schema.optional(Schema.String),
	UNISWAP_COMPARISON_ENABLED: Schema.optionalWith(Schema.String, { default: () => 'false' }),
	// Sepolia RPC for ENSv2 onchain policy reads. Unset = ENSv2 gate disabled.
	SEPOLIA_RPC_URL: Schema.optional(Schema.String),
})

export type Env = Schema.Schema.Type<typeof EnvSchema>

export class EnvService extends Context.Tag('EnvService')<EnvService, Env>() {}

export const EnvServiceLive = Layer.effect(
	EnvService,
	Effect.sync(() => {
		const env = Schema.decodeUnknownSync(EnvSchema)(process.env)
		if (env.NODE_ENV === 'production') {
			const missing: string[] = []
			if (!env.DATABASE_URL) missing.push('DATABASE_URL')
			if (!env.TELEGRAM_BOT_TOKEN) missing.push('TELEGRAM_BOT_TOKEN')
			if (!env.JWT_SECRET) missing.push('JWT_SECRET')
			if (!env.ADMIN_API_KEY) missing.push('ADMIN_API_KEY')
			if (missing.length > 0) {
				throw new Error(`Missing required env vars for production: ${missing.join(', ')}`)
			}
		}
		// Warn if using default fee wallet addresses
		if (!process.env.FEE_WALLET_EVM) {
			console.warn(
				'[EnvService] WARNING: FEE_WALLET_EVM not set, using default address. Set this in production!',
			)
		}
		if (!process.env.FEE_WALLET_SOLANA) {
			console.warn(
				'[EnvService] WARNING: FEE_WALLET_SOLANA not set, using default address. Set this in production!',
			)
		}
		// CDP facilitator auth (see FacilitatorService.resolveFacilitatorConfig)
		// requires BOTH vars — one without the other is almost certainly a
		// misconfiguration (partial copy-paste from the CDP Portal) and silently
		// falls back to no CDP auth, which then either 401s against CDP's hosted
		// facilitator or falls through to an unauthenticated call. Empty string
		// counts as unset, matching the trim-and-treat-empty-as-unset behavior in
		// resolveFacilitatorConfig.
		const cdpKeyId = env.CDP_API_KEY_ID?.trim()
		const cdpKeySecret = env.CDP_API_KEY_SECRET?.trim()
		if (!!cdpKeyId !== !!cdpKeySecret) {
			console.error(
				'[EnvService] ERROR: only one of CDP_API_KEY_ID / CDP_API_KEY_SECRET is set — ' +
					'CDP facilitator JWT auth requires BOTH. Falling back to no CDP auth for the x402 ' +
					'facilitator path until both are set correctly.',
			)
		}
		return env
	}),
)
