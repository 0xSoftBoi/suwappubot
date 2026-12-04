/**
 * Web-approval endpoints (WP-B). Registered on bankWebappRoutes only (never the agent mount).
 * Decisions (approve/decline) are Mini App only: authSource === 'miniapp' (Telegram-signed init data). Web sessions get 403.
 */
import type { Context, Next } from 'hono'
import type { BankRouteApp, BankRouteDeps } from './index'
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm'
import { bankWebApprovals } from '../../db/schema'
import { getDb, loginCodeHash, safeEqualHex, getOwned, decide, listPending, toView, MAX_CODE_ATTEMPTS, normaliseLoginCode, safeEqualText, sha256, type Owner } from '../../services/bank/webApprovals'
import { ownerRateLimit } from '../../services/bank/ownerRateLimit'
import { listActive, revokeAll, revokeOne, toSessionView } from '../../services/bank/webSessions'
import { type BankWebApproval } from '../../db/schema'
import { WalletVerifyUnavailable, buildApprovalTypedData, chainOkForProof, currentDomainSalt, isSignatureHex, verifyWalletTypedData } from '../../services/bank/walletAuth'

/** Fresh-proof window for deciding an approval with Telegram init data. */
const INITDATA_MAX_AGE_SECONDS = 60

const err = (c: Context, status: 403 | 404 | 409, code: string, message: string) => c.json({ success: false, error: code, error_code: code, message }, status)
const isMiniapp = (c: Context) => c.get('bankAuth')?.source === 'miniapp'

const isUnique = (e: unknown): boolean => {
	for (let x: any = e, i = 0; x && i < 5; x = x.cause, i++) if (x.code === '23505' || /duplicate key|unique constraint/i.test(String(x.message ?? ''))) return true
	return false
}
const err2 = (c: Context, status: 401 | 403 | 404 | 409 | 429 | 503, code: string, message: string) => c.json({ success: false, error: code, error_code: code, message }, status)

/** The wallet session (fixed wallet + chain + proof kind), or null for Mini App / Telegram-approved web sessions. */
const walletSession = (c: Context): { address: string; chainId: number; proof: 'eoa' | 'contract' } | null => {
	const ba = c.get('bankAuth')
	return ba?.source === 'web' && ba.authMethod === 'wallet' && ba.walletAddress && ba.walletChainId ? { address: ba.walletAddress, chainId: ba.walletChainId, proof: ba.walletProof ?? 'contract' } : null
}
/**
 * Security-round rule. A wallet session may decide ONLY an approval created by a wallet session with the SAME wallet address (and, for contract proofs,
 * the same chain). Telegram-created approvals are never decidable by a wallet session. (The Mini App decides any approval of its owner: separate path.)
 */
const walletMayDecide = (row: BankWebApproval, w: { address: string; chainId: number; proof: 'eoa' | 'contract' }): boolean =>
	row.requesterAuthMethod === 'wallet' && (row.requesterWallet ?? '') === w.address.toLowerCase() && chainOkForProof(w.proof, w.chainId, row.requesterWalletChainId)

export function registerApprovals(app: BankRouteApp, deps: BankRouteDeps): void {
	const owner = async (c: Context): Promise<Owner> => deps.resolveOwner(c)

	// WP-W2: exactly what the wallet must sign, rebuilt from the stored, server-built summary. Wallet sessions only.
	app.get('/approvals/:id/typed-data', async (c) => {
		const w = walletSession(c)
		if (!w) return err2(c, 403, 'APPROVAL_WALLET_ONLY', 'Sign in with a wallet to approve with a wallet signature')
		const o = await owner(c)
		try { ownerRateLimit('wallet-typed-data', o, 60) } catch { return err2(c, 429, 'RATE_LIMITED', 'Too many requests; retry in a minute') }
		const r = await getOwned(await getDb(), c.req.param('id'), o)
		if (!r || r.kind !== 'action') return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
		if (!walletMayDecide(r, w)) return err2(c, 403, 'APPROVAL_WRONG_WALLET', 'This approval was requested by a different wallet')
		if (toView(r).status !== 'pending') return err(c, 409, 'APPROVAL_NOT_PENDING', `Approval is ${toView(r).status}`)
		return c.json({ success: true, approvalId: r.id, expiresAt: r.expiresAt.toISOString(), typedData: buildApprovalTypedData(r, w.chainId, w.address, await currentDomainSalt()) })
	})

	// WP-W2: decide with the wallet. The typed data is rebuilt HERE from the stored row; the client sends only the signature.
	app.post('/approvals/:id/approve-wallet', async (c) => {
		const w = walletSession(c)
		if (!w) return err2(c, 403, 'APPROVAL_WALLET_ONLY', 'Sign in with a wallet to approve with a wallet signature')
		const o = await owner(c)
		try { ownerRateLimit('wallet-approve', o, 10) } catch { return err2(c, 429, 'RATE_LIMITED', 'Too many attempts; retry in a minute') }
		try { ownerRateLimit('wallet-approve-w', { ownerType: 'wallet', ownerId: w.address }, 10) } catch { return err2(c, 429, 'RATE_LIMITED', 'Too many attempts; retry in a minute') }
		const body = (await c.req.json().catch(() => null)) as { signature?: unknown } | null
		const signature = body?.signature
		if (!isSignatureHex(signature)) return err2(c, 401, 'WALLET_SIGNATURE_INVALID', 'Missing or malformed signature')
		const db = await getDb()
		const id = c.req.param('id')
		const r = await getOwned(db, id, o)
		if (!r || r.kind !== 'action') return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
		if (!walletMayDecide(r, w)) return err2(c, 403, 'APPROVAL_WRONG_WALLET', 'This approval was requested by a different wallet')
		if (toView(r).status !== 'pending') return err(c, 409, 'APPROVAL_NOT_PENDING', `Approval is ${toView(r).status}`)
		let ok = false
		try {
			ok = await verifyWalletTypedData({ chainId: w.chainId, address: w.address, typed: buildApprovalTypedData(r, w.chainId, w.address, await currentDomainSalt()), signature })
		} catch (e) {
			if (e instanceof WalletVerifyUnavailable) return err2(c, 503, 'WALLET_VERIFY_UNAVAILABLE', 'Could not verify the signature right now; try again shortly')
			throw e
		}
		if (!ok) return err2(c, 401, 'WALLET_SIGNATURE_INVALID', 'Signature does not match this approval and wallet')
		// Proof fingerprint = hash of the signature, stored in the unique init_data_hash slot: one signature can decide at most one approval.
		const proof = sha256(`walletsig:v1:${signature.toLowerCase()}`)
		let decided = false
		try { decided = await decide(db, id, o, 'approved', proof) } catch (e) { if (isUnique(e)) return err(c, 409, 'SIGNATURE_REPLAY', 'This signature was already used'); throw e }
		const after = await getOwned(db, id, o)
		if (!after) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
		if (!decided) return err(c, 409, 'APPROVAL_NOT_PENDING', `Approval is ${toView(after).status}`)
		return c.json({ success: true, approval: toView(after) })
	})

	app.get('/approvals', async (c) => {
		if (!isMiniapp(c)) return err(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Open Telegram to review approvals')
		const rows = await listPending(await getDb(), await owner(c))
		return c.json({ success: true, approvals: rows.map((r) => toView(r)) })
	})

	// Owner-scoped read: the Mini App, or the owning web session (polling). Status + expiry + summary only.
	app.get('/approvals/:id', async (c) => {
		const r = await getOwned(await getDb(), c.req.param('id'), await owner(c))
		if (!r || r.kind !== 'action') return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
		return c.json({ success: true, ...toView(r) })
	})

	// ---- Browser sign-in approvals (Mini App only). The approver must TYPE the code the browser shows; the code is never returned.
	const WARNINGS: { key: string; text: string }[] = [
		{ key: 'LOGIN_WARN_TYPE_CODE', text: 'Only type a code that is showing in your own browser right now. Suwappu staff will never ask you for it.' },
		{ key: 'LOGIN_WARN_ONLY_IF_STARTED', text: 'Only continue if YOU just started this sign-in. Never approve a sign-in someone sent you a link for.' },
		{ key: 'LOGIN_WARN_READ_ACCESS', text: 'Approving signs that browser in to your Suwappu Bank with read access.' },
		{ key: 'LOGIN_WARN_MONEY_NEEDS_APPROVAL', text: 'Moving money from that browser still needs your approval in Telegram for each action.' },
		{ key: 'LOGIN_WARN_NEVER_SHARE', text: 'Never tell the code to anyone or enter it anywhere else.' },
	]
	const WARNING = WARNINGS.map((w) => w.text).join(' ')
	const tooMany = (c: Context) => c.json({ success: false, error: 'RATE_LIMITED', error_code: 'RATE_LIMITED', message: 'Too many attempts; retry in a minute' }, 429)
	/** Fresh proof: init data auth_date <= 60 s old. Returns the init-data hash to record on the decided approval. */
	const freshInit = (c: Context, userId: string): { ok: true; hash: string | undefined } | { ok: false } => {
		const raw = c.req.header('X-Telegram-Init-Data')
		if (!raw) return process.env.NODE_ENV === 'development' && process.env.DEV_AUTH_ENABLED === 'true' ? { ok: true, hash: undefined } : { ok: false }
		// The telegramAuth middleware has ALREADY verified this header's HMAC (same URLSearchParams parse: first `hash`, first `auth_date`), so these two
		// values are authentic. The replay fingerprint is CANONICAL: it depends only on the signed content (Telegram's `hash` + auth_date) and the verified
		// user, never on header bytes (parameter order, percent-encoding, extra unsigned duplicate `hash=` params all map to the same fingerprint).
		const p = new URLSearchParams(raw)
		const ad = Number(p.get('auth_date'))
		const sig = (p.get('hash') ?? '').trim().toLowerCase()
		const age = Math.floor(Date.now() / 1000) - ad
		if (!Number.isFinite(ad) || !/^[0-9a-f]{64}$/.test(sig) || age > INITDATA_MAX_AGE_SECONDS || age < -30) return { ok: false }
		return { ok: true, hash: sha256(`tgproof:v1:${sig}:${ad}:${userId}`) }
	}
	const stale = (c: Context) => c.json({ success: false, error: 'INITDATA_STALE', error_code: 'INITDATA_STALE', message: 'Reopen this from Telegram to confirm it is really you' }, 403)
	const replay = (c: Context) => c.json({ success: false, error: 'INITDATA_REPLAY', error_code: 'INITDATA_REPLAY', message: 'Reopen this from Telegram and try again' }, 409)

	/** Binds the first Mini App user who opens a sign-in; returns the row only for that user (anyone else: null -> 404). */
	const viewerRow = async (id: string, uid: string) => {
		const db = await getDb()
		await db.update(bankWebApprovals).set({ viewerId: uid }).where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'), isNull(bankWebApprovals.viewerId)))
		const [r] = await db.select().from(bankWebApprovals).where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'))).limit(1)
		return r && r.viewerId === uid ? r : null
	}

	app.get('/approvals/login/:loginId', async (c) => {
		if (!isMiniapp(c)) return err(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Open Telegram to review this sign-in')
		const ov = await owner(c)
		try { ownerRateLimit('login-view', ov, 30) } catch { return tooMany(c) } // per target user, IP-independent
		const r = await viewerRow(c.req.param('loginId'), ov.ownerId)
		if (!r) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Sign-in not found')
		return c.json({ success: true, ...toView(r), warnings: WARNINGS, warning: WARNING })
	})

	app.post('/approvals/login/:loginId/approve', async (c) => {
		if (!isMiniapp(c)) return err(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Approvals can only be decided inside Telegram')
		const o = await owner(c)
		try { ownerRateLimit('login-code', o, 10) } catch { return tooMany(c) }
		const fresh = freshInit(c, o.ownerId)
		if (!fresh.ok) return stale(c)
		const typed = (await c.req.json().catch(() => null)) as { code?: unknown } | null
		const typedCode = typeof typed?.code === 'string' ? normaliseLoginCode(typed.code.slice(0, 32)) : ''
		const db = await getDb()
		const id = c.req.param('loginId')
		const now = new Date()
		if (!(await viewerRow(id, o.ownerId))) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Sign-in not found')
		// Count the attempt FIRST (atomic, capped): concurrent guesses can never exceed MAX_CODE_ATTEMPTS in total.
		const tried = await db
			.update(bankWebApprovals)
			.set({ codeAttempts: sql`${bankWebApprovals.codeAttempts} + 1` })
			.where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'), eq(bankWebApprovals.status, 'pending'), gt(bankWebApprovals.expiresAt, now), lt(bankWebApprovals.codeAttempts, MAX_CODE_ATTEMPTS)))
			.returning({ codeHash: bankWebApprovals.codeHash, attempts: bankWebApprovals.codeAttempts })
		if (tried.length !== 1) {
			const [r] = await db.select().from(bankWebApprovals).where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'))).limit(1)
			if (!r) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Sign-in not found')
			if (r.codeAttempts >= MAX_CODE_ATTEMPTS && (r.status === 'declined' || r.status === 'pending')) {
				await db.update(bankWebApprovals).set({ status: 'declined', decidedAt: now, code: null, codeHash: null }).where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.status, 'pending')))
				return c.json({ success: false, error: 'LOGIN_CODE_LOCKED', error_code: 'LOGIN_CODE_LOCKED', message: 'Too many wrong codes; start the sign-in again in your browser' }, 403)
			}
			return err(c, 409, 'APPROVAL_NOT_PENDING', `Sign-in is ${toView(r).status}`)
		}
		const { codeHash, attempts } = tried[0]!
		if (!typedCode || !codeHash || !safeEqualHex(await loginCodeHash(typedCode), codeHash)) {
			if (attempts >= MAX_CODE_ATTEMPTS) {
				await db.update(bankWebApprovals).set({ status: 'declined', decidedAt: now, code: null, codeHash: null }).where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.status, 'pending')))
				return c.json({ success: false, error: 'LOGIN_CODE_LOCKED', error_code: 'LOGIN_CODE_LOCKED', message: 'Too many wrong codes; start the sign-in again in your browser' }, 403)
			}
			return c.json({ success: false, error: 'LOGIN_CODE_INVALID', error_code: 'LOGIN_CODE_INVALID', message: 'That code does not match', attemptsLeft: MAX_CODE_ATTEMPTS - attempts }, 400)
		}
		try {
			const rows = await db
				.update(bankWebApprovals)
				.set({ status: 'approved', decidedAt: now, ownerType: o.ownerType, ownerId: o.ownerId, ...(fresh.hash ? { initDataHash: fresh.hash } : {}) })
				.where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'), eq(bankWebApprovals.status, 'pending'), gt(bankWebApprovals.expiresAt, now)))
				.returning()
			if (rows.length !== 1) return err(c, 409, 'APPROVAL_NOT_PENDING', 'Sign-in is no longer pending')
			return c.json({ success: true, approval: toView(rows[0]!) })
		} catch (e) {
			if (isUnique(e)) return replay(c)
			throw e
		}
	})

	app.post('/approvals/login/:loginId/decline', async (c) => {
		if (!isMiniapp(c)) return err(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Approvals can only be decided inside Telegram')
		const o = await owner(c)
		try { ownerRateLimit('login-decline', o, 20) } catch { return tooMany(c) }
		const fresh = freshInit(c, o.ownerId)
		if (!fresh.ok) return stale(c)
		const db = await getDb()
		const id = c.req.param('loginId')
		const now = new Date()
		if (!(await viewerRow(id, o.ownerId))) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Sign-in not found')
		try {
			const rows = await db
				.update(bankWebApprovals)
				.set({ status: 'declined', decidedAt: now, code: null, codeHash: null, ownerType: o.ownerType, ownerId: o.ownerId, ...(fresh.hash ? { initDataHash: fresh.hash } : {}) })
				.where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'), eq(bankWebApprovals.status, 'pending'), gt(bankWebApprovals.expiresAt, now)))
				.returning()
			if (rows.length !== 1) {
				const [r] = await db.select().from(bankWebApprovals).where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'))).limit(1)
				if (!r) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Sign-in not found')
				return err(c, 409, 'APPROVAL_NOT_PENDING', `Sign-in is ${toView(r).status}`)
			}
			return c.json({ success: true, approval: toView(rows[0]!) })
		} catch (e) {
			if (isUnique(e)) return replay(c)
			throw e
		}
	})

	const decideRoute = (verb: 'approve' | 'decline', to: 'approved' | 'declined') =>
		app.post(`/approvals/:id/${verb}`, async (c) => {
			if (!isMiniapp(c)) {
				// WP-W2: a wallet session may DECLINE (never approve here) its own wallet's pending approval, no signature needed.
				const w = verb === 'decline' ? walletSession(c) : null
				if (!w) return err(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Approvals can only be decided inside Telegram')
				const ow = await owner(c)
				try { ownerRateLimit('wallet-decline', ow, 20) } catch { return err2(c, 429, 'RATE_LIMITED', 'Too many attempts; retry in a minute') }
				const dbw = await getDb()
				const idw = c.req.param('id')
				const rw = await getOwned(dbw, idw, ow)
				if (!rw || rw.kind !== 'action') return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
				if (!walletMayDecide(rw, w)) return err2(c, 403, 'APPROVAL_WRONG_WALLET', 'This approval was requested by a different wallet')
				const okw = await decide(dbw, idw, ow, 'declined')
				const aw = await getOwned(dbw, idw, ow)
				if (!aw) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
				if (!okw) return err(c, 409, 'APPROVAL_NOT_PENDING', `Approval is ${toView(aw).status}`)
				return c.json({ success: true, approval: toView(aw) })
			}
			const o = await owner(c)
			const fresh = freshInit(c, o.ownerId)
			if (!fresh.ok) return stale(c)
			const db = await getDb()
			const id = c.req.param('id')
			let ok = false
			try { ok = await decide(db, id, o, to, fresh.hash) } catch (e) { if (isUnique(e)) return replay(c); throw e }
			const r = await getOwned(db, id, o)
			if (!r || r.kind !== 'action') return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
			if (!ok) return err(c, 409, 'APPROVAL_NOT_PENDING', `Approval is ${toView(r).status}`)
			return c.json({ success: true, approval: toView(r) })
		})
	decideRoute('approve', 'approved')
	decideRoute('decline', 'declined')

	// ---- Signed-in browsers (Mini App only; a web session gets 403 MINIAPP_ONLY from the bankAuth policy and again here).
	const uid = async (c: Context): Promise<string | null> => (isMiniapp(c) ? (await owner(c)).ownerId : null)
	app.get('/web-sessions', async (c) => {
		const u = await uid(c)
		if (!u) return err(c, 403, 'MINIAPP_ONLY', 'Open this in Telegram')
		return c.json({ success: true, sessions: (await listActive(u)).map(toSessionView) })
	})
	app.post('/web-sessions/revoke-all', async (c) => {
		const u = await uid(c)
		if (!u) return err(c, 403, 'MINIAPP_ONLY', 'Open this in Telegram')
		return c.json({ success: true, revoked: await revokeAll(u) })
	})
	app.post('/web-sessions/:id/revoke', async (c) => {
		const u = await uid(c)
		if (!u) return err(c, 403, 'MINIAPP_ONLY', 'Open this in Telegram')
		return c.json({ success: true, revoked: await revokeOne(u, c.req.param('id')) })
	})

	// The requesting browser session (or the Mini App) withdraws its own pending approval.
	app.post('/approvals/:id/cancel', async (c) => {
		const o = await owner(c)
		const db = await getDb()
		const id = c.req.param('id')
		const ok = await decide(db, id, o, 'cancelled')
		const r = await getOwned(db, id, o)
		if (!r || r.kind !== 'action') return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
		if (!ok) return err(c, 409, 'APPROVAL_NOT_PENDING', `Approval is ${toView(r).status}`)
		return c.json({ success: true, approval: toView(r) })
	})
}

/** Adds `pendingApprovals` to GET /inbox for Mini App viewers. */
export const inboxApprovals = (deps: BankRouteDeps) => async (c: Context, next: Next) => {
	await next()
	if (c.req.method !== 'GET' || !isMiniapp(c) || c.res.status !== 200) return
	try {
		const body = (await c.res.clone().json()) as Record<string, unknown>
		const rows = await listPending(await getDb(), await deps.resolveOwner(c))
		const headers = new Headers(c.res.headers)
		headers.delete('content-length')
		c.res = new Response(JSON.stringify({ ...body, pendingApprovals: rows.map((r) => toView(r)) }), { status: 200, headers })
	} catch {
		/* the inbox itself must never fail because of the approvals overlay */
	}
}
