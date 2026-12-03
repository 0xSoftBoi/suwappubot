/**
 * Wallet sign-in for the bank web UI (WP-W1). PUBLIC routes, mounted at /bank/web-login/wallet, same host gate as the Telegram web login.
 *
 *  challenge: validates {address, chainId}, stores a single-use nonce row (sha256 of the exact EIP-4361 message) and returns that message.
 *  verify:    message must be byte-identical to the issued one (hash), the nonce is consumed by ONE conditional UPDATE before any RPC (so a
 *             nonce gets exactly one signature attempt), then the signature is verified on the message's chain (EOA / ERC-1271 / ERC-6492).
 *             Success -> same `suwappu_bank_web` cookie + `bank_web_sessions` row as the Telegram login, with auth_method 'wallet'.
 * Never logs signatures or full messages.
 */
import { randomBytes } from 'node:crypto'
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm'
import { Either } from 'effect'
import { Hono, type Context } from 'hono'
import { setCookie } from 'hono/cookie'
import { createSiweMessage, parseSiweMessage } from 'viem/siwe'
import { EnvService } from '../config/EnvService'
import { bankWalletLoginNonces } from '../db/schema'
import { isBankWebHost } from '../lib/bankWebHost'
import { BANK_WEB_COOKIE, BANK_WEB_COOKIE_PATH, BANK_WEB_SESSION_SECONDS, signBankWebToken } from '../lib/bankWebToken'
import { logger } from '../lib/logger'
import { runEffectEither } from '../runtime'
import { notifyWebSignIn } from '../services/bank/approvalNotify'
import { maskIp, parseUa } from '../services/bank/approvalSummary'
import { ownerRateLimit } from '../services/bank/ownerRateLimit'
import { WalletVerifyUnavailable, isBankEvmChain, isSignatureHex, normaliseAddress, resolveOrCreateWalletUser, verifyWalletMessage } from '../services/bank/walletAuth'
import { getDb, safeEqualHex, sha256 } from '../services/bank/webApprovals'
import { createSession } from '../services/bank/webSessions'
import { webLoginIp } from './bankWebLogin'

export const bankWalletLoginRoutes = new Hono()

const NONCE_TTL_MS = 5 * 60_000
const MAX_MESSAGE_CHARS = 2048
const MAX_OPEN_NONCES_PER_ADDRESS = 5
const STATEMENT = 'Sign in to Suwappu Bank. This does not move funds or approve any transaction.'

const limited = (scope: string, key: string, max: number): boolean => {
	try { ownerRateLimit(scope, { ownerType: 'wl', ownerId: key }, max); return false } catch { return true }
}
const err = (c: Context, status: 400 | 401 | 404 | 429 | 500 | 503, code: string, message: string) => {
	c.header('Cache-Control', 'no-store')
	return c.json({ success: false, error: code, error_code: code, message }, status)
}

bankWalletLoginRoutes.use('*', async (c, next) => {
	if (!(await isBankWebHost(c))) return c.json({ success: false, error: 'NOT_FOUND', error_code: 'NOT_FOUND', message: 'Not found' }, 404)
	await next()
})

/** The canonical PUBLIC host (config), never the Host header (in production that is the railway origin). */
async function publicHost(): Promise<string | null> {
	const env = await runEffectEither(EnvService)
	const h = Either.isRight(env) ? env.right.BANK_WEB_PUBLIC_HOST.trim().toLowerCase() : 'terminal.suwappu.bot'
	return /^[a-z0-9.-]+(:\d{1,5})?$/.test(h) ? h : null
}
/** Local development hosts are served over http (never in production, where BANK_WEB_PUBLIC_HOST is a real https host). */
const schemeFor = (host: string): 'https' | 'http' => (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https')

bankWalletLoginRoutes.post('/challenge', async (c) => {
	const ip = webLoginIp(c)
	if (limited('wl-wc-ip', ip, 30)) return err(c, 429, 'RATE_LIMITED', 'Too many sign-in attempts from this network; try again in a minute')
	if (limited('wl-wc-all', 'global', 120)) return err(c, 429, 'LOGIN_BUSY', 'Sign-in is busy right now; try again in a minute')
	const body = (await c.req.json().catch(() => null)) as { address?: unknown; chainId?: unknown } | null
	const addr = normaliseAddress(body?.address)
	if (!addr) return err(c, 400, 'INVALID_ADDRESS', 'Invalid wallet address')
	const chainId = body?.chainId
	if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || !isBankEvmChain(chainId)) return err(c, 400, 'UNSUPPORTED_CHAIN', 'Unsupported network')
	if (limited('wl-wc-addr', addr.lower, 10)) return err(c, 429, 'RATE_LIMITED', 'Too many attempts for this wallet; try again in a minute')
	const host = await publicHost()
	if (!host) {
		logger.error('[bank] wallet login: BANK_WEB_PUBLIC_HOST invalid')
		return err(c, 500, 'INTERNAL', 'Internal error')
	}
	const db = await getDb()
	const now = new Date()
	// Housekeeping + per-address cap on unconsumed, unexpired nonces.
	await db.delete(bankWalletLoginNonces).where(lt(bankWalletLoginNonces.expiresAt, new Date(now.getTime() - 3_600_000))).catch(() => undefined)
	const [open] = await db
		.select({ n: sql<number>`count(*)` })
		.from(bankWalletLoginNonces)
		.where(and(eq(bankWalletLoginNonces.address, addr.lower), isNull(bankWalletLoginNonces.consumedAt), gt(bankWalletLoginNonces.expiresAt, now)))
	if (Number(open?.n ?? 0) >= MAX_OPEN_NONCES_PER_ADDRESS) return err(c, 429, 'RATE_LIMITED', 'Too many pending sign-ins for this wallet; wait a few minutes')
	const nonce = randomBytes(24).toString('hex') // 192 bits
	const expiresAt = new Date(now.getTime() + NONCE_TTL_MS)
	const uri = `${schemeFor(host)}://${host}/bank`
	const message = createSiweMessage({
		domain: host,
		address: addr.checksum as `0x${string}`,
		statement: STATEMENT,
		uri,
		version: '1',
		chainId,
		nonce,
		issuedAt: new Date(Math.floor(now.getTime() / 1000) * 1000),
		expirationTime: new Date(Math.floor(expiresAt.getTime() / 1000) * 1000),
	})
	await db.insert(bankWalletLoginNonces).values({ nonce, address: addr.lower, chainId, messageHash: sha256(message), expiresAt, ipMasked: maskIp(ip).slice(0, 64) })
	c.header('Cache-Control', 'no-store')
	return c.json({ message, nonce, address: addr.checksum, chainId, domain: host, uri, expiresAt: expiresAt.toISOString() })
})

const INVALID = 'This sign-in is not valid; start again'

bankWalletLoginRoutes.post('/verify', async (c) => {
	const ip = webLoginIp(c)
	if (limited('wl-wv-ip', ip, 30)) return err(c, 429, 'RATE_LIMITED', 'Too many sign-in attempts from this network; try again in a minute')
	if (limited('wl-wv-all', 'global', 240)) return err(c, 429, 'LOGIN_BUSY', 'Sign-in is busy right now; try again in a minute')
	const body = (await c.req.json().catch(() => null)) as { message?: unknown; signature?: unknown } | null
	const message = body?.message
	const signature = body?.signature
	if (typeof message !== 'string' || message.length === 0 || message.length > MAX_MESSAGE_CHARS || !isSignatureHex(signature)) return err(c, 400, 'WALLET_LOGIN_INVALID', INVALID)
	const parsed = parseSiweMessage(message)
	const nonce = parsed.nonce
	if (!nonce || !/^[0-9a-f]{48}$/.test(nonce) || !parsed.address) return err(c, 400, 'WALLET_LOGIN_INVALID', INVALID)
	const addr = normaliseAddress(parsed.address)
	if (!addr) return err(c, 400, 'WALLET_LOGIN_INVALID', INVALID)
	// Per-address cap BEFORE any RPC (contract-wallet verification costs an RPC call per attempt).
	if (limited('wl-wv-addr', addr.lower, 10)) return err(c, 429, 'RATE_LIMITED', 'Too many attempts for this wallet; try again in a minute')
	const host = await publicHost()
	const envR = await runEffectEither(EnvService)
	if (!host || Either.isLeft(envR) || !envR.right.JWT_SECRET) {
		logger.error('[bank] wallet login: host or JWT_SECRET not configured')
		return err(c, 500, 'INTERNAL', 'Internal error')
	}
	const db = await getDb()
	const now = new Date()
	const [row] = await db.select().from(bankWalletLoginNonces).where(eq(bankWalletLoginNonces.nonce, nonce)).limit(1)
	// Byte-identical to what we issued (this also pins domain, uri, chainId, statement, times and address), then explicit field checks.
	if (!row || !safeEqualHex(row.messageHash, sha256(message))) return err(c, 400, 'WALLET_LOGIN_INVALID', INVALID)
	if (
		parsed.domain !== host || parsed.uri !== `${schemeFor(host)}://${host}/bank` || parsed.version !== '1' || parsed.statement !== STATEMENT ||
		parsed.chainId !== row.chainId || !isBankEvmChain(row.chainId) || row.address !== addr.lower ||
		!parsed.expirationTime || parsed.expirationTime.getTime() <= now.getTime()
	) {
		return err(c, 400, 'WALLET_LOGIN_INVALID', INVALID)
	}
	// ONE atomic conditional UPDATE: unconsumed + unexpired + same message -> consumed. Exactly one row or refuse (replay, race, expiry).
	const consumed = await db
		.update(bankWalletLoginNonces)
		.set({ consumedAt: now })
		.where(and(eq(bankWalletLoginNonces.nonce, nonce), isNull(bankWalletLoginNonces.consumedAt), gt(bankWalletLoginNonces.expiresAt, now), eq(bankWalletLoginNonces.messageHash, row.messageHash)))
		.returning({ nonce: bankWalletLoginNonces.nonce })
	if (consumed.length !== 1) return err(c, 400, 'WALLET_LOGIN_INVALID', INVALID)

	let ok = false
	try {
		ok = await verifyWalletMessage({ chainId: row.chainId, address: addr.checksum, message, signature })
	} catch (e) {
		if (e instanceof WalletVerifyUnavailable) return err(c, 503, 'WALLET_VERIFY_UNAVAILABLE', 'Could not verify the signature right now; start the sign-in again shortly')
		throw e
	}
	if (!ok) return err(c, 401, 'WALLET_SIGNATURE_INVALID', 'Signature does not match this wallet')

	const { userId } = await resolveOrCreateWalletUser(db, addr.lower)
	const ua = c.req.header('User-Agent') ?? null
	const sess = await createSession({ ownerId: String(userId), ua: ua ? parseUa(ua) : null, ipMasked: maskIp(ip), loginApprovalId: `wallet:${nonce.slice(0, 16)}`, now, wallet: { address: addr.lower, chainId: row.chainId } })
	const iat = Math.floor(now.getTime() / 1000)
	const { token, exp } = signBankWebToken(envR.right.JWT_SECRET, { userId, jti: sess.id, iat, wallet: { address: addr.lower, chainId: row.chainId } })
	setCookie(c, BANK_WEB_COOKIE, token, { httpOnly: true, secure: true, sameSite: 'Strict', path: BANK_WEB_COOKIE_PATH, maxAge: BANK_WEB_SESSION_SECONDS })
	c.header('Cache-Control', 'no-store')
	// Best effort, only reaches users that have a Telegram id (notifyWebSignIn is a no-op otherwise).
	void notifyWebSignIn(userId, ua ? parseUa(ua) : 'Unknown browser', maskIp(ip)).catch(() => undefined)
	return c.json({ success: true, sessionExpiresAt: new Date(exp * 1000).toISOString(), authMethod: 'wallet', walletAddress: addr.checksum, walletChainId: row.chainId })
})
