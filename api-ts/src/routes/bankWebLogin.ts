/**
 * Browser sign-in approved in Telegram. PUBLIC routes (no session): mounted at /bank/web-login with an IP rate limit.
 *
 * Flow: start (browser gets an 8-char code shown as XXXX-XXXX + a browser-binding cookie; only the cookie's hash is stored) -> the user opens the
 * deep link in Telegram and must TYPE the code the browser shows into the Mini App (server compares; 5 wrong attempts kill the login) ->
 * the SAME browser calls complete (binding cookie + approved + unexpired + unconsumed, one atomic UPDATE) -> a bank-only session:
 * cookie `suwappu_bank_web` (host-only, Strict, Path=/bank), token src 'bank_web' / aud 'suwappu-bank-web' signed with a DERIVED key,
 * plus a `bank_web_sessions` row. `suwappu_auth` is NEVER set or refreshed here.
 */
import { randomBytes } from 'node:crypto'
import { and, eq, gt } from 'drizzle-orm'
import { Either } from 'effect'
import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { EnvService } from '../config/EnvService'
import { bankWebApprovals, users } from '../db/schema'
import { BANK_WEB_COOKIE, BANK_WEB_COOKIE_PATH, BANK_WEB_SESSION_SECONDS, signBankWebToken } from '../lib/bankWebToken'
import { isBankWebHost } from '../lib/bankWebHost'
import { logger } from '../lib/logger'
import { getConnInfo } from 'hono/bun'
import { ownerRateLimit } from '../services/bank/ownerRateLimit'
import { runEffectEither } from '../runtime'
import { deepLinkFor, notifyWebSignIn } from '../services/bank/approvalNotify'
import { maskIp, parseUa } from '../services/bank/approvalSummary'
import { APPROVAL_TTL_MS, MAX_CODE_ATTEMPTS, formatLoginCode, getDb, newApprovalId, loginCodeHash, newLoginCode, safeEqualHex, sha256 } from '../services/bank/webApprovals'
import { createSession } from '../services/bank/webSessions'

export const BINDING_COOKIE = 'suwappu_wl'
const BINDING_PATH = '/bank/web-login'
const MAX_PENDING_PER_IP = 30

export const bankWebLoginRoutes = new Hono()

/**
 * Client IP for sign-in throttling and the approver's "where from" display. web-login is served ONLY via terminal nginx (BANK_WEB_HOSTS), whose
 * X-Forwarded-For reaches us as `<client-supplied...>, <real client>, <edge hop>, <nginx remote_addr>` (Railway appends client + hop; nginx appends
 * its post-realip $remote_addr). Anything left of the real client is attacker-controlled and the entry after it is nginx's (forgeable) leftmost,
 * so the only unforgeable entry is a FIXED distance from the RIGHT: BANK_WEB_LOGIN_PROXY_HOPS (default 3). Shorter or non-IP chains fall back to the socket peer.
 */
export const WEB_LOGIN_PROXY_HOPS = Math.max(1, Number(process.env.BANK_WEB_LOGIN_PROXY_HOPS) || 3)
const looksLikeIp = (s: string): boolean => s.length <= 45 && (/^\d{1,3}(\.\d{1,3}){3}$/.test(s) || /^[0-9a-fA-F:]+$/.test(s) && s.includes(':'))
export type WebLoginIpSource = 'cf' | 'xff' | 'socket' | 'none'
/**
 * Production chain: browser -> Cloudflare -> Worker -> Railway -> terminal nginx -> api-ts. This route is already host-gated (= came through terminal
 * nginx), so CF-Connecting-IP (set by Cloudflare, copied by the Worker) is preferred when it parses as an IP. The generic cf-provenance gate cannot
 * be used here: the Worker does not send that secret. Fallbacks: fixed-hop XFF rule, then the socket peer. Never throws.
 * Residual: a caller hitting the terminal's railway origin directly can forge CF-Connecting-IP; bounded by the global start ceiling.
 */
export function webLoginIpInfo(c: Context): { ip: string; source: WebLoginIpSource } {
	try {
		const cf = (c.req.header('cf-connecting-ip') ?? '').trim()
		if (cf && looksLikeIp(cf)) return { ip: cf, source: 'cf' }
		let socketIp: string | undefined
		try { socketIp = getConnInfo(c).remote.address } catch { socketIp = undefined }
		const xff = (c.req.header('x-forwarded-for') ?? '').split(',').map((p) => p.trim()).filter(Boolean)
		if (xff.length >= WEB_LOGIN_PROXY_HOPS) {
			const hop = xff[xff.length - WEB_LOGIN_PROXY_HOPS]!
			if (looksLikeIp(hop)) return { ip: hop, source: 'xff' }
		}
		const s = socketIp?.trim() ?? ''
		if (s && looksLikeIp(s)) return { ip: s, source: 'socket' }
	} catch { /* fall through */ }
	return { ip: 'unknown', source: 'none' }
}
export function webLoginIp(c: Context): string {
	return webLoginIpInfo(c).ip
}
const resolveRequestIp = webLoginIp

/**
 * Separate buckets (the old single per-IP 30/min shared start+poll+complete). Numbers are per minute, per instance:
 *  - start:    30 / IP (generous: the IP may be a shared bucket if the proxy chain differs from expectations) + 120 GLOBAL ceiling (IP-independent; 429 LOGIN_BUSY)
 *  - poll:     120 / (loginId + binding cookie); a request with NO cookie shares 60 / IP
 *  - complete: 30 / (loginId + binding cookie); no cookie: 30 / IP (it 401s anyway)
 * A browser that holds the binding cookie is therefore never throttled by other users behind the same NAT.
 */
const limited = (scope: string, key: string, max: number): boolean => {
	try { ownerRateLimit(scope, { ownerType: 'wl', ownerId: key }, max); return false } catch { return true }
}
const bindKey = (c: Context, loginId: string): string | null => {
	const secret = getCookie(c, BINDING_COOKIE)
	return secret ? `${loginId.slice(0, 64)}:${sha256(secret).slice(0, 32)}` : null
}

// Round 2: web login exists ONLY on the terminal host(s) (BANK_WEB_HOSTS). Anywhere else (e.g. api.suwappu.bot) it does not exist.
bankWebLoginRoutes.use('*', async (c, next) => {
	if (!(await isBankWebHost(c))) return c.json({ success: false, error: 'NOT_FOUND', error_code: 'NOT_FOUND', message: 'Not found' }, 404)
	await next()
})

const err = (c: any, status: 400 | 401 | 403 | 404 | 429 | 500, code: string, message: string) => {
	c.header('Cache-Control', 'no-store')
	return c.json({ success: false, error: code, error_code: code, message }, status)
}
/** Browser-binding cookie: host-only (no Domain), Strict, Path=/bank/web-login. */
const cookieOpts = (maxAge: number) => ({ httpOnly: true, secure: true, sameSite: 'Strict' as const, path: BINDING_PATH, maxAge })

bankWebLoginRoutes.post('/start', async (c) => {
	const { ip, source } = webLoginIpInfo(c)
	// One line per login start, for verifying the proxy chain after deploy. Never logs cookies or codes.
	logger.info(
		{ xff: (c.req.header('x-forwarded-for') ?? '').slice(0, 300), cfConnectingIpPresent: !!c.req.header('cf-connecting-ip'), cfConnectingIp: (c.req.header('cf-connecting-ip') ?? '').slice(0, 60), derivedIp: ip, source, hops: WEB_LOGIN_PROXY_HOPS },
		'[bank] web-login ip derivation',
	)
	if (limited('wl-start-ip', ip, 30)) return err(c, 429, 'RATE_LIMITED', 'Too many sign-in attempts from this network; try again in a minute')
	if (limited('wl-start-all', 'global', 120)) return err(c, 429, 'LOGIN_BUSY', 'Sign-in is busy right now; try again in a minute')
	const db = await getDb()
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
			// The code is deliberately NOT in the summary: the Mini App must type it, never read it.
			summary: {
				title: 'Sign a browser in to your Suwappu Bank',
				lines: [{ label: 'Warning', value: 'Only type a code that is showing in your own browser right now. Suwappu staff will never ask you for it.' }],
				risk: 'config',
				requestedFrom: { ua: parseUa(ua), ipMasked: maskIp(ip), at: now.toISOString() },
			},
			// Round 2: only an HMAC of the code is stored (the plaintext `code` column stays null).
			codeHash: await loginCodeHash(code),
			bindingHash: sha256(secret),
			status: 'pending',
			expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS),
			requesterIp: ip.slice(0, 64),
			requesterUa: ua?.slice(0, 400) ?? null,
		})
		.returning()
	setCookie(c, BINDING_COOKIE, secret, cookieOpts(Math.floor(APPROVAL_TTL_MS / 1000)))
	c.header('Cache-Control', 'no-store')
	return c.json({ loginId: row!.id, code: formatLoginCode(code), deepLink: await deepLinkFor('weblogin', row!.id), expiresAt: row!.expiresAt.toISOString() })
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
	const bk = bindKey(c, c.req.param('loginId'))
	if (bk ? limited('wl-poll', bk, 120) : limited('wl-poll-anon', resolveRequestIp(c), 60)) return err(c, 429, 'RATE_LIMITED', 'Polling too fast; retry shortly')
	const r = await boundRow(c, c.req.param('loginId'))
	c.header('Cache-Control', 'no-store')
	if (!r) return err(c, 404, 'LOGIN_NOT_FOUND', 'Sign-in not found')
	const status = r.status === 'pending' && r.expiresAt <= new Date() ? 'expired' : r.status === 'approved' && r.expiresAt <= new Date() ? 'expired' : r.status
	return c.json({ status, expiresAt: r.expiresAt.toISOString(), ...(status === 'declined' && r.codeAttempts >= MAX_CODE_ATTEMPTS ? { locked: true } : {}) })
})

bankWebLoginRoutes.post('/complete', async (c) => {
	const body = (await c.req.json().catch(() => null)) as { loginId?: unknown } | null
	const loginId = typeof body?.loginId === 'string' ? body.loginId : ''
	const secret = getCookie(c, BINDING_COOKIE)
	if (!loginId || !secret) return err(c, 401, 'LOGIN_BINDING_MISSING', 'This browser did not start that sign-in')
	if (limited('wl-complete', bindKey(c, loginId) ?? loginId, 30)) return err(c, 429, 'RATE_LIMITED', 'Too many attempts; retry shortly')
	const envR = await runEffectEither(EnvService)
	if (Either.isLeft(envR) || !envR.right.JWT_SECRET) {
		logger.error('[bank] web-login: JWT_SECRET not configured')
		return err(c, 500, 'INTERNAL', 'Internal error')
	}
	const db = await getDb()
	const now = new Date()
	// Pre-check the account BEFORE consuming, so a missing user never burns an approved login (the UPDATE below still re-validates everything).
	const pre = await boundRow(c, loginId)
	if (pre?.status === 'approved' && pre.ownerId) {
		const uid = Number(pre.ownerId)
		const [pu] = Number.isSafeInteger(uid) && uid > 0 ? await db.select({ tg: users.telegramId }).from(users).where(eq(users.id, uid)).limit(1) : []
		if (!pu?.tg) return err(c, 403, 'LOGIN_NOT_APPROVED', 'Account unavailable')
	}
	// ONE atomic conditional UPDATE: binding matches, approved, unexpired, unconsumed -> consumed (the code is wiped).
	const rows = await db
		.update(bankWebApprovals)
		.set({ status: 'consumed', consumedAt: now, code: null, codeHash: null })
		.where(and(eq(bankWebApprovals.id, loginId), eq(bankWebApprovals.kind, 'login'), eq(bankWebApprovals.status, 'approved'), eq(bankWebApprovals.bindingHash, sha256(secret)), gt(bankWebApprovals.expiresAt, now)))
		.returning({ ownerId: bankWebApprovals.ownerId })
	if (rows.length !== 1) {
		const r = await boundRow(c, loginId)
		if (!r) return err(c, 401, 'LOGIN_BINDING_MISSING', 'This browser did not start that sign-in')
		if (r.status === 'consumed') return err(c, 403, 'LOGIN_USED', 'This sign-in was already used')
		if (r.status === 'declined' && r.codeAttempts >= MAX_CODE_ATTEMPTS) return err(c, 403, 'LOGIN_CODE_LOCKED', 'Too many wrong codes; start again')
		if (r.expiresAt <= now || r.status === 'expired') return err(c, 403, 'LOGIN_EXPIRED', 'This sign-in expired; start again')
		return err(c, 403, 'LOGIN_NOT_APPROVED', 'This sign-in has not been approved in Telegram')
	}
	const userId = Number(rows[0]!.ownerId)
	if (!Number.isSafeInteger(userId) || userId <= 0) return err(c, 403, 'LOGIN_NOT_APPROVED', 'Account unavailable')
	const [u] = await db.select({ tg: users.telegramId }).from(users).where(eq(users.id, userId)).limit(1)
	if (!u?.tg) return err(c, 403, 'LOGIN_NOT_APPROVED', 'Account unavailable')
	const ua = c.req.header('User-Agent') ?? null
	const sess = await createSession({ ownerId: String(userId), ua: ua ? parseUa(ua) : null, ipMasked: maskIp(resolveRequestIp(c)), loginApprovalId: loginId, now })
	const iat = Math.floor(now.getTime() / 1000)
	const { token, exp } = signBankWebToken(envR.right.JWT_SECRET, { userId, jti: sess.id, iat })
	// Bank-only credential: host-only (NO Domain attribute), Strict, Path=/bank. Never touches suwappu_auth.
	setCookie(c, BANK_WEB_COOKIE, token, { httpOnly: true, secure: true, sameSite: 'Strict', path: BANK_WEB_COOKIE_PATH, maxAge: BANK_WEB_SESSION_SECONDS })
	deleteCookie(c, BINDING_COOKIE, { path: BINDING_PATH, httpOnly: true, secure: true, sameSite: 'Strict' })
	c.header('Cache-Control', 'no-store')
	// Best effort: tell the user in Telegram that a browser just signed in. A failure never blocks the login.
	void notifyWebSignIn(userId, ua ? parseUa(ua) : 'Unknown browser', maskIp(resolveRequestIp(c))).catch(() => undefined)
	return c.json({ success: true, sessionExpiresAt: new Date(exp * 1000).toISOString() })
})
