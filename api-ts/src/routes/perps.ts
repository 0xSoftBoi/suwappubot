import { Effect, Either } from 'effect'
import { Hono, type Context, type Next } from 'hono'
import type { Agent } from '../db'
import { mapErrorToResponse, ValidationError } from '../errors'
import { agentBearerAuth, flexAuth, regionGate } from '../middleware'
import { runEffectEither } from '../runtime'
import { HyperliquidService } from '../services/HyperliquidService'
import { PerpsQuoteSchema } from './validators'

type AgentContext = {
	Variables: {
		agent: Agent
	}
}

const perpsRoutes = new Hono<AgentContext>()

// Compliance: block restricted regions (default US) from all perps endpoints.
perpsRoutes.use('*', regionGate())

// The perps positions path serves two existing callers with different credential
// classes: SDK/A2A clients use a suwappu_sk_* agent key, while the first-party
// terminal uses its user-session JWT/cookie. Keep both paths explicit instead of
// passing an agent key to flexAuth(), which only understands user-session tokens.
function perpsPositionsAuth() {
	return async (c: Context<AgentContext>, next: Next) => {
		const authorization = c.req.header('Authorization')
		const bearerToken = authorization?.startsWith('Bearer ')
			? authorization.slice(7).trim()
			: undefined
		if (bearerToken?.startsWith('suwappu_sk_')) {
			return agentBearerAuth()(c, next)
		}
		return flexAuth()(c, next)
	}
}

// GET /v1/agent/perps/markets — list available perp markets (public).
// Default response is unchanged (curated crypto majors on Hyperliquid's default
// venue). Pass ?dex=<name> for a single HIP-3 builder dex ('' for the default
// venue's full universe), or ?includeBuilderDexs=true to aggregate the default
// dex plus every registered builder dex. Listing only: POST /quote still accepts just
// the default markets.
perpsRoutes.get('/markets', async (c) => {
	const dexParam = c.req.query('dex')
	const includeBuilderDexs = c.req.query('includeBuilderDexs') === 'true'
	if (dexParam !== undefined && !/^[A-Za-z0-9_-]{0,16}$/.test(dexParam)) {
		return c.json({ error: 'Validation Error', message: 'Invalid dex. List names with GET /perps/dexs.' }, 400)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const hl = yield* HyperliquidService
			// Check the name against the cached dex list first: each unknown name would
			// otherwise cost an upstream call from the allowance quotes share.
			if (dexParam) {
				const dexs = yield* hl.getPerpDexs()
				if (!dexs.some((d) => d.name === dexParam)) {
					return yield* Effect.fail(
						new ValidationError({ message: 'Unknown dex. List names with GET /perps/dexs.' }),
					)
				}
			}
			return yield* hl.getMarkets(
				dexParam !== undefined ? { dex: dexParam } : { includeBuilderDexs },
			)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ markets: result.right })
})

// GET /v1/agent/perps/dexs — list Hyperliquid perp dexs (default venue + HIP-3
// builder dexs) so callers can render category tabs before fetching markets.
perpsRoutes.get('/dexs', async (c) => {
	const result = await runEffectEither(
		Effect.gen(function* () {
			const hl = yield* HyperliquidService
			return yield* hl.getPerpDexs()
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ dexs: result.right })
})

// POST /v1/agent/perps/quote — get perp position quote
// regionGate() runs a second time here, AFTER agentBearerAuth() resolves
// c.get('agent') — the blanket pass above runs before any auth and so can
// only ever see the caller's IP, not their sticky region. See regionGate.ts.
perpsRoutes.post('/quote', agentBearerAuth(), regionGate(), async (c) => {
	const body = await c.req.json()
	const parsed = PerpsQuoteSchema.safeParse(body)
	if (!parsed.success) {
		return c.json({ error: 'Invalid request', details: parsed.error.issues }, 400)
	}

	const { market, side, size, leverage } = parsed.data

	const result = await runEffectEither(
		Effect.gen(function* () {
			const hl = yield* HyperliquidService
			return yield* hl.getQuote(market, side, size, leverage)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// GET /v1/agent/perps/positions — list open positions
// regionGate() re-run after auth resolves the caller (agent or user) for the
// sticky-region check — see comment on POST /quote above.
perpsRoutes.get('/positions', perpsPositionsAuth(), regionGate(), async (c) => {
	const address = c.req.query('address')
	if (!address) {
		return c.json({ error: 'address query parameter required' }, 400)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const hl = yield* HyperliquidService
			return yield* hl.getPositions(address)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ positions: result.right })
})

export { perpsRoutes }
