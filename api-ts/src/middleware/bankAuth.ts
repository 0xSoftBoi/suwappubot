import { Effect, Either, Option } from 'effect'
import type { Context, Next } from 'hono'
import { deleteCookie, getCookie } from 'hono/cookie'
import { EnvService } from '../config/EnvService'
import { logger } from '../lib/logger'
import { runEffectEither } from '../runtime'
import { UserService } from '../services'
import { isCorsOriginAllowed } from './cors'
import { requireWebApproval } from './bankWebApproval'
import { SESSION_COOKIE, verifyAuthJwt } from './flexAuth'
import { telegramAuth } from './telegram'

/**
 * Auth for the user-facing bank mounts (/webapp/bank/*, /bank/app/*).
 *
 *  - `miniapp`: valid X-Telegram-Init-Data, exactly the previous telegramAuth() behaviour.
 *  - `web`: a `suwappu_auth` cookie whose JWT has `src === 'telegram'` (Log in with Telegram). Nothing else is accepted
 *    (siwe / passkey / oauth / weak / no src are rejected), and an Authorization: Bearer header is ignored.
 * Init data wins when both are present. A web session gets NO `telegramUser` in context, so every path that reads
 * verified init data (claim eligibility, inbox claim filter) sees none and fails closed.
 */
export type BankAuthSource = 'miniapp' | 'web'
export interface BankAuthContext {
	source: BankAuthSource
	/** users.id (web only; miniapp resolves it from telegramUser as before). */
	userId?: number
	iat?: number
	exp?: number
	/** Web: min(exp, iat + 12h) in epoch ms. */
	sessionExpiresAt?: number
	displayName?: string
	handle?: string
}

declare module 'hono' {
	interface ContextVariableMap {
		bankAuth: BankAuthContext
	}
}

export const WEB_SESSION_MAX_AGE_SECONDS = 12 * 60 * 60
const IAT_SKEW_SECONDS = 60
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const REFRESH_COOKIE = 'suwappu_refresh'

const deny = (c: Context, status: 401 | 403, error: string, message: string, extra: Record<string, unknown> = {}) =>
	c.json({ success: false, error, error_code: error, message, ...extra }, status)

/** Same attributes Python sets (httponly, secure, samesite=lax, path=/), once with the shared parent domain and once host-only. */
export function clearSessionCookies(c: Context, cookieDomain: string | undefined): void {
	for (const name of [SESSION_COOKIE, REFRESH_COOKIE]) {
		deleteCookie(c, name, { path: '/', httpOnly: true, secure: true, sameSite: 'Lax' })
		if (cookieDomain) deleteCookie(c, name, { path: '/', domain: cookieDomain, httpOnly: true, secure: true, sameSite: 'Lax' })
	}
}

type WebResolve =
	| { ok: true; auth: BankAuthContext }
	| { ok: false; status: 401; error: string; message: string }

async function resolveWebSession(token: string): Promise<WebResolve> {
	const invalid: WebResolve = { ok: false, status: 401, error: 'INVALID_SESSION', message: 'Invalid or unsupported session' }
	const r = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			if (!env.JWT_SECRET) return yield* Effect.fail(new Error('JWT_SECRET not configured'))
			const secret = env.JWT_SECRET
			const decoded = yield* Effect.try({
				try: () => verifyAuthJwt(token, secret) as { userId?: unknown; src?: unknown; iat?: unknown; exp?: unknown },
				catch: () => new Error('Invalid JWT'),
			})
			if (decoded.src !== 'telegram') return yield* Effect.fail(new Error('Unsupported session source'))
			const { userId, iat, exp } = decoded
			if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) return yield* Effect.fail(new Error('Bad userId'))
			if (typeof iat !== 'number' || typeof exp !== 'number') return yield* Effect.fail(new Error('Missing iat/exp'))
			const users = yield* UserService
			const user = yield* users.getUserById(userId)
			if (Option.isNone(user) || user.value.telegramId == null) return yield* Effect.fail(new Error('Unknown user'))
			const u = user.value
			const displayName = [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || (u.username ? `@${u.username}` : 'Suwappu user')
			return { userId, iat, exp, displayName, handle: u.username ?? undefined }
		}),
	)
	if (Either.isLeft(r)) {
		logger.debug({ reason: r.left instanceof Error ? r.left.message : 'unknown' }, '[bankAuth] web session rejected')
		return invalid
	}
	const { userId, iat, exp, displayName, handle } = r.right
	const now = Math.floor(Date.now() / 1000)
	if (iat > now + IAT_SKEW_SECONDS || now - iat > WEB_SESSION_MAX_AGE_SECONDS) {
		return { ok: false, status: 401, error: 'SESSION_EXPIRED', message: 'Session expired. Log in with Telegram again.' }
	}
	return {
		ok: true,
		auth: { source: 'web', userId, iat, exp, sessionExpiresAt: Math.min(exp, iat + WEB_SESSION_MAX_AGE_SECONDS) * 1000, displayName, ...(handle ? { handle } : {}) },
	}
}

export function bankAuth() {
	const miniapp = telegramAuth()
	return async (c: Context, next: Next) => {
		// 1. Init data wins. Exactly the previous behaviour (an invalid init data header is a 401, never a downgrade to the cookie).
		if (c.req.header('X-Telegram-Init-Data')) {
			await miniapp(c, async () => {
				c.set('bankAuth', { source: 'miniapp' })
				await next()
			})
			return
		}

		// 2. Web session: the cookie ONLY.
		const cookie = getCookie(c, SESSION_COOKIE)
		if (!cookie) {
			// No credentials at all: dev bypass (development only) is handled inside telegramAuth(); otherwise a UI-friendly 401.
			if (process.env.NODE_ENV === 'development' && process.env.DEV_AUTH_ENABLED === 'true' && c.req.header('X-Dev-User-Id')) {
				await miniapp(c, async () => {
					c.set('bankAuth', { source: 'miniapp' })
					await next()
				})
				return
			}
			return deny(c, 401, 'UNAUTHENTICATED', 'Missing Telegram authentication', { loginRequired: true })
		}

		c.header('Cache-Control', 'no-store')
		const session = await resolveWebSession(cookie)
		if (!session.ok) return deny(c, session.status, session.error, session.message, { loginRequired: true })
		c.set('bankAuth', session.auth)

		// 3. Browser hardening for every state-changing request.
		if (!SAFE_METHODS.has(c.req.method)) {
			const env = await runEffectEither(EnvService)
			const origin = c.req.header('Origin')
			const allowed = Either.isRight(env) ? env.right.ALLOWED_ORIGINS : ''
			const originOk = !!origin && isCorsOriginAllowed(origin, allowed, process.env.NODE_ENV === 'production')
			if (!originOk || c.req.header('X-Suwappu-Web') !== '1') {
				return deny(c, 403, 'CSRF', 'Cross-site request rejected')
			}
			// 4. Approvals hook (WP-B). Default: denied unless the route is in WEB_SAFE.
			const blocked = await requireWebApproval(c)
			if (blocked) return blocked
		}

		await next()
		c.header('Cache-Control', 'no-store')
	}
}
