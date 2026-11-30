/**
 * Browser sign-in approved in Telegram (WP-B part 2). PUBLIC routes (no session): mounted at /bank/web-login with an IP rate limit.
 *
 * Flow: start (browser gets a 6-char code + a browser-binding cookie; only the cookie's hash is stored) -> the user opens the deep link in Telegram,
 * the Mini App shows the same code and approves (binding the row to their users.id) -> the SAME browser calls complete (binding cookie + status
 * approved + unexpired + unconsumed, one atomic UPDATE) -> the same session cookie Python's _complete_telegram_login mints (+ amr: 'bot_approval').
 */
import jwt from 'jsonwebtoken'
import { and, eq, gt } from 'drizzle-orm'
import { Either } from 'effect'
import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { EnvService } from '../config/EnvService'
import { bankWebApprovals, users, wallets } from '../db/schema'
import { logger } from '../lib/logger'
import { resolveRequestIp } from '../middleware/ipRateLimit'
import { SESSION_COOKIE } from '../middleware/flexAuth'
import { WEB_SESSION_MAX_AGE_SECONDS } from '../middleware/bankAuth'
import { runEffectEither } from '../runtime'
import { deepLinkFor } from '../services/bank/approvalNotify'
import { maskIp, parseUa } from '../services/bank/approvalSummary'
import { APPROVAL_TTL_MS, getDb, newApprovalId, newLoginCode, safeEqualHex, sha256 } from '../services/bank/webApprovals'
import { randomBytes } from 'node:crypto'

export const BINDING_COOKIE = 'suwappu_wl'
const BINDING_PATH = '/bank/web-login'
const MAX_PENDING_PER_IP = 10

export const bankWebLoginRoutes = new Hono()

const err = (c: any, status: 400 | 401 | 403 | 404 | 429 | 500, code: string, message: string) => {
	c.header('Cache-Control', 'no-store')
	return c.json({ success: false, error: code, error_code: code, message }, status)
}
const cookieOpts = (maxAge: number) => ({ httpOnly: true, secure: true, sameSite: 'Lax' as const, path: BINDING_PATH, maxAge })

bankWebLoginRoutes.post('/start', async (c) => {
	const db = await getDb()
	const ip = resolveRequestIp(c)
	const now = new Date()
	const pending = await db
		.select({ id: bankWebApprovals.id })
		.from(bankWebApprovals)
		.where(and(eq(bankWebApprovals.kind, 'login'), eq(bankWebApprovals.status, 'pending'), eq(bankWebApprovals.requesterIp, ip), gt(bankWebApprovals.expiresAt, now)))
		.limit(MAX_PENDING_PER_IP + 1)
	if (pending.length > MAX_PENDING_PER_IP) return err(c, 429, 'RATE_LIMITED', 'Too many sign-in attempts; try again in a few minutes')
	const secret = randomBytes(32).toString('base64url')
	const ua = c.req.header('User-Agent') ?? null
	const code = newLoginCode()
	const [row] = await db
		.insert(bankWebApprovals)
		.values({
			id: newApprovalId('wlg'),
			kind: 'login',
			method: 'POST',
			route: '/web-login',
			path: '/web-login/complete',
			bodyHash: sha256('login'),
			summary: {
				title: 'Sign a browser in to your Suwappu Bank',
				lines: [
					{ label: 'Code', value: code },
					{ label: 'Check', value: 'Approve only if this code is the one your browser shows. Approving signs that browser in to your bank (read access). Moving money still needs your approval for each action.' },
				],
				risk: 'config',
				requestedFrom: { ua: parseUa(ua), ipMasked: maskIp(ip), at: now.toISOString() },
			},
			code,
			bindingHash: sha256(secret),
			status: 'pending',
			expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
			requesterIp: ip.slice(0, 64),
			requesterUa: ua?.slice(0, 400) ?? null,
		})
		.returning()
	setCookie(c, BINDING_COOKIE, secret, cookieOpts(Math.floor(APPROVAL_TTL_MS / 1000)))
	c.header('Cache-Control', 'no-store')
	return c.json({ loginId: row!.id, code, deepLink: await deepLinkFor('weblogin', row!.id), expiresAt: row!.expiresAt.toISOString() })
})

/** Row for this loginId, only when the browser-binding cookie matches (anyone else sees 404 and learns nothing). */
async function boundRow(c: any, loginId: string) {
	const secret = getCookie(c, BINDING_COOKIE)
	if (!secret) return null
	const db = await getDb()
	const [r] = await db.select().from(bankWebApprovals).where(and(eq(bankWebApprovals.id, loginId), eq(bankWebApprovals.kind, 'login'))).limit(1)
	if (!r?.bindingHash || !safeEqualHex(r.bindingHash, sha256(secret))) return null
	return r
}

bankWebLoginRoutes.get('/:loginId', async (c) => {
	const r = await boundRow(c, c.req.param('loginId'))
	c.header('Cache-Control', 'no-store')
	if (!r) return err(c, 404, 'LOGIN_NOT_FOUND', 'Sign-in not found')
	const status = r.status === 'pending' && r.expiresAt <= new Date() ? 'expired' : r.status === 'approved' && r.expiresAt <= new Date() ? 'expired' : r.status
	return c.json({ status, expiresAt: r.expiresAt.toISOString() })
})

bankWebLoginRoutes.post('/complete', async (c) => {
	const body = (await c.req.json().catch(() => null)) as { loginId?: unknown } | null
	const loginId = typeof body?.loginId === 'string' ? body.loginId : ''
	const secret = getCookie(c, BINDING_COOKIE)
	if (!loginId || !secret) return err(c, 401, 'LOGIN_BINDING_MISSING', 'This browser did not start that sign-in')
	const db = await getDb()
	const now = new Date()
	// ONE atomic conditional UPDATE: binding matches, approved, unexpired, unconsumed -> consumed.
	const rows = await db
		.update(bankWebApprovals)
		.set({ status: 'consumed', consumedAt: now })
		.where(and(eq(bankWebApprovals.id, loginId), eq(bankWebApprovals.kind, 'login'), eq(bankWebApprovals.status, 'approved'), eq(bankWebApprovals.bindingHash, sha256(secret)), gt(bankWebApprovals.expiresAt, now)))
		.returning({ ownerId: bankWebApprovals.ownerId })
	if (rows.length !== 1) {
		const r = await boundRow(c, loginId)
		if (!r) return err(c, 401, 'LOGIN_BINDING_MISSING', 'This browser did not start that sign-in')
		if (r.status === 'consumed') return err(c, 403, 'LOGIN_USED', 'This sign-in was already used')
		if (r.expiresAt <= now || r.status === 'expired') return err(c, 403, 'LOGIN_EXPIRED', 'This sign-in expired; start again')
		return err(c, 403, 'LOGIN_NOT_APPROVED', 'This sign-in has not been approved in Telegram')
	}
	const userId = Number(rows[0]!.ownerId)
	const envR = await runEffectEither(EnvService)
	if (Either.isLeft(envR) || !envR.right.JWT_SECRET) {
		logger.error('[bank] web-login: JWT_SECRET not configured')
		return err(c, 500, 'INTERNAL', 'Internal error')
	}
	const [u] = await db.select({ tg: users.telegramId }).from(users).where(eq(users.id, userId)).limit(1)
	if (!u?.tg) return err(c, 403, 'LOGIN_NOT_APPROVED', 'Account unavailable')
	// Same shape as Python _complete_telegram_login: default active wallet, else telegram:<id>.
	const [w] = await db
		.select({ address: wallets.address })
		.from(wallets)
		.where(and(eq(wallets.userId, userId), eq(wallets.isActive, true)))
		.orderBy(wallets.isDefault, wallets.id)
		.limit(1)
	let address = w?.address ?? `telegram:${u.tg}`
	if (w) {
		const all = await db.select({ address: wallets.address, d: wallets.isDefault }).from(wallets).where(and(eq(wallets.userId, userId), eq(wallets.isActive, true)))
		address = (all.find((x) => x.d) ?? all[0])!.address
	}
	const sessionAddress = address.startsWith('0x') ? address.toLowerCase() : address
	const iat = Math.floor(now.getTime() / 1000)
	const exp = iat + WEB_SESSION_MAX_AGE_SECONDS
	const token = jwt.sign(
		{ address: sessionAddress, walletAddress: sessionAddress, user_id: userId, userId, src: 'telegram', amr: 'bot_approval', iat, exp },
		envR.right.JWT_SECRET,
		{ algorithm: 'HS256' },
	)
	setCookie(c, SESSION_COOKIE, token, {
		httpOnly: true,
		secure: true,
		sameSite: 'Lax',
		path: '/',
		maxAge: WEB_SESSION_MAX_AGE_SECONDS,
		...(envR.right.SESSION_COOKIE_DOMAIN ? { domain: envR.right.SESSION_COOKIE_DOMAIN } : {}),
	})
	deleteCookie(c, BINDING_COOKIE, { path: BINDING_PATH, httpOnly: true, secure: true, sameSite: 'Lax' })
	c.header('Cache-Control', 'no-store')
	return c.json({ success: true, sessionExpiresAt: new Date(exp * 1000).toISOString() })
})
