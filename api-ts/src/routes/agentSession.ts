/**
 * /v1/agent/wallet/session — chain-enforced session key setup / status / revoke (MONEY-PATH, beta, Base).
 * Gated by AGENT_SESSION_EXECUTION_ENABLED (default off => 404). Logic lives in
 * services/AgentSessionService.ts; delegation encoding in lib/sessionDelegation.ts.
 *
 * Timeout risk: POST does four Turnkey signatures + RPC reads inside one request. Bun.serve's default
 * idleTimeout is 10 s and no per-request extension helper exists in this codebase, so a slow Turnkey
 * can cause the client connection to drop while the handler continues; the row then stays truthful
 * ('pending' with a tx hash, or 'failed') and GET resolves it.
 */
import { Effect, Either } from 'effect'
import { Hono } from 'hono'
import { EnvService } from '../config/EnvService'
import type { Agent } from '../db'
import { requireDb } from '../db'
import { agentError } from '../lib/agentError'
import { logger } from '../lib/logger'

import { agentFlexAuth } from '../middleware/agentFlexAuth'
import { recordUsage } from '../middleware/recordUsage'
import { rateLimit } from '../middleware/rateLimit'
import { requireScope } from '../middleware/requireScope'
import { runEffectEither } from '../runtime'
import { createSession, getSession, revokeSession, SessionServiceError, type SessionDeps } from '../services/AgentSessionService'
import { TurnkeyService, WalletCheckUnavailableError } from '../services/TurnkeyService'
import { runEffect } from '../runtime'
import { CreateWalletSessionSchema, formatZodErrors } from './validators'

type Ctx = { Variables: { agent: Agent } }
export const agentSessionRoutes = new Hono<Ctx>()

agentSessionRoutes.use('*', agentFlexAuth())
agentSessionRoutes.use('*', rateLimit())
// Parity with /wallet/policy: agentRoutes' catch-all recordUsage() does not run because this router is mounted first.
agentSessionRoutes.use('*', recordUsage())
agentSessionRoutes.get('*', requireScope('trade:read'))
agentSessionRoutes.post('*', requireScope('swap:execute'))
agentSessionRoutes.delete('*', requireScope('swap:execute'))
// Wallet sessions act on an agent's own managed wallet, so they need an agent
// key. agentFlexAuth authenticates EITHER an org API key OR an agent, never both;
// with an org key `agent` is unset and every handler below would fail on it.
agentSessionRoutes.use('*', async (c, next) => {
	if (!c.get('agent')) {
		return agentError(c, 403, 'UNAUTHORIZED', 'Wallet sessions require an agent API key (suwappu_sk_...), not an organisation key.')
	}
	await next()
})

const warned = new Set<string>()
function warnOnce(name: string, value: string) {
	if (warned.has(name)) return
	warned.add(name)
	logger.warn({ env: name, valueLen: String(value).length }, 'agent_session: unparseable env setting; using the built-in default')
}

async function loadDeps(agentId: number): Promise<Either.Either<SessionDeps, unknown>> {
	return runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			if (env.AGENT_SESSION_EXECUTION_ENABLED !== 'true') return null
			const db = yield* requireDb
			const turnkey = yield* TurnkeyService
			let seed = 50_000_000_000_000n
			try {
				const s = BigInt(env.AGENT_SESSION_GAS_SEED_WEI)
				if (s <= 0n) throw new Error('non-positive')
				seed = s
			} catch {
				warnOnce('AGENT_SESSION_GAS_SEED_WEI', env.AGENT_SESSION_GAS_SEED_WEI)
			}
			let ttlDays: number | undefined
			if (/^\s*\d+\s*$/.test(env.AGENT_SESSION_TTL_DAYS)) ttlDays = Number.parseInt(env.AGENT_SESSION_TTL_DAYS, 10)
			else warnOnce('AGENT_SESSION_TTL_DAYS', env.AGENT_SESSION_TTL_DAYS)
			// Unparseable => undefined => service default (1 ETH); never widened.
			let maxDailyCapWei: bigint | undefined
			try {
				const m = BigInt(env.AGENT_SESSION_MAX_DAILY_CAP_WEI)
				if (m <= 0n) throw new Error('non-positive')
				maxDailyCapWei = m
			} catch {
				warnOnce('AGENT_SESSION_MAX_DAILY_CAP_WEI', env.AGENT_SESSION_MAX_DAILY_CAP_WEI)
			}
			const deps: SessionDeps = {
				db,
				internalUrl: env.INTERNAL_API_URL,
				internalKey: env.INTERNAL_API_KEY,
				gasSeedWei: seed,
					ttlDays,
					maxDailyCapWei,
				signDigest: (subOrgId, owner, digest, opts) =>
					runEffect(
						turnkey
							.verifyAgentWallet(agentId, subOrgId, owner, 'evm')
							.pipe(
								// Turnkey's read API being down must not keep a session key alive on-chain.
								// revokeSession still checks that the signature recovers to `owner`.
								Effect.catchAll((e) => {
									if (!opts?.revoking || !(e instanceof WalletCheckUnavailableError)) return Effect.fail(e)
									logger.warn({ event: 'agent_session_revoke_unverified', agentId }, 'agent_session: wallet check unavailable; signing the revoke anyway')
									return Effect.void
								}),
								Effect.zipRight(turnkey.signRawPayload(subOrgId, digest.slice(2), owner, 'HASH_FUNCTION_NO_OP', 'PAYLOAD_ENCODING_HEXADECIMAL')),
							),
					).then((r) => ({ signature: r.signature as `0x${string}` })),
			}
			return deps
		}),
	) as any
}

async function withDeps(c: any, fn: (deps: SessionDeps) => Promise<Response>): Promise<Response> {
	const loaded: any = await loadDeps(c.get('agent').id)
	if (Either.isLeft(loaded)) return agentError(c, 503, 'INTERNAL', 'Session service unavailable')
	if (!loaded.right) return agentError(c, 404, 'NOT_FOUND', 'Chain-enforced agent sessions are not enabled')
	try {
		return await fn(loaded.right)
	} catch (e) {
		if (e instanceof SessionServiceError) {
			const code = e.reason === 'WALLET_NOT_FOUND' ? 'WALLET_NOT_FOUND' : e.reason === 'SESSION_NOT_FOUND' ? 'NOT_FOUND' : e.status === 502 ? 'UPSTREAM_ERROR' : e.status === 503 ? 'INTERNAL' : 'VALIDATION_ERROR'
			return agentError(c, e.status, code, e.message, { reason: e.reason, ...e.extra })
		}
		return agentError(c, 502, 'UPSTREAM_ERROR', 'Session operation failed')
	}
}

// Agent-key requests carry no organisation (see the guard above), so session
// audit rows go to the global chain, as other agent-key calls do.
const AUDIT_ORG: string | null = null
const chainOk = (c: any) => {
	const ch = (c.req.query('chain') ?? 'base').toLowerCase()
	return ch === 'base'
}

agentSessionRoutes.post('/', async (c) => {
	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}
	const parsed = CreateWalletSessionSchema.safeParse(body)
	if (!parsed.success) return c.json({ success: false, error: 'Validation error', error_code: 'VALIDATION_ERROR', fields: formatZodErrors(parsed.error) }, 400)
	const agent = c.get('agent')
	return withDeps(c, async (deps) => {
		const out = await createSession(deps, agent as any, AUDIT_ORG, { perTxCapWei: BigInt(parsed.data.per_tx_cap_wei), dailyCapWei: BigInt(parsed.data.daily_cap_wei) })
		return c.json({ success: true, status: 'pending', setup_tx_hash: out.setup_tx_hash, session_address: out.session_address, expires_at: out.expires_at, policy: out.policy, note: out.broadcast === 'submitted' ? 'Setup transaction submitted. Poll GET /v1/agent/wallet/session until status is active.' : 'Setup transaction broadcast could not be confirmed; it may still land. Poll GET /v1/agent/wallet/session; the status resolves from the on-chain receipt.' }, 202)
	})
})

agentSessionRoutes.get('/', async (c) => {
	if (!chainOk(c)) return agentError(c, 400, 'CHAIN_UNSUPPORTED', 'Only chain=base is supported')
	const agent = c.get('agent')
	return withDeps(c, async (deps) => c.json({ success: true, session: await getSession(deps, agent as any, AUDIT_ORG) }))
})

agentSessionRoutes.delete('/', async (c) => {
	if (!chainOk(c)) return agentError(c, 400, 'CHAIN_UNSUPPORTED', 'Only chain=base is supported')
	const agent = c.get('agent')
	return withDeps(c, async (deps) => {
		const out = await revokeSession(deps, agent as any, AUDIT_ORG)
		return c.json({
			success: true,
			...out,
			...(out.onchain.submitted
				? {}
				: { warning: 'The API stopped using the session key, but the on-chain revoke was NOT submitted. The delegation REMAINS VALID ON-CHAIN for anyone holding the session key until the owner disables it.' }),
		})
	})
})

