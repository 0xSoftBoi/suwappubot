/**
 * Web-approval endpoints (WP-B). Registered on bankWebappRoutes only (never the agent mount).
 * Decisions (approve/decline) are Mini App only: authSource === 'miniapp' (Telegram-signed init data). Web sessions get 403.
 */
import type { Context, Next } from 'hono'
import type { BankRouteApp, BankRouteDeps } from './index'
import { and, eq, gt } from 'drizzle-orm'
import { bankWebApprovals } from '../../db/schema'
import { getDb, getOwned, decide, listPending, toView, type Owner } from '../../services/bank/webApprovals'

const err = (c: Context, status: 403 | 404 | 409, code: string, message: string) => c.json({ success: false, error: code, error_code: code, message }, status)
const isMiniapp = (c: Context) => c.get('bankAuth')?.source === 'miniapp'

export function registerApprovals(app: BankRouteApp, deps: BankRouteDeps): void {
	const owner = async (c: Context): Promise<Owner> => deps.resolveOwner(c)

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

	// ---- Browser sign-in approvals (Mini App only). Any Telegram-verified user may approve a login: approving BINDS it to them.
	const WARNING =
		'Check that this code matches the one shown in your browser. Approving signs that browser in to your Suwappu Bank (read access). Moving money still needs your approval for each action. If you did not start this, decline.'
	app.get('/approvals/login/:loginId', async (c) => {
		if (!isMiniapp(c)) return err(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Open Telegram to review this sign-in')
		await owner(c)
		const [r] = await (await getDb()).select().from(bankWebApprovals).where(and(eq(bankWebApprovals.id, c.req.param('loginId')), eq(bankWebApprovals.kind, 'login'))).limit(1)
		if (!r) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Sign-in not found')
		return c.json({ success: true, ...toView(r), warning: WARNING })
	})
	const loginDecide = (verb: 'approve' | 'decline', to: 'approved' | 'declined') =>
		app.post(`/approvals/login/:loginId/${verb}`, async (c) => {
			if (!isMiniapp(c)) return err(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Approvals can only be decided inside Telegram')
			const o = await owner(c)
			const db = await getDb()
			const id = c.req.param('loginId')
			const now = new Date()
			const rows = await db
				.update(bankWebApprovals)
				.set({ status: to, decidedAt: now, ownerType: o.ownerType, ownerId: o.ownerId })
				.where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'), eq(bankWebApprovals.status, 'pending'), gt(bankWebApprovals.expiresAt, now)))
				.returning()
			if (rows.length !== 1) {
				const [r] = await db.select().from(bankWebApprovals).where(and(eq(bankWebApprovals.id, id), eq(bankWebApprovals.kind, 'login'))).limit(1)
				if (!r) return err(c, 404, 'APPROVAL_NOT_FOUND', 'Sign-in not found')
				return err(c, 409, 'APPROVAL_NOT_PENDING', `Sign-in is ${toView(r).status}`)
			}
			return c.json({ success: true, approval: toView(rows[0]!) })
		})
	loginDecide('approve', 'approved')
	loginDecide('decline', 'declined')

	const decideRoute = (verb: 'approve' | 'decline', to: 'approved' | 'declined') =>
		app.post(`/approvals/:id/${verb}`, async (c) => {
			if (!isMiniapp(c)) return err(c, 403, 'APPROVAL_MINIAPP_ONLY', 'Approvals can only be decided inside Telegram')
			const o = await owner(c)
			const db = await getDb()
			const id = c.req.param('id')
			const ok = await decide(db, id, o, to)
			const r = await getOwned(db, id, o)
			if (!r || r.kind !== 'action') return err(c, 404, 'APPROVAL_NOT_FOUND', 'Approval not found')
			if (!ok) return err(c, 409, 'APPROVAL_NOT_PENDING', `Approval is ${toView(r).status}`)
			return c.json({ success: true, approval: toView(r) })
		})
	decideRoute('approve', 'approved')
	decideRoute('decline', 'declined')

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
