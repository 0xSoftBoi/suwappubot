import { createHash, randomBytes } from 'crypto'
import { Effect, Either } from 'effect'
import { Hono } from 'hono'
import type { Agent } from '../db'
import { ExternalServiceError, mapErrorToResponse, NotFoundError, ValidationError } from '../errors'
import { buildClobAuthMessage, buildOrderTypedData, hashEip712Order, resolveBuilderCode, ZERO_BYTES32, type ClobOrderData } from '../lib/polymarket-eip712'
import { logger } from '../lib/logger'
import { agentError } from '../lib/agentError'
import { lookupAgentNativeCap } from '../lib/agentWalletCapLookup'
import { claimIntent, completeIntent, releaseIntent } from '../lib/executionIntentClaim'
import { agentBearerAuth, regionGate } from '../middleware'
import { runEffectEither } from '../runtime'
import { PolymarketService } from '../services/PolymarketService'
import { PolymarketCredentialService } from '../services/PolymarketCredentialService'
import { writeAuditLog } from '../services/audit'
import {
	type ArchiveEra,
	ArchiveNotFoundError,
	ArchiveValidationError,
	PolymarketArchiveService,
} from '../services/PolymarketArchiveService'
import { TurnkeyService } from '../services/TurnkeyService'
import { formatZodErrors, PlaceOrderSchema } from './validators'

const VALID_ARCHIVE_ERAS: ArchiveEra[] = ['pmxt/v1', 'pmxt/v2', 'third-party/ag6', 'v3']

function parseArchiveEra(raw: string | undefined): ArchiveEra | undefined {
	if (!raw) return undefined
	if ((VALID_ARCHIVE_ERAS as string[]).includes(raw)) return raw as ArchiveEra
	throw new ArchiveValidationError(`Unknown era "${raw}" — expected one of ${VALID_ARCHIVE_ERAS.join(', ')}`)
}

// Maps archive-specific errors onto the shared AppError taxonomy so
// mapErrorToResponse produces the right HTTP status (400 for a malformed
// range/era, 404 for a missing manifest, 502 for anything else upstream).
function mapArchiveError(e: Error) {
	if (e instanceof ArchiveValidationError) {
		return new ValidationError({ message: e.message })
	}
	if (e instanceof ArchiveNotFoundError) {
		return new NotFoundError({ message: e.message, resource: 'archive-manifest' })
	}
	return new ExternalServiceError({ message: e.message, service: 'polymarket-archive' })
}

type AgentContext = {
	Variables: {
		agent: Agent
	}
}

const predictRoutes = new Hono<AgentContext>()

// SECURITY: sign and read only with the wallet the SERVER provisioned for this
// agent (POST /v1/agent/wallets writes `wallet_address` / `wallet_sub_org_id`,
// which are reserved keys an agent cannot set). These routes used to read the
// camelCase `walletAddress` / `subOrgId`, which nothing server-side writes and
// which any agent could set through its own metadata — letting it name another
// tenant's sub-organisation and address for the platform key to sign with.
function managedWalletAddress(agent: { metadata?: unknown }): string | undefined {
	const v = ((agent.metadata ?? {}) as Record<string, unknown>).wallet_address
	return typeof v === 'string' && v ? v : undefined
}
function managedSubOrgId(agent: { metadata?: unknown }): string | undefined {
	const v = ((agent.metadata ?? {}) as Record<string, unknown>).wallet_sub_org_id
	return typeof v === 'string' && v ? v : undefined
}


// Compliance: block restricted regions (default US) from all predict endpoints.
predictRoutes.use('*', regionGate())

// GET /v1/agent/predict/markets — list active prediction markets
predictRoutes.get('/markets', async (c) => {
	const query = c.req.query('query')
	const limit = parseInt(c.req.query('limit') ?? '20', 10)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			return yield* pm.getMarkets(query, limit)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ markets: result.right })
})

// GET /v1/agent/predict/events — search/browse prediction events
predictRoutes.get('/events', async (c) => {
	const query = c.req.query('query')
	const limit = parseInt(c.req.query('limit') ?? '20', 10)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			return yield* pm.getEvents(query, limit)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ events: result.right })
})

// GET /v1/agent/predict/market/:id — market details
predictRoutes.get('/market/:id', async (c) => {
	const id = c.req.param('id')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			return yield* pm.getMarket(id)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// GET /v1/agent/predict/market/:id/book — orderbook for all outcomes
predictRoutes.get('/market/:id/book', async (c) => {
	const id = c.req.param('id')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const market = yield* pm.getMarket(id)

			if (market.tokens.length === 0) {
				return { marketId: id, question: market.question, outcomes: [] }
			}

			const books = yield* Effect.all(
				market.tokens.map((t) =>
					Effect.map(pm.getOrderbook(t.tokenId), (book) => ({
						outcome: t.outcome,
						tokenId: t.tokenId,
						...book,
					}))
				),
				{ concurrency: 'unbounded' },
			)

			return { marketId: id, question: market.question, outcomes: books }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// GET /v1/agent/predict/market/:id/price — live CLOB midpoint prices
predictRoutes.get('/market/:id/price', async (c) => {
	const id = c.req.param('id')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const market = yield* pm.getMarket(id)

			if (market.tokens.length === 0) {
				return { marketId: id, question: market.question, prices: [] }
			}

			const prices = yield* Effect.all(
				market.tokens.map((t) =>
					Effect.map(pm.getMidpoint(t.tokenId), (midData) => ({
						outcome: t.outcome,
						tokenId: t.tokenId,
						mid: midData.mid,
					}))
				),
				{ concurrency: 'unbounded' },
			)

			return { marketId: id, question: market.question, prices }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// GET /v1/agent/predict/market/:id/trades — recent trades across outcomes
predictRoutes.get('/market/:id/trades', async (c) => {
	const id = c.req.param('id')
	const limit = parseInt(c.req.query('limit') ?? '20', 10)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const market = yield* pm.getMarket(id)

			if (market.tokens.length === 0) {
				return { marketId: id, question: market.question, trades: [] }
			}

			const allTrades = yield* Effect.all(
				market.tokens.map((t) =>
					Effect.map(pm.getTrades(t.tokenId, limit), (trades) =>
						trades.map((tr) => ({ ...tr, outcome: t.outcome, tokenId: t.tokenId }))
					)
				),
				{ concurrency: 'unbounded' },
			)

			const merged = allTrades
				.flat()
				.sort((a, b) => (b.timestamp > a.timestamp ? 1 : -1))
				.slice(0, limit)

			return { marketId: id, question: market.question, trades: merged }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// ---------- Trade execution endpoints (require agentBearerAuth) ----------

// POST /v1/agent/predict/order — place a prediction market order
// regionGate() runs a second time here, AFTER agentBearerAuth() resolves
// c.get('agent') — the blanket pass above runs before any auth and so can
// only ever see the caller's IP, not their sticky region. See regionGate.ts.
predictRoutes.post('/order', agentBearerAuth(), regionGate(), async (c) => {
	const agent = c.get('agent')

	const body = await c.req.json().catch(() => null)
	if (!body) return c.json({ error: 'Invalid JSON body' }, 400)

	const parsed = PlaceOrderSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{ error: 'Validation Error', fields: formatZodErrors(parsed.error) },
			400,
		)
	}

	const orderParams = parsed.data
	const agentId = String(agent.id)

	// Same header and format as POST /v1/agent/swap/execute.
	const idempotencyKey = c.req.header('Idempotency-Key')?.trim()
	if (idempotencyKey && !/^[A-Za-z0-9_.:-]{1,64}$/.test(idempotencyKey)) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid Idempotency-Key', {
			hint: 'Use 1-64 characters from A-Za-z0-9_.:-',
		})
	}

	// MONEY-PATH. Fail-closed wallet cap gate. Prediction orders move USDC via
	// signed EIP-712 payloads, so a native-value cap cannot be evaluated for
	// them: block placement entirely while any cap policy exists. Same lookup as
	// POST /v1/agent/swap/execute (lib/agentWalletCapLookup.ts).
	const capSubOrgId = managedSubOrgId(agent)
	if (capSubOrgId) {
		const looked = await lookupAgentNativeCap(capSubOrgId)
		if (Either.isLeft(looked)) {
			logger.error(
				{ event: 'policy_gate_fail_closed', stage: 'predict_wallet_cap', agentId, error: String(looked.left) },
				'[policy] cap lookup errored for prediction order (fail closed)',
			)
			writeAuditLog({
				userId: 0,
				orgId: null,
				agentId: agent.uuid ?? agentId,
				eventType: 'policy.eval_error',
				details: { stage: 'predict_wallet_cap', error: String(looked.left).slice(0, 300), failClosed: true },
			})
			c.header('Retry-After', '5')
			return c.json(
				{
					success: false,
					status: 'error',
					code: 'POLICY_CHECK_UNAVAILABLE',
					error_code: 'POLICY_CHECK_UNAVAILABLE',
					retryable: true,
					error:
						'Spend-policy check is temporarily unavailable, so this order was not processed. Nothing was signed or sent. Retry shortly.',
				},
				503,
			)
		}
		if (looked.right.kind !== 'none') {
			writeAuditLog({
				userId: 0,
				orgId: null,
				agentId: agent.uuid ?? agentId,
				eventType: 'policy.wallet_native_cap_blocked',
				details: { reason: 'prediction_order_blocked_under_cap', capKind: looked.right.kind },
			})
			return agentError(
				c,
				403,
				'POLICY_VIOLATION',
				'A native-value spending cap cannot be evaluated for prediction orders, so they are blocked while a wallet spending cap is set.',
				{ hint: 'Prediction orders are unavailable on a wallet with a spending_limit policy.' },
			)
		}
	}

	// MONEY-PATH. With a key, claim it before anything is signed. The claim is only
	// given up when the order certainly was not placed; an unknown outcome keeps
	// it, so the same key can never place a second order.
	let claimId: string | null = null
	const fingerprint = createHash('sha256')
		.update(JSON.stringify([orderParams.tokenId, orderParams.side, orderParams.price, orderParams.size]))
		.digest('hex')
	if (idempotencyKey) {
		const claim = await runEffectEither(
			claimIntent({
				principalKey: `agent:${agentId}:predict_order`,
				idempotencyKey,
				intentType: 'predict_order',
				fingerprint,
			}),
		)
		if (Either.isLeft(claim)) {
			logger.error({ event: 'predict_order_claim_failed', agentId, error: String(claim.left) }, '[Predict] idempotency claim failed')
			c.header('Retry-After', '5')
			return agentError(c, 503, 'INTERNAL', 'Could not record the Idempotency-Key, so nothing was signed or sent. Retry shortly with the same key.')
		}
		if (claim.right.id === null) {
			const { prior } = claim.right
			if (prior.fingerprint !== fingerprint) {
				return agentError(c, 409, 'VALIDATION_ERROR', 'This Idempotency-Key was already used for a different order.', {
					hint: 'Use a new key for a new order.',
				})
			}
			if (prior.response !== undefined) return c.json({ order: prior.response })
			return agentError(c, 409, 'VALIDATION_ERROR', 'This order was already submitted and has no confirmed result yet.', {
				hint: 'Check GET /v1/agent/predict/orders and /positions before placing it again with a new key.',
			})
		}
		claimId = claim.right.id
	}
	// If this write fails the claim simply stays, which can only block a repeat.
	const settle = async (write: ReturnType<typeof completeIntent> | ReturnType<typeof releaseIntent>) => {
		const settled = await runEffectEither(write)
		if (Either.isLeft(settled)) {
			logger.error({ event: 'predict_order_claim_not_updated', agentId, claimId, error: String(settled.left) }, '[Predict] idempotency claim not updated')
		}
	}
	// True from the moment the order is sent until the CLOB gives a clear answer.
	let outcomeUnknown = false

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const credService = yield* PolymarketCredentialService
			const turnkey = yield* TurnkeyService

			// MONEY-PATH: everything below signs with this sub-org, so check with
			// Turnkey that it is this agent's before the first signature.
			const signer = { address: managedWalletAddress(agent), subOrgId: managedSubOrgId(agent) }
			if (signer.address && signer.subOrgId) {
				yield* turnkey.verifyAgentWallet(agent.id, signer.subOrgId, signer.address, 'evm').pipe(
					Effect.mapError((e) => new ExternalServiceError({ message: e.message, service: 'turnkey' })),
				)
			}

			// Step 1: Get or lazy-init CLOB API credentials
			let credentials = yield* credService.getCredentials(agentId, managedWalletAddress(agent))

			if (!credentials) {
				// Need to create CLOB API credentials via wallet signature
				const walletAddress = managedWalletAddress(agent)
				if (!walletAddress) {
					return yield* Effect.fail(
						new ValidationError({ message: 'Agent has no wallet address configured for Polymarket trading' }),
					)
				}

				const subOrgId = managedSubOrgId(agent)
				if (!subOrgId) {
					return yield* Effect.fail(
						new ValidationError({ message: 'Agent has no Turnkey sub-org configured' }),
					)
				}

				const timestamp = Math.floor(Date.now() / 1000)
				const authMessage = buildClobAuthMessage(timestamp)

				// Sign the auth message via Turnkey
				const authSig = yield* turnkey.signRawPayload(
					subOrgId,
					authMessage,
					walletAddress,
					'HASH_FUNCTION_KECCAK256',
					'PAYLOAD_ENCODING_TEXT_UTF8',
				)

				// Create API credentials
				const newCreds = yield* pm.createApiCredentials(
					walletAddress,
					String(timestamp),
					authSig.signature,
				).pipe(
					Effect.mapError((e) => new ExternalServiceError({
						message: `Failed to create CLOB API credentials: ${e.message}`,
						service: 'polymarket-clob',
					})),
				)

				// Store credentials
				yield* credService.storeCredentials(agentId, walletAddress, newCreds)
				credentials = newCreds
			}

			// Step 2: Build EIP712 order and sign.
			// v2 Polymarket CTF Exchange order schema (see lib/polymarket-eip712.ts):
			// no taker/expiration/nonce/feeRateBps — instead timestamp (ms), metadata,
			// and a bytes32 builder code. Builder defaults to none; set
			// POLYMARKET_BUILDER_CODE (32-byte hex) once enrolled in the builder program
			// to earn the on-chain maker/taker rebate. A malformed env value (wrong
			// length, not hex) falls back to ZERO_BYTES32 rather than signing garbage
			// into the order's `builder` field — mirrors _BUILDER_CODE_RE in
			// bot/services/polymarket_api.py.
			const salt = BigInt('0x' + randomBytes(8).toString('hex')).toString()
			const walletAddress = managedWalletAddress(agent) || ''
			const subOrgId = managedSubOrgId(agent) || ''
			const builderCode = resolveBuilderCode(process.env.POLYMARKET_BUILDER_CODE)

			// CLOB amount math (6-decimal base units for both collateral and shares).
			// pUSD collateral = 6dp; outcome (share) tokens = 6dp. `price` is the
			// per-share price in pUSD (0..1), `size` is the number of shares.
			//   BUY  -> maker gives pUSD, taker gives shares:
			//             makerAmount = size * price (pUSD)   takerAmount = size (shares)
			//   SELL -> maker gives shares, taker gives pUSD:
			//             makerAmount = size (shares)         takerAmount = size * price (pUSD)
			// Both legs scaled by 1e6. Math.round (not floor) avoids dropping a base
			// unit from float rounding; the signed amounts and the POSTed amounts are
			// the same strings (placeOrder serializes this exact struct).
			// Neg-risk markets are matched by a DIFFERENT exchange (see
			// lib/polymarket-eip712.ts); the signature is bound to whichever
			// contract we pick. Resolve it from the CLOB and fail closed —
			// silently assuming "not neg-risk" would sign against the wrong
			// contract and get the order rejected.
			const negRisk = yield* pm.getNegRisk(orderParams.tokenId)
			if (negRisk === null) {
				return yield* Effect.fail(
					new ValidationError({
						message:
							'Could not determine whether this market is neg-risk; refusing to sign against a possibly-wrong exchange.',
					}),
				)
			}

			const size = parseFloat(orderParams.size)
			const price = parseFloat(orderParams.price)
			const sharesBase = String(Math.round(size * 1e6))
			const usdBase = String(Math.round(size * price * 1e6))
			const orderData: ClobOrderData = {
				salt,
				maker: walletAddress,
				signer: walletAddress,
				tokenId: orderParams.tokenId,
				makerAmount: orderParams.side === 'BUY' ? usdBase : sharesBase,
				takerAmount: orderParams.side === 'BUY' ? sharesBase : usdBase,
				side: orderParams.side === 'BUY' ? 0 : 1,
				signatureType: 0,
				timestamp: String(Date.now()),
				metadata: ZERO_BYTES32,
				builder: builderCode,
			}

			// Encoding throws on amounts it cannot express (e.g. a size of 1e30). Fail
			// normally, so the claim is released: nothing has been signed.
			const orderHash = yield* Effect.try({
				try: () => hashEip712Order(buildOrderTypedData(orderData, negRisk)),
				catch: () => new ValidationError({ message: 'Order cannot be encoded. Check price and size.' }),
			})

			// Sign via Turnkey (pre-hashed, use NO_OP)
			const hashHex = orderHash.startsWith('0x') ? orderHash.slice(2) : orderHash
			const sig = yield* turnkey.signRawPayload(
				subOrgId,
				hashHex,
				walletAddress,
				'HASH_FUNCTION_NO_OP',
				'PAYLOAD_ENCODING_HEXADECIMAL',
			)

			// Step 3: Submit to CLOB. Pass the SAME signed order object that produced
			// the digest above so the serialized REST body matches the signature.
			// orderType defaults to GTC (resting limit order); FOK/FAK/GTD can be
			// surfaced later via the request schema.
			outcomeUnknown = true
			const clobOrder = yield* pm.placeOrder(credentials, walletAddress, {
				order: orderData,
				signature: sig.signature,
				orderType: 'GTC',
			}).pipe(
				Effect.mapError((e) => {
					const { status } = e as { status?: number }
					// 408 is a timeout, not a refusal.
					outcomeUnknown = !(status !== undefined && status >= 400 && status < 500 && status !== 408)
					return new ExternalServiceError({
						message: `CLOB order placement failed: ${e.message}`,
						service: 'polymarket-clob',
					})
				}),
			)

			return clobOrder
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		if (claimId && !outcomeUnknown) await settle(releaseIntent(claimId))
		if (claimId && outcomeUnknown) {
			return c.json(
				{
					...body,
					retryable: false,
					error_guidance: 'The order may have been placed. Check GET /v1/agent/predict/orders and /positions before placing it again with a new key.',
				},
				status,
			)
		}
		return c.json(body, status)
	}

	if (claimId) {
		// The CLOB can answer 200 with success=false: nothing was placed.
		const refused = (result.right as { success?: boolean }).success === false
		await settle(refused ? releaseIntent(claimId) : completeIntent(claimId, fingerprint, result.right))
	}
	return c.json({ order: result.right })
})

// DELETE /v1/agent/predict/order/:id — cancel a prediction market order
// regionGate() re-run after auth for the sticky-region check — see comment
// on POST /order above.
predictRoutes.delete('/order/:id', agentBearerAuth(), regionGate(), async (c) => {
	const agent = c.get('agent')
	const orderId = c.req.param('id')
	if (!orderId) {
		return c.json({ error: 'Validation Error', message: 'Invalid order ID' }, 400)
	}
	const agentId = String(agent.id)
	const walletAddress = managedWalletAddress(agent) || ''

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const credService = yield* PolymarketCredentialService

			const credentials = yield* credService.getCredentials(agentId, managedWalletAddress(agent))
			if (!credentials) {
				return yield* Effect.fail(
					new ValidationError({ message: 'No Polymarket credentials found. Place an order first to initialize.' }),
				)
			}

			return yield* pm.cancelOrder(credentials, walletAddress, orderId).pipe(
				Effect.mapError((e) => new ExternalServiceError({
					message: `CLOB cancel failed: ${e.message}`,
					service: 'polymarket-clob',
				})),
			)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// GET /v1/agent/predict/positions — list positions with market enrichment + PnL
// regionGate() re-run after auth for the sticky-region check — see comment
// on POST /order above.
predictRoutes.get('/positions', agentBearerAuth(), regionGate(), async (c) => {
	const agent = c.get('agent')
	const agentId = String(agent.id)
	const walletAddress = managedWalletAddress(agent) || ''

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const credService = yield* PolymarketCredentialService

			const credentials = yield* credService.getCredentials(agentId, managedWalletAddress(agent)).pipe(
				Effect.tapError((e) => Effect.sync(() => logger.error({ err: e.message, agentId }, '[Predict] credential lookup failed'))),
				Effect.mapError(() => new ExternalServiceError({
					message: 'Polymarket credential lookup failed',
					service: 'polymarket-credentials',
				})),
			)
			// Agent has never traded on Polymarket: no positions, not an error.
			if (!credentials) return []

			const positions = yield* pm.getPositions(credentials, walletAddress).pipe(
				Effect.mapError((e) => new ExternalServiceError({
					message: `CLOB positions fetch failed: ${e.message}`,
					service: 'polymarket-clob',
				})),
			)

			// Enrich positions with market data and PnL calculation
			const enriched = yield* Effect.all(
				positions.map((pos) =>
					Effect.gen(function* () {
						const mid = yield* pm.getMidpoint(pos.asset).pipe(
							Effect.catchAll(() => Effect.succeed({ mid: '0' })),
						)
						const currentPrice = mid.mid

						const avgPrice = parseFloat(pos.avgPrice || '0')
						const size = parseFloat(pos.size || '0')
						const curPrice = parseFloat(currentPrice)
						const unrealizedPnl = size * (curPrice - avgPrice)

						return {
							...pos,
							currentPrice,
							unrealizedPnl: unrealizedPnl.toFixed(6),
						}
					})
				),
				{ concurrency: 'unbounded' },
			)

			return enriched
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ positions: result.right })
})

// GET /v1/agent/predict/orders — list open/matched orders
// regionGate() re-run after auth for the sticky-region check — see comment
// on POST /order above.
predictRoutes.get('/orders', agentBearerAuth(), regionGate(), async (c) => {
	const agent = c.get('agent')
	const agentId = String(agent.id)
	const status = c.req.query('status')
	const walletAddress = managedWalletAddress(agent) || ''

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const credService = yield* PolymarketCredentialService

			const credentials = yield* credService.getCredentials(agentId, managedWalletAddress(agent))
			if (!credentials) {
				return yield* Effect.fail(
					new ValidationError({ message: 'No Polymarket credentials found. Place an order first to initialize.' }),
				)
			}

			return yield* pm.getOrders(credentials, walletAddress, status).pipe(
				Effect.mapError((e) => new ExternalServiceError({
					message: `CLOB orders fetch failed: ${e.message}`,
					service: 'polymarket-clob',
				})),
			)
		}),
	)

	if (Either.isLeft(result)) {
		const { status: errStatus, body } = mapErrorToResponse(result.left)
		return c.json(body, errStatus)
	}

	return c.json({ orders: result.right })
})

// ---------- Historical archive (archive.pendulumflow.com) ----------
//
// Read-only metadata + deterministic URL construction over the free,
// donation-funded, no-auth Polymarket orderbook Parquet archive. No trade
// execution or wallet involvement here — these are informational endpoints
// for agents doing historical research. See PolymarketArchiveService for the
// era registry (pmxt/v1, pmxt/v2, v3) and their caveats.

// GET /v1/agent/predict/archive/info — static era registry + license/attribution
predictRoutes.get('/archive/info', async (c) => {
	const result = await runEffectEither(
		Effect.gen(function* () {
			const archive = yield* PolymarketArchiveService
			return yield* archive.getInfo()
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// GET /v1/agent/predict/archive/coverage?era= — fetch <prefix>COVERAGE.json (cached)
predictRoutes.get('/archive/coverage', async (c) => {
	const result = await runEffectEither(
		Effect.gen(function* () {
			const era = yield* Effect.try({
				try: () => {
					const parsed = parseArchiveEra(c.req.query('era'))
					if (!parsed) {
						throw new ArchiveValidationError('Missing required query param "era" (pmxt/v1, pmxt/v2, third-party/ag6, or v3)')
					}
					return parsed
				},
				catch: (e) => e as Error,
			}).pipe(Effect.mapError(mapArchiveError))

			const archive = yield* PolymarketArchiveService
			return yield* archive.getCoverage(era).pipe(Effect.mapError(mapArchiveError))
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// GET /v1/agent/predict/archive/incidents — fetch INCIDENTS.json (cached)
predictRoutes.get('/archive/incidents', async (c) => {
	const result = await runEffectEither(
		Effect.gen(function* () {
			const archive = yield* PolymarketArchiveService
			return yield* archive.getIncidents().pipe(Effect.mapError(mapArchiveError))
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

// GET /v1/agent/predict/archive/hours?start=&end=&era= — resolve an hour range
// to per-hour {era, url, manifestUrl} without downloading anything.
predictRoutes.get('/archive/hours', async (c) => {
	const start = c.req.query('start')
	const end = c.req.query('end')

	const result = await runEffectEither(
		Effect.gen(function* () {
			if (!start || !end) {
				return yield* Effect.fail(
					new ValidationError({ message: 'Both "start" and "end" query params (ISO 8601 UTC) are required' }),
				)
			}

			const era = yield* Effect.try({
				try: () => parseArchiveEra(c.req.query('era')),
				catch: (e) => e as Error,
			}).pipe(Effect.mapError(mapArchiveError))

			const archive = yield* PolymarketArchiveService
			return yield* archive.getHours({ start, end, era }).pipe(Effect.mapError(mapArchiveError))
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ hours: result.right })
})

// GET /v1/agent/predict/archive/hour/:date/:hour/manifest — v3-only manifest.json sidecar
predictRoutes.get('/archive/hour/:date/:hour/manifest', async (c) => {
	const date = c.req.param('date')
	const hour = c.req.param('hour')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const archive = yield* PolymarketArchiveService
			return yield* archive.getHourManifest(date, hour).pipe(Effect.mapError(mapArchiveError))
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json(result.right)
})

export { predictRoutes }
