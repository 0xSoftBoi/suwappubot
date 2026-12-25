import { Effect, Either, Option } from 'effect'
import type { Context, Next } from 'hono'
import { getCookie } from 'hono/cookie'
import { EnvService } from '../config/EnvService'
import { isBankWebHost } from '../lib/bankWebHost'
import { logger } from '../lib/logger'
import { runEffectEither } from '../runtime'
import { UserService } from '../services'
import { isCorsOriginAllowed } from './cors'
import { bankRelativePath, requireWebApproval } from './bankWebApproval'
import { BANK_WEB_COOKIE, BANK_WEB_SESSION_SECONDS, verifyBankWebToken } from '../lib/bankWebToken'
import { isSessionLive } from '../services/bank/webSessions'
import { webDenied } from './bankWebPolicy'
import { telegramAuth } from './telegram'

/**
 * Auth for the user-facing bank mounts (/webapp/bank/*, /bank/app/*).
 *
 *  - `miniapp`: valid X-Telegram-Init-Data, exactly the previous telegramAuth() behaviour.
 *  - `web`: ONLY the dedicated host-only `suwappu_bank_web` cookie (src 'bank_web', aud 'suwappu-bank-web', HKDF-derived signing key,
 *    live `bank_web_sessions` row), ONLY on the `/bank/app` mount. NOT Authorization: Bearer, NOT `suwappu_auth` (the generic Telegram-widget
 *    session no longer opens the bank: web access = bot-approved login only), NOT `/webapp/bank`, NOT any agent mount.
 * Init data wins when both are present. A web session gets NO `telegramUser` in context, so every path that reads
 * verified init data (claim eligibility, inbox claim filter) sees none and fails closed.
 */
export type BankAuthSource = 'miniapp' | 'web'
export interface BankAuthContext {
	source: BankAuthSource
	/** users.id (web only; miniapp resolves it from telegramUser as before). */
	userId?: number
	/** Web: session id (jti). */
	sessionId?: string
	iat?: number
	exp?: number
	/** Web: min(exp, iat + 12h) in epoch ms. */
	sessionExpiresAt?: number
	displayName?: string
	handle?: string
	/** Web only: how this session was signed in. A wallet session has a fixed wallet + chain and decides approvals by EIP-712 signature. */
	authMethod?: 'telegram' | 'wallet'
	/** Wallet session: lower-case 0x address. */
	walletAddress?: string
	walletChainId?: number
	/** Wallet session: 'contract' proofs only count on walletChainId. */
	walletProof?: 'eoa' | 'contract'
}

declare module 'hono' {
	interface ContextVariableMap {
		bankAuth: BankAuthContext
	}
}

export const WEB_SESSION_MAX_AGE_SECONDS = BANK_WEB_SESSION_SECONDS
const IAT_SKEW_SECONDS = 60
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
/** The ONLY mount where the bank web cookie is honoured (it is Path=/bank, so it is never sent to /webapp/bank anyway). */
const WEB_MOUNT = '/bank/app'

const deny = (c: Context, status: 401 | 403 | 503, error: string, message: string, extra: Record<string, unknown> = {}) =>
	c.json({ success: false, error, error_code: error, message, ...extra }, status)

type WebResolve =
	| { ok: true; auth: BankAuthContext }
	| { ok: false; status: 401 | 503; error: string; message: string }

async function resolveWebSession(token: string): Promise<WebResolve> {
	const invalid: WebResolve = { ok: false, status: 401, error: 'INVALID_SESSION', message: 'Invalid or unsupported session' }
	const r = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			if (!env.JWT_SECRET) return yield* Effect.fail(new Error('JWT_SECRET not configured'))
			const secret = env.JWT_SECRET
			const claims = yield* Effect.try({ try: () => verifyBankWebToken(token, secret), catch: () => new Error('Invalid bank web token') })
			const users = yield* UserService
			const user = yield* users.getUserById(claims.userId)
			if (Option.isNone(user)) return yield* Effect.fail(new Error('Unknown user'))
			const u = user.value
			// Telegram-approved sessions need a Telegram id; wallet sessions (wallet-only users) do not.
			if (u.telegramId == null && claims.authMethod !== 'wallet') return yield* Effect.fail(new Error('Unknown user'))
			const wa = claims.walletAddress
			const named = [u.firstName, u.lastName].filter(Boolean).join(' ').trim()
			const displayName = named || (wa && u.telegramId == null ? `${wa.slice(0, 6)}...${wa.slice(-4)}` : u.username ? `@${u.username}` : 'Suwappu user')
			return { ...claims, displayName, handle: u.telegramId == null ? undefined : (u.username ?? undefined) }
		}),
	)
	if (Either.isLeft(r)) {
		logger.debug({ reason: r.left instanceof Error ? r.left.message : 'unknown' }, '[bankAuth] web session rejected')
		return invalid
	}
	const { userId, iat, exp, jti, displayName, handle, authMethod, walletAddress, walletChainId, walletProof } = r.right
	const now = Math.floor(Date.now() / 1000)
	if (iat > now + IAT_SKEW_SECONDS || now - iat > BANK_WEB_SESSION_SECONDS) {
		return { ok: false, status: 401, error: 'SESSION_EXPIRED', message: 'Session expired. Sign in again.' }
	}
	// Server-side revocation: a live row is required on EVERY web request (<= 15 s in-memory cache; see services/bank/webSessions.ts).
	let live = false
	try { live = await isSessionLive(jti, String(userId)) } catch (e) {
		logger.error({ err: e instanceof Error ? e.message : 'unknown' }, '[bankAuth] session store unavailable')
		// An outage is NOT a revocation: do not tell the user their session ended.
		return { ok: false, status: 503, error: 'SESSION_UNAVAILABLE', message: 'Sign-in service temporarily unavailable. Try again shortly.' }
	}
	if (!live) return { ok: false, status: 401, error: 'SESSION_REVOKED', message: 'This session ended. Log in with Telegram again.' }
	return {
		ok: true,
		auth: { source: 'web', userId, sessionId: jti, iat, exp, sessionExpiresAt: Math.min(exp, iat + BANK_WEB_SESSION_SECONDS) * 1000, displayName, authMethod, ...(handle ? { handle } : {}), ...(authMethod === 'wallet' ? { walletAddress, walletChainId, walletProof } : {}) },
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

		// 2. Web session: the dedicated bank cookie ONLY, and only on the /bank/app mount.
		const onWebMount = c.req.path === WEB_MOUNT || c.req.path.startsWith(`${WEB_MOUNT}/`)
		// Round 2: the web cookie is honoured ONLY when the request arrived through an allow-listed bank web host (BANK_WEB_HOSTS).
		const cookie = onWebMount && (await isBankWebHost(c)) ? getCookie(c, BANK_WEB_COOKIE) : undefined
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
		if (!session.ok) return deny(c, session.status, session.error, session.message, session.status === 503 ? {} : { loginRequired: true })
		c.set('bankAuth', session.auth)

		// 2b. MINIAPP_ONLY / unclassified GET: a browser never reaches secret-revealing or unreviewed routes, whatever the method.
		const rel = bankRelativePath(c.req.path)
		if (rel === null || webDenied(c.req.method === 'HEAD' ? 'GET' : c.req.method, rel)) {
			return deny(c, 403, 'MINIAPP_ONLY', 'Open this in Telegram')
		}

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
