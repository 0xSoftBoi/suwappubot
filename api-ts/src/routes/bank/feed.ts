import { Effect } from 'effect'
import { z } from 'zod'
import { ipRateLimit } from '../../middleware/ipRateLimit'
import { BankFeedService, FEED_TYPES, type FeedItemType } from '../../services/bank/BankFeedService'
import { formatZodErrors } from '../validators'
import type { BankRouteApp, BankRouteDeps } from './index'

const FeedQuerySchema = z.object({
	accountId: z.string().min(1).max(64).optional(),
	orgId: z.string().min(1).max(64).optional(),
	types: z.string().max(600).optional(),
	limit: z.coerce.number().int().min(1).max(100).optional(),
	cursor: z.string().min(1).max(600).optional(),
})
const ResolveSchema = z.object({ q: z.string().trim().min(1).max(128) })
const RecentSchema = z.object({ limit: z.coerce.number().int().min(1).max(50).optional() })

export function register(app: BankRouteApp, deps: BankRouteDeps): void {
	const { resolveOwner, run } = deps
	const bad = (c: Parameters<typeof run>[0], fields: Record<string, string>) => c.json({ error: 'Validation Error', error_code: 'VALIDATION_ERROR', fields }, 400)

	app.get('/feed', async (c) => {
		const owner = await resolveOwner(c)
		const parsed = FeedQuerySchema.safeParse(c.req.query())
		if (!parsed.success) return bad(c, formatZodErrors(parsed.error))
		const b = parsed.data
		let types: FeedItemType[] | undefined
		if (b.types) {
			const xs = b.types.split(',').map((s) => s.trim()).filter(Boolean)
			const unknown = xs.filter((x) => !(FEED_TYPES as readonly string[]).includes(x))
			if (unknown.length) return bad(c, { types: `unknown type(s): ${unknown.join(',')}` })
			types = xs as FeedItemType[]
		}
		return run(c, Effect.flatMap(BankFeedService, (s) => s.feed(owner, { accountId: b.accountId, orgId: b.orgId, types, limit: b.limit, cursor: b.cursor })))
	})

	app.get('/recipients/resolve', ipRateLimit(30), async (c) => {
		const owner = await resolveOwner(c)
		const parsed = ResolveSchema.safeParse(c.req.query())
		if (!parsed.success) return bad(c, formatZodErrors(parsed.error))
		const q = parsed.data.q
		return run(c, Effect.flatMap(BankFeedService, (s) => s.resolveRecipient(owner, q)).pipe(Effect.map((recipient) => ({ recipient }))))
	})

	app.get('/recipients/recent', async (c) => {
		const owner = await resolveOwner(c)
		const parsed = RecentSchema.safeParse(c.req.query())
		if (!parsed.success) return bad(c, formatZodErrors(parsed.error))
		return run(c, Effect.flatMap(BankFeedService, (s) => s.recentRecipients(owner, parsed.data.limit)))
	})
}
