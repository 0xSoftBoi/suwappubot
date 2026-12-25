/**
 * Suwappu Bank routes. Two Hono apps share handlers via routes/bank/*:
 *   bankWebappRoutes -> /webapp/bank   (Telegram initData auth, owner = users.id)
 *   bankAgentRoutes  -> /v1/agent/bank (agent bearer token, owner = agents.id)
 * Org-API-key-only callers (no agent) are rejected until the M11 partner module adds an owner mapping.
 */
import { randomUUID } from 'node:crypto'
import { Effect, Either, Option } from 'effect'
import type { Context } from 'hono'
import { getAddress } from 'viem'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { mapErrorToResponse } from '../errors'
import { logger } from '../lib/logger'
import type { Agent } from '../db'
import { agentFlexAuth, bankAuth, rateLimit } from '../middleware'
import { deleteCookie } from 'hono/cookie'
import { BANK_WEB_COOKIE, BANK_WEB_COOKIE_PATH } from '../lib/bankWebToken'
import { listActive, revokeOne, revokeOthers, signInContext, toSessionView } from '../services/bank/webSessions'
import { runEffectEither } from '../runtime'
import { UserService } from '../services'
import { BankError } from '../services/bank/errors'
import { classifyFailure } from '../services/bank/failureText'
import type { BankOwner } from '../services/bank/db'
import { type BankRouteApp, type BankRouteDeps, registerAll } from './bank/index'
import { inboxApprovals, registerApprovals } from './bank/approvals'
import { setRetryAfter } from './bank/retry'

const run: BankRouteDeps['run'] = async (c, effect) => {
	const result = await runEffectEither(effect)
	if (Either.isLeft(result)) {
		const e = result.left as unknown
		if (e instanceof BankError) {
			// LOCK_BUSY is retryable with the SAME idempotency key.
			setRetryAfter(c, e)
			if (e.code === 'DB') {
				// Internal failure: generic body + correlation id only (detail is in the server log under that id).
				const correlationId = e.correlationId ?? randomUUID()
				if (!e.correlationId) logger.error({ correlationId, err: e.message }, '[bank] internal error')
				return c.json({ success: false, error: 'INTERNAL', error_code: 'INTERNAL', message: 'Internal error', correlation_id: correlationId }, 500)
			}
			// UPSTREAM messages embed raw RPC/provider text: fixed classified message to the client, raw text server-side only.
			let message = e.message
			if (e.code === 'UPSTREAM') {
				logger.error({ code: e.code, err: e.message }, '[bank] upstream failure')
				message = 'An upstream service failed or is temporarily unavailable. Please try again.'
			}
			return c.json(
				{ success: false, error: e.code, error_code: e.code, message, ...(e.missing ? { missing: e.missing } : {}), ...(e.reason ? { reason: e.reason } : {}) },
				e.status as 400,
			)
		}
		const { status, body } = mapErrorToResponse(e)
		return c.json(body, status)
	}
	return c.json({ success: true, ...(result.right as object) })
}

/**
 * Response scrubber (defence in depth): raw failure text from executors/RPC (may embed provider URLs with API keys, addresses) must never reach a client.
 * Any string-valued failure field in a bank JSON response is replaced by the classified safe message plus a stable `<field>Code`; raw text stays in the DB/logs.
 * `failureReason` objects ({code,message}, the feed shape) are already safe and left alone.
 */
const FAILURE_KEYS = new Set(['failureReason', 'failure_reason', 'lastError', 'last_error', 'settlementError', 'settlement_error'])
export const scrubFailures = (v: unknown): unknown => {
	if (Array.isArray(v)) return v.map(scrubFailures)
	if (v && typeof v === 'object') {
		const o = v as Record<string, unknown>
		const out: Record<string, unknown> = {}
		for (const [k, val] of Object.entries(o)) {
			if (typeof val === 'string' && (FAILURE_KEYS.has(k) || (k === 'error' && o.status === 'failed'))) {
				const f = classifyFailure(val)
				out[k] = f.message
				out[`${k}Code`] = f.code
			} else out[k] = scrubFailures(val)
		}
		return out
	}
	return v
}
const failureScrubber = async (c: Context, next: () => Promise<void>) => {
	await next()
	const res = c.res
	if (!res.headers.get('content-type')?.includes('application/json')) return
	let body: unknown
	try { body = await res.clone().json() } catch { return }
	const headers = new Headers(res.headers)
	headers.delete('content-length')
	c.res = new Response(JSON.stringify(scrubFailures(body)), { status: res.status, headers })
}

const webappDeps: BankRouteDeps = {
	audience: 'webapp',
	run,
	resolveOwner: async (c: Context): Promise<BankOwner> => {
		// Web session (bank-only cookie): bankAuth already resolved users.id from the verified, live session.
		const ba = c.get('bankAuth')
		if (ba?.source === 'web') {
			if (!ba.userId) throw new HTTPException(401, { message: 'Invalid session' })
			return { ownerType: 'user', ownerId: String(ba.userId) }
		}
		const tg = c.get('telegramUser')
		if (!tg) throw new HTTPException(401, { message: 'Missing Telegram authentication' })
		const user = await runEffectEither(
			Effect.gen(function* () {
				const users = yield* UserService
				return yield* users.getUserByTelegramId(tg.id)
			}),
		)
		if (Either.isLeft(user) || Option.isNone(user.right)) throw new HTTPException(404, { message: 'User not found' })
		return { ownerType: 'user', ownerId: String(user.right.value.id) }
	},
}

const agentDeps: BankRouteDeps = {
	audience: 'agent',
	run,
	resolveOwner: async (c: Context): Promise<BankOwner> => {
		const agent = c.get('agent') as Agent | undefined
		if (!agent) throw new HTTPException(403, { message: 'Bank endpoints require an agent bearer token (suwappu_sk_*)' })
		return { ownerType: 'agent', ownerId: String(agent.id) }
	},
}

export const bankWebappRoutes: BankRouteApp = new Hono()
bankWebappRoutes.use('*', bankAuth())
bankWebappRoutes.use('*', failureScrubber)

// Session info for the web UI (both auth sources). Unauthenticated callers never reach it: bankAuth answers 401 {loginRequired:true}.
bankWebappRoutes.get('/session', async (c) => {
	const ba = c.get('bankAuth')
	if (ba.source === 'web') {
		const sic = ba.sessionId && ba.userId ? await signInContext(String(ba.userId), ba.sessionId) : { otherActiveSessions: 0, lastSignIn: null }
		return c.json({
			...sic,
			source: 'web',
			sessionId: ba.sessionId,
			user: { displayName: ba.displayName ?? 'Suwappu user', ...(ba.handle ? { handle: ba.handle } : {}) },
			approvalsRequired: true,
			sessionExpiresAt: ba.sessionExpiresAt ? new Date(ba.sessionExpiresAt).toISOString() : undefined,
			authMethod: ba.authMethod ?? 'telegram',
			approvalMethod: ba.authMethod === 'wallet' ? 'wallet' : 'telegram',
			...(ba.authMethod === 'wallet' ? { walletAddress: ba.walletAddress ? getAddress(ba.walletAddress) : undefined, walletChainId: ba.walletChainId, walletProof: ba.walletProof } : {}),
		})
	}
	const tg = c.get('telegramUser')
	return c.json({
		source: 'miniapp',
		user: { displayName: [tg?.first_name, tg?.last_name].filter(Boolean).join(' ') || (tg?.username ? `@${tg.username}` : 'Suwappu user'), ...(tg?.username ? { handle: tg.username } : {}) },
		approvalsRequired: false,
		approvalMethod: 'telegram',
	})
})

// Sign-in visibility for a browser session (not a money action; WEB_OK_GET / WEB_SAFE). Owner-scoped via ba.userId; the current session is flagged.
bankWebappRoutes.get('/session/sessions', async (c) => {
	const ba = c.get('bankAuth')
	if (ba?.source !== 'web' || !ba.userId) return c.json({ success: false, error: 'WEB_SESSION_REQUIRED', error_code: 'WEB_SESSION_REQUIRED' }, 403)
	return c.json({ success: true, sessions: (await listActive(String(ba.userId))).map((r) => ({ ...toSessionView(r), current: r.id === ba.sessionId })) })
})
bankWebappRoutes.post('/session/revoke-others', async (c) => {
	const ba = c.get('bankAuth')
	if (ba?.source !== 'web' || !ba.userId || !ba.sessionId) return c.json({ success: false, error: 'WEB_SESSION_REQUIRED', error_code: 'WEB_SESSION_REQUIRED' }, 403)
	return c.json({ success: true, revoked: await revokeOthers(String(ba.userId), ba.sessionId) })
})
bankWebappRoutes.post('/session/revoke', async (c) => {
	const ba = c.get('bankAuth')
	if (ba?.source !== 'web' || !ba.userId) return c.json({ success: false, error: 'WEB_SESSION_REQUIRED', error_code: 'WEB_SESSION_REQUIRED' }, 403)
	const b = (await c.req.json().catch(() => null)) as { sessionId?: unknown } | null
	if (typeof b?.sessionId !== 'string' || !b.sessionId || b.sessionId.length > 80) return c.json({ success: false, error: 'VALIDATION_ERROR', error_code: 'VALIDATION_ERROR' }, 400)
	return c.json({ success: true, revoked: await revokeOne(String(ba.userId), b.sessionId) })
})

// Safe for both sources (listed in WEB_SAFE). A web session is revoked server-side (the copied cookie dies too) and the bank cookie cleared.
bankWebappRoutes.post('/session/logout', async (c) => {
	const ba = c.get('bankAuth')
	if (ba?.source === 'web' && ba.sessionId && ba.userId) await revokeOne(String(ba.userId), ba.sessionId)
	deleteCookie(c, BANK_WEB_COOKIE, { path: BANK_WEB_COOKIE_PATH, httpOnly: true, secure: true, sameSite: 'Strict' })
	return c.json({ success: true })
})
bankWebappRoutes.use('/inbox', inboxApprovals(webappDeps))
registerApprovals(bankWebappRoutes, webappDeps)
registerAll(bankWebappRoutes, webappDeps)

export const bankAgentRoutes: BankRouteApp = new Hono()
bankAgentRoutes.use('*', agentFlexAuth())
bankAgentRoutes.use('*', rateLimit())
bankAgentRoutes.use('*', failureScrubber)
registerAll(bankAgentRoutes, agentDeps)
