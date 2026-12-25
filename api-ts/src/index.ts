import { Effect } from 'effect'
import { websocket } from 'hono/bun'
import { createApp } from './app'
import { EnvService } from './config/EnvService'
import {
	arbiterEnabled,
	initHackathonEnv,
	trustLayerEnabled,
	worldIdEnabled,
} from './hackathon/env'
import { isWorldIdConfigured } from './hackathon/tokyo2026/world-id/config'
import { flushDataUsage, stopDataUsageFlusher } from './lib/dataUsage'
import { logger } from './lib/logger'
import { runWalletIntegrityCheck } from './lib/walletIntegrityCheck'
import { initOtel, shutdownOtel } from './lib/otel'
import { initSentry } from './lib/sentry'
import { stopA2aCleanup } from './routes/a2a'
import { stopAgentCleanup } from './routes/agent'
import { stopDataLiveTicker } from './routes/data'
import { runEffect, shutdownRuntime } from './runtime'
import { runAutopilotBootstrap } from './services/autopilot/bootstrap'
import { startBankReconciler, stopBankReconciler } from './services/bank/reconciler'
import { startAutopilotScheduler, stopAutopilotScheduler } from './services/autopilot/scheduler'
import { shutdownX402 } from './services/X402ResourceService'
import { startTenantBotScheduler, stopTenantBotScheduler } from './services/tenantBots/scheduler'

async function main() {
	// Get environment config
	const env = await runEffect(
		Effect.gen(function* () {
			return yield* EnvService
		}),
	)

	// Seed the hackathon trust-layer flag snapshot from the decoded
	// EnvService value, before any request can read it. The snapshot is
	// process-lifetime config; request-path gates read it without spinning
	// the Effect runtime.
	initHackathonEnv(env)

	// Fail fast if the trust layer is enabled but World ID isn't actually
	// configured — this exact gap (secret set under the wrong env name) shipped
	// to prod once already (see docs/DECISIONS.md "Demo hardening 2026-09-26").
	if (trustLayerEnabled(env) && worldIdEnabled(env) && !isWorldIdConfigured()) {
		logger.error(
			'[boot] HACKATHON_TRUST_LAYER + World ID enabled but not configured — missing one or more of WORLD_APP_ID / WORLD_RP_ID / RP_SIGNING_KEY',
		)
		process.exit(1)
	}
	if (process.env['WORLD_ENV'] === 'staging' && !process.env['WORLD_STAGING_VERIFICATION_TOKEN']) {
		logger.warn(
			'[boot] WORLD_ENV=staging but WORLD_STAGING_VERIFICATION_TOKEN is unset — World ID staging verification will fail',
		)
	}

	// Initialize Sentry as early as possible — before app/route construction,
	// so any error during startup or the first request is captured. No-op
	// when SENTRY_DSN is unset; never throws (see src/lib/sentry.ts).
	initSentry(env.SENTRY_DSN, env.NODE_ENV)

	// Initialize OpenTelemetry tracing — no-op unless OTEL_ENABLED='true'.
	// Awaited so the dynamic SDK imports (when enabled) complete before the
	// app/middleware stack is built; never throws (see src/lib/otel.ts).
	await initOtel({
		enabled: env.OTEL_ENABLED,
		serviceName: env.OTEL_SERVICE_NAME,
		endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
	})

	// Create app with config
	const app = createApp({
		allowedOrigins: env.ALLOWED_ORIGINS,
		adminApiKey: env.ADMIN_API_KEY,
		adminEmails: env.ADMIN_EMAILS,
		adminSessionOrigins: env.ADMIN_SESSION_ORIGINS,
		jwtSecret: env.JWT_SECRET,
		internalApiKey: env.INTERNAL_API_KEY,
		internalApiUrl: env.INTERNAL_API_URL,
		otelEnabled: env.OTEL_ENABLED,
		hackathonTrustLayer: trustLayerEnabled(env),
		hackathonArbiter: arbiterEnabled(env),
		// Railway names its production environment even where NODE_ENV was never set.
		clobSim:
			env.CLOB_SIM_ENABLED === 'true' &&
			env.NODE_ENV !== 'production' &&
			process.env.RAILWAY_ENVIRONMENT_NAME?.trim().toLowerCase() !== 'production',
		tenantBots: env.TENANT_BOTS_ENABLED === 'true',
	})

	// Start server. `websocket` (from hono/bun) wires the Bun-native WS upgrade
	// handler used by GET /v1/data/live (routes/data.ts's upgradeWebSocket()) —
	// without it Bun.serve has no `websocket` handler to hand upgraded
	// connections off to and hono's upgradeWebSocket() would throw at request time.
	const server = Bun.serve({
		port: env.PORT,
		fetch: app.fetch,
		websocket,
	})

	logger.info(`Suwappu API (TypeScript) running at http://localhost:${server.port}`)
	logger.info(`Environment: ${env.NODE_ENV}`)
	logger.info(`Database: ${env.DATABASE_URL ? 'configured' : 'not configured'}`)

	// Read-only boot check; logs counts only and never blocks or fails startup.
	void runWalletIntegrityCheck(env.DATABASE_URL).catch(() => {})

	// Seed the paper agent this environment declares, if it is missing. Paper
	// only, and never modifies an agent that already exists. If the schema is not
	// up yet (dual-owned tables — see ADR 0003), the scheduler retries it.
	const seeded = await runAutopilotBootstrap(env.AUTOPILOT_BOOTSTRAP)

	// Autopilot — periodic autonomous trading cycles. Disabled unless
	// AUTOPILOT_CYCLE_MINUTES is set, and each agent still has to be `active`
	// and (for real money) explicitly in live mode.
	startAutopilotScheduler(env.AUTOPILOT_CYCLE_MINUTES, seeded ? undefined : env.AUTOPILOT_BOOTSTRAP)

	// Bank pending-transfer reconciler (BANK_RECONCILE_SECONDS, 0 disables).
	startBankReconciler(env)

	// Scheduled posts of hosted Telegram bots. Needs both settings; neither is on by default.
	if (env.TENANT_BOTS_ENABLED === 'true') startTenantBotScheduler(env.TENANT_BOT_TICK_SECONDS)

	// Graceful shutdown
	const shutdown = async () => {
		logger.info('Shutting down...')
		stopA2aCleanup()
		stopAgentCleanup()
		stopDataLiveTicker()
		stopAutopilotScheduler()
		stopBankReconciler()
		stopTenantBotScheduler()
		// Drain the write-behind usage buffer before stopping the flush timer —
		// otherwise any unflushed /v1/data/* request counts from the last <30s
		// are silently dropped on every deploy/restart.
		await flushDataUsage()
		stopDataUsageFlusher()
		server.stop()
		await shutdownOtel()
		// Claim + settle outstanding batch-settlement vouchers before exit.
		await Promise.race([shutdownX402(), new Promise((r) => setTimeout(r, 20_000))])
		await shutdownRuntime()
		process.exit(0)
	}

	process.on('SIGINT', shutdown)
	process.on('SIGTERM', shutdown)
}

main().catch((err) => {
	logger.error({ err }, 'Failed to start server')
	process.exit(1)
})
