import { Effect, Either, Option } from 'effect'
import { Hono } from 'hono'
import { botCheckoutReturnUrls } from '../lib/billingReturnUrls'
import { EnvService } from '../config/EnvService'
import { runEffectEither } from '../runtime'
import { SwapService, UserService, EventBus } from '../services'
import { StripeService } from '../services/StripeService'
import type { QuoteParams } from '../services/SwapService'
import { internalEnterpriseRoutes } from './enterprise'

/**
 * Internal API routes for service-to-service communication.
 * Authenticated via X-Internal-Key header (internalAuth middleware).
 * Called by the Python bot to consolidate logic in api-ts.
 */
export const internalRoutes = new Hono()

// Enterprise org lookups and read-only key creation for the bot's /org command
internalRoutes.route('/enterprise', internalEnterpriseRoutes)

// ─── Swap Routes ────────────────────────────────────────────

/**
 * GET /internal/swap/quote
 * Get a swap quote (same as webapp/swap/quote but for internal use)
 */
internalRoutes.get('/swap/quote', async (c) => {
	const params: QuoteParams = {
		fromChain: c.req.query('fromChain') || '',
		toChain: c.req.query('toChain') || '',
		fromToken: c.req.query('fromToken') || '',
		toToken: c.req.query('toToken') || '',
		fromAmount: c.req.query('fromAmount') || '',
		fromAddress: c.req.query('fromAddress') || '',
		slippage: parseFloat(c.req.query('slippage') || '0.03'),
		order: (c.req.query('order') as QuoteParams['order']) || 'RECOMMENDED',
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const swapService = yield* SwapService
			return yield* swapService.getQuote(params)
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ error: String(result.left) }, 400)
	}

	return c.json(result.right)
})

/**
 * GET /internal/swap/status/:swapId
 * Check swap status
 */
internalRoutes.get('/swap/status/:swapId', async (c) => {
	const swapId = parseInt(c.req.param('swapId'), 10)
	if (isNaN(swapId)) {
		return c.json({ error: 'Invalid swapId' }, 400)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const swapService = yield* SwapService
			return yield* swapService.checkAndUpdateSwapStatus(swapId)
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ error: String(result.left) }, 500)
	}

	if (!result.right) {
		return c.json({ error: 'Swap not found' }, 404)
	}

	return c.json(result.right)
})

/**
 * POST /internal/swap/record
 * Create a swap record in the database
 */
internalRoutes.post('/swap/record', async (c) => {
	const body = await c.req.json()

	const result = await runEffectEither(
		Effect.gen(function* () {
			const swapService = yield* SwapService
			return yield* swapService.createSwapRecord(body)
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ error: String(result.left) }, 500)
	}

	return c.json(result.right, 201)
})

/**
 * PATCH /internal/swap/:swapId
 * Update swap status
 */
internalRoutes.patch('/swap/:swapId', async (c) => {
	const swapId = parseInt(c.req.param('swapId'), 10)
	if (isNaN(swapId)) {
		return c.json({ error: 'Invalid swapId' }, 400)
	}

	const body = await c.req.json()
	const { status, txHash, errorMessage } = body

	const result = await runEffectEither(
		Effect.gen(function* () {
			const swapService = yield* SwapService
			return yield* swapService.updateSwapStatus(swapId, status, txHash, errorMessage)
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ error: String(result.left) }, 500)
	}

	return c.json(result.right)
})

// ─── User Routes ────────────────────────────────────────────

/**
 * GET /internal/user/:userId
 * Get user by ID
 */
internalRoutes.get('/user/:userId', async (c) => {
	const userId = parseInt(c.req.param('userId'), 10)
	if (isNaN(userId)) {
		return c.json({ error: 'Invalid userId' }, 400)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const userService = yield* UserService
			return yield* userService.getUserById(userId)
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ error: String(result.left) }, 500)
	}

	const user = result.right
	if (Option.isNone(user)) {
		return c.json({ error: 'User not found' }, 404)
	}

	return c.json(user.value)
})

/**
 * POST /internal/user/sync
 * Create or update user from bot data
 */
internalRoutes.post('/user/sync', async (c) => {
	const body = await c.req.json()

	const result = await runEffectEither(
		Effect.gen(function* () {
			const userService = yield* UserService
			return yield* userService.getOrCreateUser(body)
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ error: String(result.left) }, 500)
	}

	return c.json(result.right)
})

// ─── Event Publishing ───────────────────────────────────────

/**
 * POST /internal/events/publish
 * Allow the Python bot to publish events via HTTP (fallback if Redis pub/sub unavailable)
 */
internalRoutes.post('/events/publish', async (c) => {
	const body = await c.req.json()
	const { type, data } = body

	if (!type || !data) {
		return c.json({ error: 'type and data are required' }, 400)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const eventBus = yield* EventBus
			yield* eventBus.publish({ type, data } as any).pipe(
				Effect.catchAll(() => Effect.void),
			)
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ error: String(result.left) }, 500)
	}

	return c.json({ ok: true })
})


// ─── Payment Verification ──────────────────────────────────

/**
 * POST /internal/verify-payment
 * Verify an on-chain payment for MPP 402 flow.
 * Proxies to Python x402_service for actual chain verification.
 */
internalRoutes.post('/verify-payment', async (c) => {
	const body = await c.req.json()
	const { tx_hash, chain, expected_amount, expected_token, expected_recipient } = body as {
		tx_hash: string
		chain: string
		expected_amount: string
		expected_token: string
		expected_recipient: string
	}

	if (!tx_hash || !expected_recipient) {
		return c.json({ verified: false, error: 'tx_hash and expected_recipient are required' }, 400)
	}

	// Proxy to Python internal API for chain verification
	try {
		const pythonUrl = process.env.INTERNAL_API_URL || 'http://localhost:8000'
		const res = await fetch(`${pythonUrl}/internal/x402/verify`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-Internal-Key': process.env.INTERNAL_API_KEY || '',
			},
			body: JSON.stringify({
				tx_hash,
				chain: chain || 'tempo',
				expected_amount,
				expected_token: expected_token || 'pathUSD',
				expected_recipient,
			}),
			signal: AbortSignal.timeout(15_000),
		})

		if (!res.ok) {
			const errText = await res.text().catch(() => res.statusText)
			return c.json({ verified: false, error: `Verification service error: ${errText}` }, 502)
		}

		const result = await res.json()
		return c.json(result)
	} catch (e: any) {
		return c.json({ verified: false, error: `Verification failed: ${e.message}` }, 500)
	}
})

// ─── Billing ────────────────────────────────────────────────

/**
 * POST /internal/billing/stripe/checkout
 * Create a Stripe checkout session on behalf of a Telegram user and return its
 * URL. Used by the Python bot, which can't attach Telegram init-data to a
 * clickable inline-button link — it calls this server-to-server (X-Internal-Key)
 * and puts the returned checkout.stripe.com URL straight on the button.
 * Body: { telegram_id, tier: 'pro' | 'premium' } -> { url }
 */
internalRoutes.post('/billing/stripe/checkout', async (c) => {
	let body: { telegram_id?: number | string; tier?: string }
	try {
		body = await c.req.json()
	} catch {
		return c.json({ error: 'Invalid JSON body' }, 400)
	}

	const telegramId = Number(body.telegram_id)
	const tier = body.tier as 'pro' | 'premium'
	if (!Number.isFinite(telegramId)) {
		return c.json({ error: 'telegram_id is required' }, 400)
	}
	if (!['pro', 'premium'].includes(tier)) {
		return c.json({ error: 'Invalid tier. Must be pro or premium.' }, 400)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			const stripeService = yield* StripeService
			const userService = yield* UserService

			const userOption = yield* userService.getUserByTelegramId(telegramId)
			if (Option.isNone(userOption)) {
				return yield* Effect.fail(new Error('User not found'))
			}
			const dbUserId = userOption.value.id

			const returnUrls = botCheckoutReturnUrls(env.TELEGRAM_BOT_USERNAME, tier)

			const url = yield* stripeService.createCheckoutSession({
				tier,
				telegramId: String(telegramId),
				userId: dbUserId,
				...returnUrls,
			})

			return { url }
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ error: String(result.left) }, 502)
	}
	return c.json(result.right)
})

// ─── Token Routes ───────────────────────────────────────────

/**
 * GET /internal/token/price
 * Get token price
 */
internalRoutes.get('/token/price', async (c) => {
	const chain = c.req.query('chain') || ''
	const address = c.req.query('address') || ''

	if (!chain || !address) {
		return c.json({ error: 'chain and address are required' }, 400)
	}

	try {
		const url = `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(address)}`
		const res = await fetch(url, { headers: { Accept: 'application/json' } })
		if (!res.ok) {
			return c.json({ error: 'Upstream error fetching token price' }, 502)
		}
		const data = (await res.json()) as { pairs?: Array<{ chainId: string; liquidity?: { usd?: number }; priceUsd?: string; baseToken?: { address: string; symbol: string; name: string } }> }
		const pairs = (data.pairs ?? []).filter(
			(p) => !chain || p.chainId?.toLowerCase() === chain.toLowerCase(),
		)
		if (pairs.length === 0) {
			return c.json({ error: 'Token not found on requested chain' }, 404)
		}
		// Pick highest-liquidity pair
		const best = pairs.reduce((a, b) =>
			(b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a,
		)
		return c.json({
			address: best.baseToken?.address ?? address,
			symbol: best.baseToken?.symbol ?? '',
			name: best.baseToken?.name ?? '',
			price_usd: best.priceUsd ? parseFloat(best.priceUsd) : null,
			chain: best.chainId,
		})
	} catch (err) {
		return c.json({ error: 'Failed to fetch token price', detail: String(err) }, 502)
	}
})

// ─── Health ─────────────────────────────────────────────────

/**
 * GET /internal/health
 * Internal health check with service status
 */
internalRoutes.get('/health', async (c) => {
	const result = await runEffectEither(
		Effect.gen(function* () {
			const eventBus = yield* EventBus
			return {
				status: 'ok' as const,
				service: 'api-ts' as const,
				eventBus: eventBus.isConnected(),
				timestamp: new Date().toISOString(),
			}
		}),
	)

	if (Either.isLeft(result)) {
		return c.json({ status: 'ok', service: 'api-ts', eventBus: false })
	}

	return c.json(result.right)
})
