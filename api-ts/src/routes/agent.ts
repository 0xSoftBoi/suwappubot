import { withX402Keyless } from '../middleware/x402Keyless'
import crypto from 'crypto'
import { randomBytes, createHash } from 'node:crypto'
import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm'
import { Effect, Either, Option } from 'effect'
import { Hono, type Context, type Next } from 'hono'
import { z } from 'zod'
import { createPublicClient, getAddress, http, isAddress } from 'viem'
import openApiSpec from '../../openapi-agent.json'
import { CHAIN_ID_TO_KEY, getRpcFallbackUrl, getRpcUrl, isStarknet } from '../config/chains'
import { EnvService } from '../config/EnvService'
import type { Agent } from '../db'
import type { DbClient } from '../db/client'
import { agents, agentCredits, agentCreditTopups, agentSubscriptions, auditLogs, organizations, policies, policyKillSwitches, recurringSubscriptions, requireDb, swapTransactions, webhookEvents } from '../db'
import { agentLinkCodes } from '../db/schema/agentLinkCodes'
import { type EconomicTerms, evmQuoteUsdValue, termsFromEvmQuote, termsFromSolanaQuote } from '../lib/approvalTerms'
import { PURCHASABLE_TIERS, SUBSCRIPTION_PERIOD_DAYS, TIER_PRICES_USD } from '../config/constants'
import { openApiToPostmanCollection } from '../lib/postman'
import { type SpendPermission, validateSpendPermission } from '../lib/spendPermission'
import { assertSenderBound, consumePayment } from '../lib/paymentConsumption'
import { rpcTxHash, txHashVariants } from '../lib/txHash'
import { verifyX402Payment } from '../lib/x402Verify'
import { verifyTradeProof } from '../hackathon/tokyo2026/world-id/guardianGate'
import { loadWorldIdConfig, isWorldIdConfigured } from '../hackathon/tokyo2026/world-id/config'
import { PostgresNullifierStore } from '../hackathon/worldIdNullifiers'
import { mintAgentSubname } from '../lib/ensSubname'
import { setPassportAddr } from '../hackathon/tokyo2026/passportChain'
import { approveSpendPermission, isRecurringEnabled, operatorAddress } from '../services/RecurringBillingService'
import { DatabaseError, ForbiddenError, mapErrorToResponse, NotFoundError, ValidationError } from '../errors'
import { describeError } from '../lib/errors'
import { STEP_UP_REJECTED_PREFIX } from '../services/ApprovalService'
import { agentError } from '../lib/agentError'
import { lookupAgentNativeCap } from '../lib/agentWalletCapLookup'
import {
	checkNativeValue,
	evmNativeValue,
	invalidateCachedCap,
	MAX_WEI_DIGITS,
	weiFitsTurnkey,
} from '../lib/agentWalletCap'
import { agentBearerAuth, agentBearerAuthAllowInactive, scanForThreatsObserveOnly } from '../middleware'
import { agentFlexAuth } from '../middleware/agentFlexAuth'
// flexAuth is still used by the owner-facing audit reads that landed on main
// after this branch was cut; the approval endpoints below use the stricter
// requireProofOfPossession instead.
import { flexAuth, requireProofOfPossession } from '../middleware/flexAuth'
import { agentOrMppAuth } from '../middleware/agentOrMppAuth'
import { apiKeyAuth } from '../middleware/apiKeyAuth'
import { recordUsage } from '../middleware/recordUsage'
import { requireScope } from '../middleware/requireScope'
import { ipRateLimit, resolveRequestIp } from '../middleware/ipRateLimit'
import { rateLimit } from '../middleware/rateLimit'
import { BYPASS_TIERS, type ChargeResult, COST_WEIGHTS, CREDIT_USD_VALUE, meteredPayment, refundChargedCall } from '../middleware/x402Payment'
import { logger } from '../lib/logger'
import { findActiveSessionDelegation, parseSignedDelegation } from '../lib/agentSessionLookup'
import { buildRedeemSwapTx, delegationExpiry, SessionDelegationError } from '../lib/sessionDelegation'
import type { AgentSessionDelegation } from '../db/schema/agentSessionDelegations'
import { type CachedQuote, cacheAgentQuote, getCachedQuote } from '../lib/quoteCache'
import { fetchTokenPrices, solanaMintUsdValue, SUPPORTED_PRICE_SYMBOLS } from '../lib/prices'
import { buildEvmSimulationReport, buildSolanaSimulationReport } from '../lib/swapSimulation'
import { verifyAuditChain, writeAuditLog } from '../services/audit'
import type { PolicyIntent } from '../services'
import { canonicalChain } from '../services/PolicyService'
// HACKATHON (Tokyo 2026): trust-layer gates (Intercepta + ENSv2), merged into
// the institutional verdict below. Flag-gated, default off; see
// src/hackathon/gates.ts.
import { applyTrustLayerGates } from '../hackathon/gates'
import { runEffectEither } from '../runtime'
import {
	AgentService,
	AgentTrustService,
	ApprovalService,
	BalanceService,
	CHAINS,
	COMMON_TOKENS,
	commonTokenDecimals,
	JupiterService,
	type JupiterQuote,
	PolicyService,
	type QuoteParams,
	SOLANA_TOKENS,
	SwapService,
	type SwapQuote,
	TokenService,
	TurnkeyService,
} from '../services'
import { assertUrlSafeForFetch, safeFetch } from './ssrfGuard'
import {
	CreatePolicySchema,
	CreateSpendPolicySchema,
	CreateWalletSchema,
	ExecuteCommandSchema,
	ExecuteSwapSchema,
	formatZodErrors,
	QuoteRequestSchema,
	RegisterAgentSchema,
	SimulateSwapSchema,
	SwapRequestSchema,
	SwapStatusQuerySchema,
	TopupSchema,
	UpdateAgentSchema,
	WebhookEventsQuerySchema,
	RESERVED_METADATA_KEYS as SERVER_MANAGED_METADATA_KEYS,
} from './validators'

// Extend Hono's context to include our agent
type AgentContext = {
	Variables: {
		agent: Agent
		// Set by meteredPayment() middleware — the outcome of the pay-per-call charge
		// for this request, if metering ran. Used by /swap/execute to refund a charge
		// on a non-execution failure path (mirrors mcp.ts's refundChargedCall guard).
		meterCharge?: ChargeResult
	}
}

const agentRoutes = new Hono<AgentContext>()

// Quote cache is shared with the MCP surface (lib/quoteCache) so a quote fetched
// via POST /v1/agent/quote can be executed through mcp.ts's execute_swap tool and
// vice versa. The shared TTLCache manages its own expiry + eviction timer.

// Retained for the shutdown hook and tests. The shared cache self-manages its
// cleanup interval (TTLCache), so this is now a no-op.
export function stopAgentCleanup() {}

// --- Managed-wallet ownership (C16/C17) ---
// Agents use managed (Turnkey) EVM wallets whose address is stored in
// agent.metadata.wallet_address. A caller-supplied `wallet_address` used as the
// swap sender must match it — otherwise an agent could build a fund-moving tx from
// an arbitrary/victim address.
//
// SECURITY: These metadata keys are reserved for server-side wallet provisioning
// (POST /v1/agent/wallets). They must NEVER be settable via PATCH /v1/agent/me,
// otherwise any agent can claim ownership of an arbitrary address and bypass
// checkEvmWalletOwnership. See sanitizeUserMetadata below.
//
// PATCH /me keeps the stored value of every key in this set, so it must include
// the validator's list too: worldId, ensName and intercepta are server-written
// and a profile edit used to delete them.
const RESERVED_METADATA_KEYS = new Set<string>([
	...SERVER_MANAGED_METADATA_KEYS,
	// Legacy camelCase aliases once read by routes/predict.ts for signing. Never
	// user-settable, so a stale value can't be planted or trusted again.
	'walletAddress',
	'subOrgId',
	'wallet_address',
	'wallet_sub_org_id',
	'wallet_id',
	'internal_user_id',
	'internal_wallet_id',
	'turnkey_wallet_id',
	'turnkey_sub_org_id',
	// Solana managed-wallet keys (POST /v1/agent/wallets, chain_type=solana)
	'wallet_address_solana',
	'wallet_sub_org_id_solana',
	'internal_user_id_solana',
	'internal_wallet_id_solana',
	'turnkey_wallet_id_solana',
	'turnkey_sub_org_id_solana',
	// Keyless x402 identity (verified payer). Written only by
	// middleware/x402Keyless.ts; checkKeylessPayerOwnership trusts it for
	// portfolio reads, so no client may ever set it.
	'x402_payer',
])
/** Strip server-reserved keys from user-supplied metadata. Returns a new object. */
function sanitizeUserMetadata(
	metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!metadata) return metadata
	const clean: Record<string, unknown> = {}
	for (const [k, v] of Object.entries(metadata)) {
		if (!RESERVED_METADATA_KEYS.has(k)) clean[k] = v
	}
	return clean
}
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
function isEvmAddress(addr: unknown): addr is string {
	return typeof addr === 'string' && EVM_ADDRESS_RE.test(addr)
}
function getAgentWalletAddress(agent: Agent): string | undefined {
	const addr = ((agent.metadata || {}) as Record<string, unknown>).wallet_address
	return typeof addr === 'string' ? addr : undefined
}
/** True only if `addr` is a valid EVM address matching the agent's managed wallet. */
/**
 * True when an EVM quote's tx was built for `wallet` as both sender and recipient.
 * A quote requested without wallet_address is built for the placeholder 0x...0001
 * and Li.Fi's recipient defaults to it — handing that tx to a self-signing wallet
 * would send the swap output to an unrecoverable address. Shared by POST /swap
 * and the MCP execute_swap tool.
 */
export function quoteBoundToWallet(quote: SwapQuote, wallet: string): boolean {
	const want = wallet.toLowerCase()
	const action = quote._rawQuote?.action
	const txFrom = (quote.transactionRequest?.from || action?.fromAddress || '').toLowerCase()
	const txTo = (action?.toAddress || action?.fromAddress || '').toLowerCase()
	return txFrom === want && txTo === want
}

/**
 * MONEY-PATH. For SERVER-SIGNED (managed) EVM execution: the Li.Fi quote's
 * recipient must be the agent's own managed wallet (EVM wallet_address, or its
 * wallet_address_solana for an EVM->Solana bridge) and the sender must be the
 * managed EVM wallet. POST /quote lets the caller set `to_wallet_address`, and
 * the recipient is baked into the calldata python signs, so without this a
 * caller could execute a swap that pays out to any address.
 */
export function managedQuoteRecipientOk(quote: SwapQuote, metadata: Record<string, unknown>): boolean {
	const evm = typeof metadata.wallet_address === 'string' ? metadata.wallet_address : ''
	const sol = typeof metadata.wallet_address_solana === 'string' ? metadata.wallet_address_solana : ''
	const action = quote._rawQuote?.action
	const to = action?.toAddress
	const from = action?.fromAddress
	if (!evm || typeof to !== 'string' || !to || typeof from !== 'string' || !from) return false
	if (from.toLowerCase() !== evm.toLowerCase()) return false
	return to.toLowerCase() === evm.toLowerCase() || (!!sol && to === sol)
}

export function checkEvmWalletOwnership(agent: Agent, addr: unknown): boolean {
	if (!isEvmAddress(addr)) return false
	const owned = getAgentWalletAddress(agent)
	return isEvmAddress(owned) && owned.toLowerCase() === addr.toLowerCase()
}

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
function isSolanaAddress(addr: unknown): addr is string {
	return typeof addr === 'string' && SOLANA_ADDRESS_RE.test(addr)
}
function getAgentSolanaWalletAddress(agent: Agent): string | undefined {
	const addr = ((agent.metadata || {}) as Record<string, unknown>).wallet_address_solana
	return typeof addr === 'string' ? addr : undefined
}
/** True only if `addr` is a valid Solana address matching the agent's managed Solana wallet. */
export function checkSolanaWalletOwnership(agent: Agent, addr: unknown): boolean {
	if (!isSolanaAddress(addr)) return false
	const owned = getAgentSolanaWalletAddress(agent)
	return isSolanaAddress(owned) && owned === addr
}
/**
 * True if `addr` matches the agent's managed wallet on either chain.
 * Use at gates where the address family is caller-chosen (e.g. portfolio);
 * EVM-only execution paths keep checkEvmWalletOwnership.
 */
export function checkWalletOwnership(agent: Agent, addr: unknown): boolean {
	return (
		checkEvmWalletOwnership(agent, addr) ||
		checkSolanaWalletOwnership(agent, addr) ||
		checkKeylessPayerOwnership(agent, addr)
	)
}

/**
 * Keyless x402 wallet agents (source 'x402-keyless') store their VERIFIED payer
 * under the server-only metadata.x402_payer key, not wallet_address. That field is deliberately NOT
 * reused for wallet_address so keyless agents never pass managed-wallet
 * (server-signed execution) gates. This read-only clause lets a paying wallet
 * read its own portfolio only.
 */
function checkKeylessPayerOwnership(agent: Agent, addr: unknown): boolean {
	if (!isEvmAddress(addr)) return false
	const md = (agent.metadata || {}) as Record<string, unknown>
	// Only the server-only x402_payer key is trusted. metadata.wallet/source are
	// descriptive and client-settable, so they prove nothing.
	return (
		typeof md.x402_payer === 'string' &&
		isEvmAddress(md.x402_payer) &&
		md.x402_payer.toLowerCase() === addr.toLowerCase()
	)
}

/**
 * Canonical agent identifier used EVERYWHERE an agent-scoped varchar id is
 * needed (policyDecisions.agentId, approvalRequests.agentId, audit logs).
 * Prefers the stable uuid; falls back to the numeric id stringified for
 * agents pre-dating the uuid column. Single source of truth so create/read/
 * consume paths can never drift onto different identifiers for the same agent.
 */
export function agentIdentifierOf(agent: Agent): string {
	return agent.uuid ?? String(agent.id)
}

/**
 * World ID action + signal contract for claiming an agent (POST /link/code
 * with `world_id_proof`). Both are returned by an unproven /link/code call so
 * a client can build the IDKit request:
 *   IDKit.request({ action }).preset(proofOfHuman({ signal }))
 * The action is its own nullifier namespace (one human ↔ one agent link),
 * distinct from the trade-approval action used by the guardian gate.
 */
export const WORLD_ID_AGENT_LINK_ACTION = process.env.WORLD_LINK_ACTION || 'suwappu-agent-link'
export function worldIdLinkSignal(agent: Agent): string {
	return `agent-link:${agentIdentifierOf(agent)}`
}

/**
 * Resolve the token decimals used to build `quote_data.from_amount_human` /
 * `to_amount_human` for POST /v1/agent/swap/execute. These feed the Python
 * pipeline's pre-swap balance guard (bot/utils/quote_validator.py), so
 * guessing a hardcoded constant here is what caused the original bug: a
 * 6-decimal token (USDC/USDT) silently compared against a wrong-scale
 * balance, letting an insufficient-balance swap through to an on-chain revert
 * instead of a clean rejection.
 *
 * Precedence:
 *  1. Decimals captured at QUOTE time (cached.fromDecimals/toDecimals) — the
 *     token registry was in scope then, so this is authoritative.
 *  2. Decimals carried on the raw provider quote itself. Li.Fi's SwapQuote
 *     exposes fromToken.decimals/toToken.decimals directly; Jupiter's raw
 *     quote carries only mint addresses, never decimals, so this is always
 *     undefined for Solana.
 *  3. FROM side: no further fallback — undefined means "refuse to execute,
 *     ask for a fresh quote" (handled by the caller). TO side is
 *     informational only (never gates the balance check), so falling back to
 *     the FROM decimals is an acceptable, explicitly-documented approximation
 *     rather than a silent guess of an unrelated constant.
 */
export function resolveSwapExecuteDecimals(cached: {
	quote: any
	isSolana?: boolean | undefined
	fromDecimals?: number | undefined
	toDecimals?: number | undefined
}): { fromDecimals: number | undefined; toDecimals: number | undefined } {
	const quote = cached.quote
	const rawFromDecimals: number | undefined = cached.isSolana
		? undefined
		: (quote?.fromToken?.decimals as number | undefined)
	const rawToDecimals: number | undefined = cached.isSolana
		? undefined
		: (quote?.toToken?.decimals as number | undefined)

	const fromDecimals = cached.fromDecimals ?? rawFromDecimals
	const toDecimals = cached.toDecimals ?? rawToDecimals ?? fromDecimals

	return { fromDecimals, toDecimals }
}

// Chain name/id mapping for token listing
const CHAIN_NAMES: Record<number, string> = {
	1: 'Ethereum',
	10: 'Optimism',
	56: 'BNB Chain',
	137: 'Polygon',
	42161: 'Arbitrum',
	8453: 'Base',
	43114: 'Avalanche',
}

// Helper to detect if chain is Solana
function isSolanaChain(chain: string): boolean {
	const normalized = chain.toLowerCase().trim()
	return normalized === 'solana' || normalized === 'sol'
}

/**
 * Route a quote request to the right provider.
 * - solana -> solana: Jupiter (same-chain Solana only)
 * - anything else (EVM<->EVM, EVM<->Solana): Li.Fi, which natively supports
 *   Solana as chain 1151111081099710 in both directions.
 *
 * Exported for unit tests.
 */
export function classifyQuoteRoute(
	fromChain: string | undefined,
	toChain: string | undefined,
): 'jupiter' | 'lifi' {
	const fromKey = fromChain || 'ethereum'
	const fromIsSolana = isSolanaChain(fromKey)
	// No explicit destination: preserve the legacy behavior of routing on the
	// source chain alone (pure-Solana -> Jupiter, everything else -> Li.Fi).
	const toIsSolana = toChain ? isSolanaChain(toChain) : fromIsSolana
	return fromIsSolana && toIsSolana ? 'jupiter' : 'lifi'
}

// Quote-only address placeholders: Li.Fi validates the address format per
// chain, so each leg needs a well-formed address for its own chain. The real
// wallet addresses replace these at execution time.
const EVM_QUOTE_PLACEHOLDER = '0x0000000000000000000000000000000000000001'
const SOLANA_QUOTE_PLACEHOLDER = '11111111111111111111111111111111' // system program: valid base58, never a real user

/**
 * Resolve the fromAddress/toAddress pair for a Li.Fi quote.
 *
 * - walletAddress: explicit sender (EVM or Solana — the schema accepts both).
 * - toWalletAddress: explicit destination override.
 * - agentMetadata: consulted for a managed wallet on the destination chain
 *   when the legs live on different address families — one wallet_address
 *   cannot serve both EVM and Solana.
 *
 * Exported for unit tests.
 */
export function resolveQuoteAddresses(opts: {
	fromIsSolana: boolean
	toIsSolana: boolean
	walletAddress: string | undefined
	toWalletAddress: string | undefined
	agentMetadata: Record<string, unknown> | null
}): { fromAddress: string; toAddress: string } {
	const fromAddress =
		opts.walletAddress || (opts.fromIsSolana ? SOLANA_QUOTE_PLACEHOLDER : EVM_QUOTE_PLACEHOLDER)
	if (opts.toWalletAddress) return { fromAddress, toAddress: opts.toWalletAddress }
	// Same address family: legacy same-address default.
	if (opts.fromIsSolana === opts.toIsSolana) return { fromAddress, toAddress: fromAddress }
	const managed = opts.toIsSolana
		? opts.agentMetadata?.wallet_address_solana
		: opts.agentMetadata?.wallet_address
	const toAddress =
		typeof managed === 'string' && managed
			? managed
			: opts.toIsSolana
				? SOLANA_QUOTE_PLACEHOLDER
				: EVM_QUOTE_PLACEHOLDER
	return { fromAddress, toAddress }
}

// ===========================================
// PUBLIC ENDPOINTS (no auth required)
// ===========================================

// POST /v1/agent/register - Register a new agent
agentRoutes.post('/register', ipRateLimit(5), async (c) => {
	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	const parsed = RegisterAgentSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{
				success: false,
				error: 'Validation error',
				error_code: 'VALIDATION_ERROR',
				fields: formatZodErrors(parsed.error),
			},
			400,
		)
	}

	const { name, description, callback_url, metadata } = parsed.data

	// Resolve client IP for the starter-credit anti-farm guard (see AgentService).
	const ip = resolveRequestIp(c)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService

			const existing = yield* agentService.getAgentByName(name)
			if (Option.isSome(existing)) {
				return yield* Effect.fail(
					new ValidationError({ message: `Agent name "${name}" is already taken` }),
				)
			}

			const { agent, apiKey, grantedCredits } = yield* agentService.registerAgent({
				name,
				description,
				callbackUrl: callback_url,
				// Reserved wallet keys are server-managed (set by POST /wallets only).
				metadata: sanitizeUserMetadata(metadata),
				ip,
			})

			return { agent, apiKey, grantedCredits }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	const { agent, apiKey, grantedCredits } = result.right

	return c.json(
		{
			success: true,
			message: 'Welcome to Suwappu!',
			agent: {
				id: agent.uuid,
				name: agent.name,
				api_key: apiKey,
				created_at: agent.createdAt,
			},
			important: 'SAVE YOUR API KEY! It cannot be retrieved later.',
			credits: {
				starting_balance: grantedCredits,
				note:
					grantedCredits > 0
						? `You start with ${grantedCredits} free credits (~${grantedCredits} quote calls or ${Math.floor(grantedCredits / 5)} swaps) so you can try the API immediately. GET /v1/agent/tokens and GET /v1/agent/chains are always free.`
						: 'Starter credits were not granted for this registration (rate-limited). GET /v1/agent/tokens and GET /v1/agent/chains are always free — top up to use metered endpoints.',
				topup: 'POST /v1/agent/billing/topup with {txHash, chain, amount} once your balance runs low',
			},
			next_steps: {
				step_1: 'Save your api_key securely',
				step_2: 'Use Authorization: Bearer YOUR_API_KEY for all requests',
				step_3:
					'Try POST /v1/agent/quote with {"from_token": "ETH", "to_token": "USDC", "amount": "0.1", "chain": "base"}',
			},
			docs: 'https://api.suwappu.bot/docs',
		},
		201,
	)
})

// POST /v1/agent/sponge/callback - Sponge Gateway agent connection callback (public)
agentRoutes.post('/sponge/callback', ipRateLimit(20), async (c) => {
	// Validate X-Sponge-Signature if webhook secret is configured
	const envResult = await runEffectEither(
		Effect.gen(function* () {
			return yield* EnvService
		}),
	)

	// Fail closed: this callback must be HMAC-signed. If the secret isn't configured
	// (or env is unavailable) reject — never accept an unverified callback, which
	// could forge-register agents, trigger actions, or inject metadata.
	if (Either.isLeft(envResult) || !envResult.right.SPONGE_WEBHOOK_SECRET) {
		return agentError(c, 503, 'UPSTREAM_ERROR', 'Sponge webhook is not configured')
	}
	const webhookSecret = envResult.right.SPONGE_WEBHOOK_SECRET

	const signature = c.req.header('X-Sponge-Signature')
	if (!signature) {
		return agentError(c, 401, 'UNAUTHORIZED', 'Missing X-Sponge-Signature header')
	}

	const rawBody = await c.req.text()
	const expected = crypto
		.createHmac('sha256', webhookSecret)
		.update(rawBody)
		.digest('hex')

	// Reject a malformed signature (non-hex or wrong length) before constant-time compare.
	if (!/^[0-9a-fA-F]+$/.test(signature) || signature.length !== expected.length) {
		return agentError(c, 401, 'UNAUTHORIZED', 'Invalid signature')
	}
	const sigBuf = Buffer.from(signature, 'hex')
	const expBuf = Buffer.from(expected, 'hex')
	if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
		return agentError(c, 401, 'UNAUTHORIZED', 'Invalid signature')
	}

	let body: any
	try {
		body = JSON.parse(rawBody)
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	return handleSpongeCallback(c, body)
})

async function handleSpongeCallback(c: any, body: any) {
	const { event, agent_name, agent_url } = body as {
		event: string
		agent_name?: string
		agent_url?: string
	}

	const ip = resolveRequestIp(c)

	if (event !== 'agent_connect') {
		return agentError(c, 400, 'VALIDATION_ERROR', `Unsupported event: ${event}`)
	}

	if (!agent_name) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'agent_name is required')
	}

	// Auto-register the connecting agent
	const name = `sponge_${agent_name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}`
	const result = await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService

			// Check if already registered
			const existing = yield* agentService.getAgentByName(name)
			if (Option.isSome(existing)) {
				// Reuse existing agent and key on reconnect (don't rotate — breaks existing sessions)
				return { agent: existing.value, apiKey: existing.value.apiKey, isNew: false }
			}

			const { agent, apiKey } = yield* agentService.registerAgent({
				name,
				description: `Auto-registered via Sponge Gateway from ${agent_url || 'unknown'}`,
				callbackUrl: agent_url,
				metadata: { source: 'sponge', original_name: agent_name, connected_at: new Date().toISOString() },
				ip,
			})

			return { agent, apiKey, isNew: true }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body: errBody } = mapErrorToResponse(result.left)
		return c.json(errBody, status)
	}

	const { apiKey } = result.right
	return c.json({
		api_key: apiKey,
		endpoints: {
			rest: 'https://api.suwappu.bot/v1/agent',
			mcp: 'https://api.suwappu.bot/mcp',
			a2a: 'https://api.suwappu.bot/a2a',
		},
	})
}

// GET /v1/agent/chains - List supported chains (public)
agentRoutes.get('/chains', async (c) => {
	const evmChains = Object.values(CHAINS)
		.filter((chain, index, self) => index === self.findIndex((ch) => ch.id === chain.id))
		.map((chain) => ({
			id: chain.id,
			key: chain.key,
			name: chain.name,
			native_token: chain.nativeToken,
			type: 'evm',
		}))

	// Add Solana, Sui, TON
	const chains = [
		...evmChains,
		{
			id: 'solana',
			key: 'solana',
			name: 'Solana',
			native_token: 'SOL',
			type: 'solana',
		},
		{
			id: 'sui',
			key: 'sui',
			name: 'Sui',
			native_token: 'SUI',
			type: 'move',
		},
		{
			id: 'ton',
			key: 'ton',
			name: 'TON',
			native_token: 'TON',
			type: 'ton',
		},
	]

	return c.json({
		success: true,
		chains,
		note: 'Use chain key (e.g., "base", "solana") in requests. Solana uses Jupiter, EVM chains use Li.Fi.',
	})
})

// ===========================================
// AUTHENTICATED ENDPOINTS
// ===========================================

agentRoutes.use('/me', agentFlexAuth())
agentRoutes.use('/me/*', agentFlexAuth())
agentRoutes.use('/quote', withX402Keyless(agentOrMppAuth(), () => 'quote'))
agentRoutes.use('/swap', agentOrMppAuth())
agentRoutes.use('/execute', agentFlexAuth())
agentRoutes.use('/portfolio', withX402Keyless(agentFlexAuth(), () => 'portfolio'))
agentRoutes.use('/wallets', agentFlexAuth())
agentRoutes.use('/wallets/*', agentFlexAuth())
agentRoutes.use(
	'/swap/*',
	withX402Keyless(agentFlexAuth(), (p) => (p.endsWith('/swap/simulate') ? 'swap/simulate' : null)),
)
agentRoutes.use('/swaps', agentFlexAuth())
agentRoutes.use('/prices', withX402Keyless(agentFlexAuth(), () => 'prices'))
agentRoutes.use('/tokens', agentFlexAuth())
agentRoutes.use('/webhooks', agentFlexAuth())
agentRoutes.use('/webhooks/*', agentFlexAuth())
agentRoutes.use('/keys/*', agentFlexAuth())
agentRoutes.use('/wallet/policy', agentFlexAuth())
agentRoutes.use('/wallet/policy/*', agentFlexAuth())
agentRoutes.use('/wallet/policies', agentFlexAuth())
agentRoutes.use('/policies', agentFlexAuth())
agentRoutes.use('/policies/*', agentFlexAuth())
agentRoutes.use('/billing', agentFlexAuth())
agentRoutes.use('/billing/*', agentFlexAuth())
// agentFlexAuth authenticates EITHER an org API key (sets apiKeyAuth, leaves
// `agent` unset) OR an agent key. Every handler on these paths acts on the
// agent's own record / managed wallet / credits / policies and dereferences
// `agent`, so an org key would otherwise crash them with a TypeError -> 500.
// Explicit paths, not '/swap/*': Hono's '/swap/*' also matches bare '/swap',
// which is agentOrMppAuth territory. /prices, /tokens and /audit stay
// org-key-compatible and are intentionally not listed.
const requireAgentKey = async (c: Context, next: Next) => {
	if (!c.get('agent')) {
		return agentError(
			c,
			403,
			'UNAUTHORIZED',
			'This endpoint requires an agent API key (suwappu_sk_...), not an organisation key.',
		)
	}
	await next()
}
for (const path of [
	'/me',
	'/me/*',
	'/execute',
	'/portfolio',
	'/wallets',
	'/wallets/*',
	'/swap/simulate',
	'/swap/execute',
	'/swap/status/*',
	'/swaps',
	'/webhooks',
	'/webhooks/*',
	'/keys/*',
	'/wallet/policy',
	'/wallet/policy/*',
	'/wallet/policies',
	'/policies',
	'/policies/*',
	'/billing',
	'/billing/*',
	'/link/code',
]) {
	agentRoutes.use(path, requireAgentKey)
}
agentRoutes.use('/reactivate', agentBearerAuthAllowInactive())
// Approval queue (human-in-the-loop maker-checker):
// - GET /approvals/:id is the agent polling its OWN pending request -> agent key auth.
// - Everything else (list / approve / deny) is the human owner acting on it -> JWT
//   auth ONLY, never an agent key, since agent keys must never self-approve.
agentRoutes.use('/approvals/:id', agentBearerAuth())
agentRoutes.use('/approvals', requireProofOfPossession())
agentRoutes.use('/approvals/:id/approve', requireProofOfPossession())
agentRoutes.use('/approvals/:id/deny', requireProofOfPossession())
// The linked owner's view of an agent's spend policies. Same rule: a signed-in
// human only, never an agent key. '/*' also matches the bare path in Hono.
agentRoutes.use('/owner/policies/*', requireProofOfPossession())
// step-up/challenge landed on main after this branch was cut, on flexAuth().
// It belongs to the same human maker-checker surface — it mints the challenge
// /approve consumes when APPROVAL_STEP_UP_REQUIRED='true' — so it takes the same
// gate. Not exploitable by itself once /approve is hardened, but on flexAuth a
// forged publicSwap session could still mint challenges and write
// approval.step_up_issued audit entries as the victim.
agentRoutes.use('/approvals/:id/step-up/challenge', requireProofOfPossession())
// Agent<->owner linking: an agent key mints a short-lived code the human
// owner redeems via /claim <code> in the Telegram bot.
agentRoutes.use('/link/code', agentFlexAuth())
agentRoutes.use('/audit', agentFlexAuth())
agentRoutes.use('/audit/*', agentFlexAuth())
// Owner-facing (JWT/session) audit read — human owner via the web dashboard,
// no API key. Distinct middleware chain from the agent/org-key /audit above.
agentRoutes.use('/owner/audit', flexAuth())
agentRoutes.use('/owner/audit/verify', flexAuth())
// Kill switch is org-API-key only (see handlers below) — apiKeyAuth() is a
// no-op when no sk_live_ key is present, so the handlers explicitly reject
// requests that never resolved an apiKeyAuth context (plain agent tokens).
agentRoutes.use('/killswitch', apiKeyAuth())
agentRoutes.use('/killswitch', requireScope('admin'))

// Apply rate limiting to all authenticated endpoints
agentRoutes.use('/me', rateLimit())
agentRoutes.use('/me/*', rateLimit())
agentRoutes.use('/quote', rateLimit())
agentRoutes.use('/swap', rateLimit())
agentRoutes.use('/execute', rateLimit())
agentRoutes.use('/portfolio', rateLimit())
agentRoutes.use('/wallets', rateLimit())
agentRoutes.use('/wallets/*', rateLimit())
agentRoutes.use('/swap/*', rateLimit())
agentRoutes.use('/swaps', rateLimit())
agentRoutes.use('/prices', rateLimit())
agentRoutes.use('/tokens', rateLimit())
agentRoutes.use('/webhooks', rateLimit())
agentRoutes.use('/webhooks/*', rateLimit())
agentRoutes.use('/keys/*', rateLimit())
agentRoutes.use('/wallet/policy', rateLimit())
agentRoutes.use('/wallet/policy/*', rateLimit())
agentRoutes.use('/wallet/policies', rateLimit())
agentRoutes.use('/policies', rateLimit())
agentRoutes.use('/policies/*', rateLimit())
agentRoutes.use('/billing', rateLimit())
agentRoutes.use('/billing/*', rateLimit())
agentRoutes.use('/reactivate', rateLimit())
agentRoutes.use('/approvals', rateLimit())
agentRoutes.use('/approvals/:id', rateLimit())
agentRoutes.use('/approvals/:id/approve', rateLimit())
agentRoutes.use('/approvals/:id/deny', rateLimit())
agentRoutes.use('/approvals/:id/step-up/challenge', rateLimit())
agentRoutes.use('/link/code', rateLimit())
agentRoutes.use('/owner/policies/*', rateLimit())
agentRoutes.use('/owner/audit', rateLimit())
agentRoutes.use('/owner/audit/verify', rateLimit())
// Extra per-IP throttle on the owner-facing (JWT) approval endpoints — these
// gate real money movement, so cap brute-force/scripted approve-spam attempts
// independent of the per-user rateLimit() above.
agentRoutes.use('/approvals', ipRateLimit(30))
agentRoutes.use('/approvals/:id/approve', ipRateLimit(30))
agentRoutes.use('/approvals/:id/deny', ipRateLimit(30))
agentRoutes.use('/owner/policies/*', ipRateLimit(30))
agentRoutes.use('/approvals/:id/step-up/challenge', ipRateLimit(30))

// ===========================================
// PAY-PER-CALL METERING (x402 prepaid credits)
// ===========================================
// Runs AFTER auth + rateLimit. No-op unless AGENT_METERING_ENABLED='true'.
// Free tier keeps its rate-limit free quota; payment is only enforced when
// metering is enabled AND the agent is on the free tier without credits.
// NOTE: /billing and /billing/topup are intentionally NOT metered.
agentRoutes.use('/quote', meteredPayment('quote'))
agentRoutes.use('/swap', meteredPayment('swap'))
agentRoutes.use('/execute', meteredPayment('execute'))
// AgentKit passport gate (ETHGlobal Tokyo 2026 Phase 1, step 3 — see
// docs/plans/ethglobal-tokyo2026-agent-passport.md): the prior hand-rolled
// worldIdAuth() middleware was superseded by the hackathon/tokyo2026/world-id
// guardian-gate implementation (real @worldcoin/idkit-core, intent-bound
// signals, Postgres nullifier table). This is a deliberate scope-down —
// there is currently no AgentKit-header-based gate wired in front of
// /swap/execute. A future pass should add one here using a
// verifyAgentKitHeader()-style helper built on
// ../hackathon/tokyo2026/world-id/guardianGate.ts's verifyTradeProof.
agentRoutes.use('/swap/execute', meteredPayment('swap/execute'))
// Read-only dry-run — same cost tier as /quote (1 credit). No funds move.
agentRoutes.use('/swap/simulate', meteredPayment('swap/simulate'))
agentRoutes.use('/portfolio', meteredPayment('portfolio'))
agentRoutes.use('/prices', meteredPayment('prices'))
agentRoutes.use('/tokens', meteredPayment('tokens'))

// Usage recording — fire-and-forget, only activates for org API key requests
agentRoutes.use('*', recordUsage())

// Scope enforcement on sensitive endpoints (API key paths only; bearer token paths bypass)
agentRoutes.use('/swap/execute', requireScope('swap:execute'))
agentRoutes.use('/swap/simulate', requireScope('trade:read'))
agentRoutes.use('/portfolio', requireScope('trade:read'))
agentRoutes.use('/wallets', requireScope('trade:read'))
agentRoutes.use('/wallets/*', requireScope('trade:read'))

// GET /v1/agent/me - Get current agent profile
agentRoutes.get('/me', async (c) => {
	const agent = c.get('agent')

	return c.json({
		success: true,
		agent: {
			id: agent.uuid,
			name: agent.name,
			description: agent.description,
			rate_limit_tier: agent.rateLimitTier,
			// True when this agent carries org context (agents.organizationId set)
			// — org-scoped policies AND org kill switches apply to its requests,
			// including via the MCP surface. See PolicyService + routes/mcp.ts.
			org_linked: agent.organizationId != null,
			owner_linked: agent.ownerUserId != null,
			// ENS identity anchor (ETHGlobal Tokyo 2026 "Agent Swap Passport" Phase 3) —
			// set once agent.link/code has minted a subname; null until then.
			ens_name:
				(((agent.metadata || {}) as Record<string, unknown>).ensName as { name?: string } | undefined)
					?.name ?? null,
			stats: {
				total_requests: agent.totalRequests,
				total_swaps: agent.totalSwaps,
			},
			created_at: agent.createdAt,
			last_active_at: agent.lastActiveAt,
		},
	})
})

// PATCH /v1/agent/me - Update current agent profile
agentRoutes.patch('/me', async (c) => {
	const agent = c.get('agent')

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	const parsed = UpdateAgentSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{
				success: false,
				error: 'Validation error',
				error_code: 'VALIDATION_ERROR',
				fields: formatZodErrors(parsed.error),
			},
			400,
		)
	}

	const { description, callback_url, metadata } = parsed.data

	const result = await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			return yield* agentService.updateAgent(agent.id, {
				description,
				callbackUrl: callback_url,
				// Strip server-reserved wallet keys: agents must not be able to
				// claim ownership of arbitrary addresses via metadata. Keep the stored
				// reserved keys (read inside the UPDATE, not from this request's
				// snapshot) or a profile PATCH would orphan the managed wallet.
				replaceMetadataPreserving:
					metadata === undefined
						? undefined
						: { data: sanitizeUserMetadata(metadata) ?? {}, preserveKeys: [...RESERVED_METADATA_KEYS] },
			})
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	const updated = result.right

	return c.json({
		success: true,
		agent: {
			id: updated.uuid,
			name: updated.name,
			description: updated.description,
			callback_url: updated.callbackUrl,
			metadata: updated.metadata,
			rate_limit_tier: updated.rateLimitTier,
			stats: {
				total_requests: updated.totalRequests,
				total_swaps: updated.totalSwaps,
			},
			updated_at: updated.updatedAt,
		},
	})
})

// POST /v1/agent/quote - Get a swap quote (supports EVM via Li.Fi and Solana via Jupiter)
agentRoutes.post('/quote', async (c) => {
	const agent = c.get('agent')

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	const parsed = QuoteRequestSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{
				success: false,
				error: 'Validation error',
				error_code: 'VALIDATION_ERROR',
				fields: formatZodErrors(parsed.error),
				examples: {
					evm: { from_token: 'ETH', to_token: 'USDC', amount: '0.5', chain: 'base' },
					solana: { from_token: 'SOL', to_token: 'USDC', amount: '1', chain: 'solana' },
				},
			},
			400,
		)
	}

	const {
		from_token,
		to_token,
		amount,
		chain,
		from_chain,
		to_chain,
		wallet_address,
		to_wallet_address,
		slippage,
	} = parsed.data

	// Track request
	await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			yield* agentService.incrementAgentStats(agent.id, 'request')
		}),
	)

	const chainKey = from_chain || chain || 'ethereum'

	// Starknet is read-only in the TS stack — signing/broadcast lives in the Python bot
	if (isStarknet(chainKey) || (to_chain && isStarknet(to_chain))) {
		return c.json(
			{
				success: false,
				error: 'Starknet transactions are handled by the bot backend',
				error_code: 'CHAIN_UNSUPPORTED',
			},
			400,
		)
	}

	// Check if this is a Solana swap
	if (classifyQuoteRoute(chainKey, to_chain) === 'jupiter') {
		// Use Jupiter for Solana
		const result = await runEffectEither(
			Effect.gen(function* () {
				const jupiterService = yield* JupiterService

				// Resolve tokens
				const fromTokenInfo = jupiterService.resolveToken(from_token)
				if (!fromTokenInfo) {
					return yield* Effect.fail(
						new ValidationError({
							message: `Token not found on Solana: ${from_token}`,
							fields: { supported: Object.keys(SOLANA_TOKENS).join(', ') },
						}),
					)
				}

				const toTokenInfo = jupiterService.resolveToken(to_token)
				if (!toTokenInfo) {
					return yield* Effect.fail(
						new ValidationError({
							message: `Token not found on Solana: ${to_token}`,
							fields: { supported: Object.keys(SOLANA_TOKENS).join(', ') },
						}),
					)
				}

				// Convert amount to smallest unit (lamports for SOL, etc)
				const amountNum = parseFloat(amount)
				if (isNaN(amountNum) || amountNum <= 0) {
					return yield* Effect.fail(new ValidationError({ message: 'Invalid amount' }))
				}
				const fromAmountLamports = BigInt(
					Math.floor(amountNum * 10 ** fromTokenInfo.decimals),
				).toString()

				// Get quote from Jupiter
				const quote = yield* jupiterService
					.getQuote({
						inputMint: fromTokenInfo.address,
						outputMint: toTokenInfo.address,
						amount: fromAmountLamports,
						slippageBps: slippage ? Math.floor(slippage * 10000) : 300, // Default 3%
						agent,
					})
					.pipe(
						Effect.mapError((e) => {
							if (e instanceof ValidationError) return e
							return new ValidationError({ message: e.message })
						}),
					)

				// Generate quote ID
				const quoteId = `jupiter_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

				// Cache the quote
				cacheAgentQuote(quoteId, quote, agent.id, true, {
					fromDecimals: fromTokenInfo.decimals,
					toDecimals: toTokenInfo.decimals,
				})

				// Calculate human-readable amounts
				const fromAmountHuman = parseFloat(quote.inAmount) / 10 ** fromTokenInfo.decimals
				const toAmountHuman = parseFloat(quote.outAmount) / 10 ** toTokenInfo.decimals
				const toAmountMinHuman = parseFloat(quote.otherAmountThreshold) / 10 ** toTokenInfo.decimals
				const exchangeRate = toAmountHuman / fromAmountHuman

				// Build route description
				const route = quote.routePlan.map((r: any) => r.swapInfo.label).join(' -> ')

				return {
					quote_id: quoteId,
					chain: 'Solana',
					chain_type: 'solana',
					from_token: {
						symbol: fromTokenInfo.name,
						address: fromTokenInfo.address,
						decimals: fromTokenInfo.decimals,
					},
					to_token: {
						symbol: toTokenInfo.name,
						address: toTokenInfo.address,
						decimals: toTokenInfo.decimals,
					},
					amount_in: fromAmountHuman.toString(),
					amount_out: toAmountHuman.toFixed(6),
					amount_out_min: toAmountMinHuman.toFixed(6),
					exchange_rate: exchangeRate.toFixed(6),
					price_impact: `${quote.priceImpactPct}%`,
					route,
					slippage: `${(quote.slippageBps / 100).toFixed(1)}%`,
					expires_in_seconds: 60,
					dex: 'Jupiter',
					requires_wallet: true,
					wallet_type: 'solana',
				}
			}),
		)

		if (Either.isLeft(result)) {
			const { status, body } = mapErrorToResponse(result.left)
			return c.json(body, status)
		}

		return c.json({ success: true, ...result.right })
	}

	// EVM chains - use Li.Fi
	const result = await runEffectEither(
		Effect.gen(function* () {
			const tokenService = yield* TokenService
			const swapService = yield* SwapService

			// Resolve chains
			const sourceChain = from_chain || chain || 'ethereum'
			const destChain = to_chain || chain || 'ethereum'

			const sourceChainInfo = tokenService.resolveChain(sourceChain)
			const destChainInfo = tokenService.resolveChain(destChain)

			if (!sourceChainInfo) {
				return yield* Effect.fail(
					new ValidationError({
						message: `Unknown chain: ${sourceChain}`,
						fields: { chain: `Supported: ${Object.keys(CHAINS).join(', ')}, solana` },
					}),
				)
			}

			if (!destChainInfo) {
				return yield* Effect.fail(
					new ValidationError({
						message: `Unknown chain: ${destChain}`,
						fields: { chain: `Supported: ${Object.keys(CHAINS).join(', ')}, solana` },
					}),
				)
			}

			// Resolve tokens
			const fromTokenInfo = yield* tokenService.resolveToken(from_token, sourceChainInfo.id)
			if (!fromTokenInfo) {
				return yield* Effect.fail(
					new ValidationError({
						message: `Token not found: ${from_token} on ${sourceChainInfo.name}`,
					}),
				)
			}

			const toTokenInfo = yield* tokenService.resolveToken(to_token, destChainInfo.id)
			if (!toTokenInfo) {
				return yield* Effect.fail(
					new ValidationError({
						message: `Token not found: ${to_token} on ${destChainInfo.name}`,
					}),
				)
			}

			// Convert amount to wei/smallest unit
			const amountNum = parseFloat(amount)
			if (isNaN(amountNum) || amountNum <= 0) {
				return yield* Effect.fail(new ValidationError({ message: 'Invalid amount' }))
			}
			const fromAmountWei = BigInt(Math.floor(amountNum * 10 ** fromTokenInfo.decimals)).toString()

			const { fromAddress, toAddress } = resolveQuoteAddresses({
				fromIsSolana: sourceChainInfo.key === 'solana',
				toIsSolana: destChainInfo.key === 'solana',
				walletAddress: wallet_address,
				toWalletAddress: to_wallet_address,
				agentMetadata: (agent.metadata as Record<string, unknown> | null) ?? null,
			})

			// Build quote params
			const quoteParams: QuoteParams = {
				fromChain: sourceChainInfo.id,
				toChain: destChainInfo.id,
				fromToken: fromTokenInfo.address,
				toToken: toTokenInfo.address,
				fromAmount: fromAmountWei,
				fromAddress,
				toAddress,
				slippage: slippage || 0.03,
				order: 'RECOMMENDED',
				integrator: 'suwappu-agent',
				// Attribution for the counterfactual capture. This is what makes
				// the agent-vs-human split real — without it every captured
				// route is anonymous.
				agentId: agent.id,
				agent,
			}

			// Get quote from Li.Fi
			const quote = yield* swapService.getQuote(quoteParams).pipe(
				Effect.mapError((e) => {
					if (e instanceof ValidationError) return e
					return new ValidationError({ message: e.message })
				}),
			)

			// Cache the quote
			cacheAgentQuote(quote.quoteId, quote, agent.id, false, {
				fromDecimals: fromTokenInfo.decimals,
				toDecimals: toTokenInfo.decimals,
			})

			// Calculate human-readable amounts
			const fromAmountHuman = parseFloat(quote.fromAmount) / 10 ** fromTokenInfo.decimals
			const toAmountHuman = parseFloat(quote.toAmount) / 10 ** toTokenInfo.decimals
			const toAmountMinHuman = parseFloat(quote.toAmountMin) / 10 ** toTokenInfo.decimals

			return {
				quote_id: quote.quoteId,
				from_chain: sourceChainInfo.name,
				from_chain_id: sourceChainInfo.id,
				to_chain: destChainInfo.name,
				to_chain_id: destChainInfo.id,
				chain_type: 'evm',
				from_token: {
					symbol: fromTokenInfo.symbol,
					address: fromTokenInfo.address,
					decimals: fromTokenInfo.decimals,
				},
				to_token: {
					symbol: toTokenInfo.symbol,
					address: toTokenInfo.address,
					decimals: toTokenInfo.decimals,
				},
				amount_in: fromAmountHuman.toString(),
				amount_out: toAmountHuman.toFixed(6),
				amount_out_min: toAmountMinHuman.toFixed(6),
				exchange_rate: quote.exchangeRate,
				price_impact: `${quote.priceImpact}%`,
				estimated_gas_usd: `$${quote.estimatedGasUsd}`,
				bridge_fee_usd: `$${quote.bridgeFeeUsd}`,
				route: quote.route,
				slippage: `${(quote.slippage * 100).toFixed(1)}%`,
				estimated_time_seconds: quote.estimatedDuration,
				expires_in_seconds: 60,
				dex: 'Li.Fi',
				// Transaction data for execution
				transaction: wallet_address
					? {
							to: quote.transactionRequest.to,
							value: quote.transactionRequest.value,
							data: quote.transactionRequest.data,
							chain_id: quote.transactionRequest.chainId,
							gas_limit: quote.transactionRequest.gasLimit,
						}
					: undefined,
			}
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({
		success: true,
		...result.right,
	})
})

// Builds the "ready to sign" JSON response for a quote (shared by the normal
// quote_id path and the approval-resubmit path, which re-quotes fresh rather
// than reusing a (long-expired) cached quote).
async function buildSwapTxResponse(
	c: Context,
	agent: Agent,
	quote: JupiterQuote | SwapQuote,
	isSolana: boolean,
	walletAddress: string,
	quoteIdForDisplay: string,
) {
	if (isSolana) {
		const jq = quote as JupiterQuote
		const result = await runEffectEither(
			Effect.gen(function* () {
				const jupiterService = yield* JupiterService
				return yield* jupiterService
					.getSwapTransaction({ quote: jq, userPublicKey: walletAddress, wrapUnwrapSOL: true })
					.pipe(Effect.mapError((e) => new ValidationError({ message: e.message })))
			}),
		)

		if (Either.isLeft(result)) {
			return c.json(
				{
					success: false,
					error: 'Failed to get Solana transaction',
					error_code: 'UPSTREAM_ERROR',
					details: result.left.message,
				},
				400,
			)
		}

		const swapTx = result.right
		return c.json({
			success: true,
			status: 'ready',
			message: 'Solana transaction ready for signing',
			quote_id: quoteIdForDisplay,
			chain: 'solana',
			swap: {
				from_token: jq.inputMint,
				to_token: jq.outputMint,
				amount_in: jq.inAmount,
				expected_amount_out: jq.outAmount,
				minimum_amount_out: jq.otherAmountThreshold,
			},
			transaction: {
				type: 'solana',
				serialized_transaction: swapTx.swapTransaction,
				last_valid_block_height: swapTx.lastValidBlockHeight,
			},
			instructions: [
				'1. Deserialize the base64 transaction',
				'2. Sign with your Solana wallet',
				'3. Submit to Solana RPC (sendTransaction)',
				'4. Monitor signature for confirmation',
			],
			explorer: 'https://solscan.io/tx/',
		})
	}

	const evmQuote = quote as SwapQuote
	// Self-signed swaps: any wallet may receive UNSIGNED tx data — nothing moves
	// without that wallet's own key, and POST /quote already returns the same tx
	// for any wallet_address. Managed (server-signed) execution stays behind
	// POST /swap/execute's ownership + policy gates.
	//
	// The tx must have been built for THIS wallet as sender and recipient. A quote
	// requested without wallet_address is built for a placeholder
	// (0x...0001) and Li.Fi's recipient defaults to it — signing that would send
	// the swap output to an unrecoverable address.
	if (!isEvmAddress(walletAddress)) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'wallet_address must be a valid EVM address')
	}
	if (!quoteBoundToWallet(evmQuote, walletAddress)) {
		return agentError(
			c,
			400,
			'VALIDATION_ERROR',
			'This quote was not built for wallet_address; request a new quote with wallet_address set',
			{ hint: 'POST /v1/agent/quote with "wallet_address": "<your wallet>", then POST /v1/agent/swap with the new quote_id' },
		)
	}

	return c.json({
		success: true,
		status: 'ready',
		message: 'Transaction ready for signing',
		quote_id: quoteIdForDisplay,
		chain_type: 'evm',
		swap: {
			from_chain: evmQuote.fromChain,
			to_chain: evmQuote.toChain,
			from_token: evmQuote.fromToken.symbol,
			to_token: evmQuote.toToken.symbol,
			amount_in: evmQuote.fromAmount,
			expected_amount_out: evmQuote.toAmount,
			minimum_amount_out: evmQuote.toAmountMin,
		},
		transaction: {
			to: evmQuote.transactionRequest.to,
			from: walletAddress,
			value: evmQuote.transactionRequest.value,
			data: evmQuote.transactionRequest.data,
			chain_id: evmQuote.transactionRequest.chainId,
			gas_limit: evmQuote.transactionRequest.gasLimit,
			gas_price: evmQuote.transactionRequest.gasPrice,
		},
		instructions: [
			'1. Sign this transaction with your wallet',
			'2. Submit the signed transaction to the chain RPC',
			'3. Monitor the transaction hash for confirmation',
		],
		explorer_base_urls: {
			'1': 'https://etherscan.io/tx/',
			'10': 'https://optimistic.etherscan.io/tx/',
			'56': 'https://bscscan.com/tx/',
			'137': 'https://polygonscan.com/tx/',
			'42161': 'https://arbiscan.io/tx/',
			'8453': 'https://basescan.org/tx/',
			'43114': 'https://snowtrace.io/tx/',
		},
	})
}

/**
 * MONEY-PATH. Fail-CLOSED response for a policy/cap evaluation that ERRORED
 * (DB/aggregate failure) — distinct from "no policy configured", which
 * PolicyService.evaluate() returns as a normal `allow`. Previously callers
 * swallowed the error and let the swap proceed, so a broken cap query meant
 * caps silently never enforced. Logged at error level with a stable
 * `policy_gate_fail_closed` marker for alerting.
 */
function policyUnavailableResponse(
	c: Context,
	info: { orgId: string | null; agentId: string; stage: string; error: unknown },
): Response {
	const errorText = String(info.error)
	logger.error(
		{
			event: 'policy_gate_fail_closed',
			stage: info.stage,
			// The org is recorded on the audit row below, not here: it comes off
			// the API-key auth context and stays out of application logs.
			agentId: info.agentId,
			error: errorText,
		},
		'[policy] policy/cap evaluation errored — rejecting request (fail closed)',
	)
	writeAuditLog({
		userId: 0,
		orgId: info.orgId,
		agentId: info.agentId,
		eventType: 'policy.eval_error',
		details: { stage: info.stage, error: errorText, failClosed: true },
	})
	c.header('Retry-After', '5')
	return c.json(
		{
			success: false,
			status: 'error',
			code: 'POLICY_CHECK_UNAVAILABLE',
			retryable: true,
			error:
				'Spend-policy check is temporarily unavailable, so this request was not processed. No transaction was built or sent. Retry shortly.',
		},
		503,
	)
}

/**
 * MONEY-PATH. Per-transaction NATIVE-VALUE cap from the agent's own wallet
 * policies (see lib/agentWalletCap.ts for why this is enforced here and not by
 * Turnkey). Runs before anything is handed to the signer on POST /swap/execute
 * (the route that signs managed-wallet SWAPS; signing itself happens in
 * python-api). The value check covers managed SWAP execution only.
 * routes/predict.ts signs Polymarket EIP-712 orders via signRawPayload, which
 * move USDC and cannot be valued against a native cap, so that route refuses
 * orders outright while any cap exists (same lookup, fail closed). Scope: caps the native token value
 * (wei) of each swap transaction only — NOT ERC-20 amounts, not a time-window
 * limit, and the same agent key can delete the policy, so it guards runaway
 * logic, not a compromised key. Policies live on the EVM sub-org; if the agent
 * HAS a cap and the quote's native amount is not an EVM-style `value` (Solana,
 * Tron `call_value`, any non-EVM transactionRequest) the cap cannot be evaluated
 * and the request is refused (fail closed). With no cap, behaviour is unchanged.
 * Chains reaching managed execution: EVM (LI.FI quotes) and Solana (Jupiter);
 * Starknet is rejected at quote time.
 *
 * Returns a Response to send (403 POLICY_VIOLATION / 503 POLICY_CHECK_UNAVAILABLE)
 * or null to proceed. Runs on every call, including idempotent replays.
 */
async function enforceAgentNativeCap(
	c: Context,
	agent: Agent,
	agentIdentifier: string,
	orgId: string | null,
	quote: any,
	isSolana: boolean,
): Promise<Response | null> {
	const subOrgId = ((agent.metadata || {}) as Record<string, unknown>).wallet_sub_org_id as string | undefined
	if (!subOrgId) return null

	const looked = await lookupAgentNativeCap(subOrgId)
	if (Either.isLeft(looked)) {
		return policyUnavailableResponse(c, { orgId, agentId: agentIdentifier, stage: 'wallet_native_cap', error: looked.left })
	}
	const cap = looked.right

	if (cap.kind === 'none') return null

	let verdict: ReturnType<typeof checkNativeValue>
	const nv = isSolana ? ({ evm: false } as const) : evmNativeValue(quote?.transactionRequest)
	if (cap.kind === 'cap' && !nv.evm) {
		verdict = {
			ok: false,
			reason: 'unparseable_value',
			message:
				'The wallet native-value spending limit cannot be evaluated for this chain/transaction shape (non-EVM or no EVM value field), so the swap was blocked.',
		}
	} else {
		verdict = checkNativeValue(cap, nv.evm ? nv.value : undefined)
	}
	if (verdict.ok) return null
	writeAuditLog({
		userId: 0,
		orgId,
		agentId: agentIdentifier,
		eventType: 'policy.wallet_native_cap_blocked',
		details: { reason: verdict.reason },
	})
	return agentError(c, 403, 'POLICY_VIOLATION', verdict.message, {
		hint: 'Lower the swap amount. Applies to native-token value per transaction only.',
	})
}

/**
 * The quote-derived policy inputs both evaluations need (first submit and
 * approval resubmit). One helper so a rule can never bind on one path and be
 * skipped on the other.
 */
function quotePolicyInputs(
	quote: JupiterQuote | SwapQuote,
	isSolana: boolean,
): Pick<
	PolicyIntent,
	'toChain' | 'slippageBps' | 'gasUsd' | 'contractAddress' | 'destinationAddress'
> {
	if (isSolana) {
		// No contractAddress: allowedContracts is an EVM-only concept, so Solana
		// must read as "not applicable" (undefined), not "unresolved" (null).
		const { slippageBps } = quote as JupiterQuote
		return { slippageBps: Number.isFinite(slippageBps) ? slippageBps : null }
	}
	const q = quote as SwapQuote
	const sender = q._rawQuote?.action?.fromAddress
	const recipient = q._rawQuote?.action?.toAddress
	return {
		toChain: q.toChain == null ? null : String(q.toChain),
		// Quote slippage is a fraction (0.01 = 1%); policies hold bps.
		slippageBps: Number.isFinite(q.slippage) ? Math.round(q.slippage * 10_000) : null,
		gasUsd: parseFloat(q.estimatedGasUsd ?? '0') || 0,
		// The router/contract this trade would actually call. null (unresolved)
		// fails closed when an allowedContracts list is set.
		contractAddress: q.transactionRequest?.to ?? null,
		// A payout back to the sending wallet is not a third-party destination.
		// Read from the quote itself, never from a caller-supplied address.
		destinationAddress: recipient && recipient.toLowerCase() !== sender?.toLowerCase() ? recipient : null,
	}
}

/**
 * Institutional policy gate for a freshly fetched (never before submitted)
 * quote. Evaluates the trade intent against the org's policy rules + this
 * agent's spend profile + kill switches. On 'block' or 'require_approval' it
 * writes the audit trail and returns the Response the route should send
 * immediately; on 'allow' (or an org-less/un-orged request, or a policy-eval
 * infra error — fail open, logged) it returns null and the caller proceeds
 * to build the transaction.
 *
 * Shared by POST /swap (quote_id path), POST /execute (when it returns a
 * transaction) and POST /swap/execute (custodial sign+broadcast path) — all are
 * the SAME swap-execution action and MUST be gated identically. /swap/execute
 * forwarding straight to the internal signer with no gate here was the
 * money-path bypass this closes.
 * Exported so routes/mcp.ts's execute_swap tool can reuse the exact same gate
 * (including approval-request creation) instead of a parallel implementation
 * — it converts the returned Response into the MCP isError envelope.
 *
 * An allowed trade counts toward the rolling limits unless `countAllow` is false.
 * Only pass false when nothing can execute the trade without passing this gate again.
 */
export async function enforcePolicyGateForFreshQuote(
	c: Context,
	agentIdentifier: string,
	orgId: string | null,
	quote: JupiterQuote | SwapQuote,
	isSolana: boolean,
	walletAddress: string,
	{ countAllow = true }: { countAllow?: boolean } = {},
): Promise<Response | null> {
	// Every caller of this function is an agent-authenticated route, so
	// agentIdentifier is always present — but guard anyway rather than assume.
	// PolicyService.evaluate() only truly no-ops (fully unscoped 'allow', no
	// query at all) when BOTH organizationId and agentId are absent; a bare
	// agentId with no org still matches org-less per-agent policy rows
	// (policies.organization_id IS NULL AND agent_id = X) and kill switches
	// (global + agent scope), so it MUST still run the gate. Do not
	// short-circuit on `!orgId` here — that was the bug (per-agent grants
	// silently never enforced). What genuinely stays org-conditional is
	// further down: the require_approval branch's org-owner lookup (there's
	// no organizations row to look up without an orgId) — it falls back to
	// the agent's linked owner instead (see ApprovalService.create()).
	if (!agentIdentifier) return null

	let policyIntent: PolicyIntent
	if (isSolana) {
		const jq = quote as JupiterQuote
		const solanaValueUsd = await solanaMintUsdValue(jq.inputMint, jq.inAmount)
		policyIntent = {
			organizationId: orgId,
			agentId: agentIdentifier,
			chain: 'solana',
			fromToken: jq.inputMint ?? null,
			toToken: jq.outputMint ?? null,
			// Jupiter quotes carry no USD value, so the input leg is priced here.
			// Without a price, any policy with a USD limit blocks the trade; an
			// agent with no USD limit is unaffected.
			valueUsd: solanaValueUsd ?? 0,
			valueUnpriced: solanaValueUsd == null,
			...quotePolicyInputs(quote, true),
		}
	} else {
		const evmQuote = quote as SwapQuote
		const valueUsd = evmQuoteUsdValue(evmQuote.fromAmountUsd)
		if (valueUsd == null) {
			writeAuditLog({
				userId: 0,
				orgId,
				agentId: agentIdentifier,
				eventType: 'policy.unpriced_quote',
				details: { reason: 'fromAmountUsd missing on EVM quote' },
			})
			return c.json(
				{
					success: false,
					status: 'block',
					error:
						'Unable to price this trade in USD (fromAmountUsd missing from the quote) — refusing rather than silently bypassing USD-based policy caps.',
				},
				400,
			)
		}
		policyIntent = {
			organizationId: orgId,
			agentId: agentIdentifier,
			chain: String(evmQuote.fromChain),
			fromToken: evmQuote.fromToken?.address ?? null,
			toToken: evmQuote.toToken?.address ?? null,
			valueUsd,
			...quotePolicyInputs(quote, false),
		}
	}

	const verdict = await runEffectEither(
		Effect.gen(function* () {
			const policy = yield* PolicyService
			return yield* policy.evaluate(policyIntent, { countAllow })
		}),
	)

	// If the policy/cap evaluation itself errored, fail CLOSED (503, retryable).
	// "No policy configured" is NOT an error — evaluate() returns a normal allow.
	if (Either.isLeft(verdict)) {
		return policyUnavailableResponse(c, {
			orgId,
			agentId: agentIdentifier,
			stage: 'evaluate',
			error: verdict.left,
		})
	}

	// HACKATHON (Tokyo 2026 trust layer): Intercepta counterparty screening +
	// ENSv2 onchain agent-policy caps, merged into the institutional verdict.
	// Additive and flag-gated (HACKATHON_TRUST_LAYER, default off) — when
	// disabled this is one boolean check inside applyTrustLayerGates. Policy
	// stays the authority: the merge only ever escalates
	// allow → require_approval → block, never downgrades. A policy block above
	// skips this entirely (early return, unchanged). The existing downstream
	// handling (audit, require_approval → ApprovalService.create, block → 403)
	// applies uniformly to the merged verdict.
	const gatedVerdict = await applyTrustLayerGates(
		{ policyIntent, agentIdentifier, orgId },
		verdict.right,
	)

	if (gatedVerdict.decision === 'allow') return null

	const { decision, reason, matchedPolicyId, id: policyDecisionId } = gatedVerdict
	writeAuditLog({
		userId: 0,
		orgId,
		agentId: agentIdentifier,
		eventType: `policy.${decision}`,
		details: { reason, matchedPolicyId, chain: policyIntent.chain, valueUsd: policyIntent.valueUsd },
	})

	if (decision === 'require_approval') {
		// The approval record and its resubmit do not price Solana trades yet
		// (termsFromSolanaQuote hard-codes valueUsd=0), so an approved one could
		// not be counted against daily/session USD caps. Refuse it.
		if (isSolana) {
			writeAuditLog({
				userId: 0,
				orgId,
				agentId: agentIdentifier,
				eventType: 'approval.unsupported_chain',
				details: { chain: 'solana', reason },
			})
			return c.json(
				{
					success: false,
					status: 'block',
					error:
						'This trade requires org approval, but Solana approvals are not yet supported (the approval record carries no USD value) — blocking rather than silently bypassing USD caps.',
					reason: reason ?? null,
				},
				403,
			)
		}

		// Persist the RE-QUOTABLE economic terms (not quote_id — the 60s quote
		// cache TTL is far shorter than the approval window, and is per-process
		// so it wouldn't survive a multi-replica deploy either).
		const economicTerms = termsFromEvmQuote(quote as SwapQuote, walletAddress)
		if (!economicTerms) {
			// Defensive — evmQuoteUsdValue() already refused above for this case.
			return c.json({ success: false, error: 'Unable to price this trade in USD' }, 400)
		}

		const created = await runEffectEither(
			Effect.gen(function* () {
				const db = yield* requireDb
				// Org-owner lookup is genuinely org-conditional — there's no
				// organizations row to resolve for an org-less agent. In that case
				// leave userId null; ApprovalService.create() falls back to the
				// agent's own linked owner (agents.owner_user_id) so the request is
				// still approvable by a real human.
				let orgOwnerId: number | null = null
				if (orgId) {
					const orgOwnerRows = yield* Effect.tryPromise({
						try: () =>
							db
								.select({ ownerId: organizations.ownerId })
								.from(organizations)
								.where(eq(organizations.id, orgId))
								.limit(1),
						catch: (e) => (e instanceof Error ? e : new Error(String(e))),
					})
					if (orgOwnerRows.length === 0) {
						// Org context is set but the owner lookup found no row —
						// fail closed rather than falling through to
						// ApprovalService.create()'s org-less fallback, which would
						// let this org-scoped approval resolve to the agent's own
						// personally-linked human (who may have no relationship to
						// this org at all).
						return yield* Effect.fail(
							new ValidationError({
								message: 'Unable to resolve an approver for this organization',
							}),
						)
					}
					orgOwnerId = orgOwnerRows[0]?.ownerId ?? null
				}
				const approvals = yield* ApprovalService
				return yield* approvals.create({
					agentId: agentIdentifier,
					organizationId: orgId,
					userId: orgOwnerId,
					actionType: 'swap_execute',
					payload: economicTerms,
					policyDecisionId: policyDecisionId ?? null,
					reason: reason ?? null,
				})
			}),
		)

		if (Either.isLeft(created)) {
			writeAuditLog({
				userId: 0,
				orgId,
				agentId: agentIdentifier,
				eventType: 'approval.create_failed',
				details: { error: String(created.left) },
			})
			return c.json({ success: false, error: 'Failed to create approval request' }, 500)
		}

		writeAuditLog({
			userId: 0,
			orgId,
			agentId: agentIdentifier,
			eventType: 'approval.created',
			details: { approvalId: created.right.id, reason, policyDecisionId },
		})

		return c.json(
			{
				success: false,
				status: 'pending',
				error: 'Transaction requires approval under org policy',
				reason: reason ?? null,
				approval_id: created.right.id,
				expires_at: created.right.expiresAt.toISOString(),
				hint: 'Poll GET /v1/agent/approvals/:id until status is "approved", then call POST /v1/agent/swap or POST /v1/agent/swap/execute with approval_id set (quote_id not required — the trade is re-quoted server-side).',
			},
			202,
		)
	}

	// decision === 'block'
	return c.json(
		{
			success: false,
			status: decision,
			error: 'Transaction blocked by org policy',
			error_code: 'POLICY_VIOLATION',
			reason: reason ?? null,
		},
		403,
	)
}

/** A cap-accounting reservation made by resolveApprovalResubmit(). `created`
 * distinguishes a row THIS call actually inserted from one it merely found
 * already reserved (e.g. a retried resubmit hitting the partial unique
 * index) — only the former may ever be released. */
export type ApprovalReserve = { id: number; approvalId: string; created: boolean } | null

/** Release a cap-accounting reservation made by resolveApprovalResubmit()
 * when the build that followed it failed — see PolicyService.releaseApprovalAllowance.
 * No-ops when `created` is false: releasing a reservation this call didn't
 * create could delete a concurrent winner's row for a trade that DID
 * execute (see PolicyService.reserveApprovalAllowance's `created` doc). */
async function releaseApprovalReserve(reserve: ApprovalReserve): Promise<void> {
	if (reserve == null || !reserve.created) return
	await runEffectEither(
		Effect.gen(function* () {
			const policy = yield* PolicyService
			yield* policy.releaseApprovalAllowance(reserve.id, reserve.approvalId)
		}),
	)
}

/**
 * Resubmission of a previously deferred (require_approval) execute call. The
 * agent polled GET /v1/agent/approvals/:id until status flipped to
 * 'approved', then re-submits with approval_id set (quote_id is NOT required —
 * the original cached quote is long expired by the time a human approves).
 * Re-quotes server-side from the approval's stored economic terms, validates
 * the fresh terms match (same chain/tokens/amount_in/wallet) and the fresh
 * amount_out_min is >= the approved minimum (never a worse price), THEN
 * re-runs PolicyService.evaluate() — a valid approval only satisfies a
 * require_approval verdict; a block (incl. kill switches) still 403s.
 *
 * Shared by POST /swap and POST /swap/execute — the caller is responsible for
 * actually building the transaction (unsigned tx vs. custodial sign+broadcast)
 * and MUST call releaseApprovalReserve(reserve) if that build fails.
 */
async function resolveApprovalResubmit(
	c: Context,
	agent: Agent,
	agentIdentifier: string,
	orgId: string | null,
	approvalId: string,
	walletAddress: string,
): Promise<
	| { kind: 'response'; response: Response }
	| {
			kind: 'ready'
			freshQuote: JupiterQuote | SwapQuote
			isSolana: boolean
			decidedBy: number | null
			decidedAt: Date | null
			payload: unknown
			reserve: ApprovalReserve
	  }
> {
	const loaded = await runEffectEither(
		Effect.gen(function* () {
			const approvals = yield* ApprovalService
			return yield* approvals.getForAgent(approvalId, agentIdentifier)
		}),
	)
	if (Either.isLeft(loaded)) {
		const { status, body: errBody } = mapErrorToResponse(loaded.left)
		return { kind: 'response', response: c.json({ success: false, ...errBody }, status) }
	}
	const approvalRow = loaded.right
	if (approvalRow.status !== 'approved') {
		return {
			kind: 'response',
			response: c.json(
				{
					success: false,
					error: `Approval request is '${approvalRow.status}', not 'approved'`,
					status: approvalRow.status,
				},
				approvalRow.status === 'pending' ? 202 : 400,
			),
		}
	}

	const storedTerms = approvalRow.payload as unknown as EconomicTerms

	// Re-quote server-side from the stored terms — NEVER trust a client-supplied quote here.
	const requoted = await runEffectEither(
		Effect.gen(function* () {
			if (storedTerms.isSolana) {
				const jupiterService = yield* JupiterService
				const quote = yield* jupiterService
					.getQuote({
						inputMint: storedTerms.fromToken,
						outputMint: storedTerms.toToken,
						amount: storedTerms.amountIn,
						slippageBps: storedTerms.slippageBps ?? 300,
						agent,
					})
					.pipe(
						Effect.mapError((e) => (e instanceof ValidationError ? e : new ValidationError({ message: e.message }))),
					)
				return { quote, isSolana: true as const }
			}
			const swapService = yield* SwapService
			const quote = yield* swapService
				.getQuote({
					fromChain: storedTerms.fromChain,
					toChain: storedTerms.toChain,
					fromToken: storedTerms.fromToken,
					toToken: storedTerms.toToken,
					fromAmount: storedTerms.amountIn,
					fromAddress: storedTerms.walletAddress,
					slippage: storedTerms.slippage ?? 0.03,
					order: 'RECOMMENDED',
					integrator: 'suwappu-agent',
					agent,
				})
				.pipe(
					Effect.mapError((e) => (e instanceof ValidationError ? e : new ValidationError({ message: e.message }))),
				)
			return { quote, isSolana: false as const }
		}),
	)

	if (Either.isLeft(requoted)) {
		writeAuditLog({
			userId: 0,
			orgId,
			agentId: agentIdentifier,
			eventType: 'approval.requote_failed',
			details: { approvalId, error: requoted.left.message },
		})
		return {
			kind: 'response',
			response: c.json(
				{ success: false, error: 'Failed to re-quote approved trade', details: requoted.left.message },
				400,
			),
		}
	}

	const { quote: freshQuote, isSolana } = requoted.right
	const freshTerms = isSolana
		? termsFromSolanaQuote(freshQuote as JupiterQuote, walletAddress)
		: termsFromEvmQuote(freshQuote as SwapQuote, walletAddress)

	if (!freshTerms) {
		// EVM re-quote can't be priced — refuse rather than validate/consume
		// against a $0 valueUsd (mirrors the Solana refusal elsewhere in this flow).
		writeAuditLog({
			userId: 0,
			orgId,
			agentId: agentIdentifier,
			eventType: 'approval.unpriced_quote',
			details: { approvalId },
		})
		return {
			kind: 'response',
			response: c.json(
				{
					success: false,
					error:
						'Unable to price the re-quoted trade in USD (fromAmountUsd missing) — refusing rather than bypassing USD caps',
				},
				400,
			),
		}
	}

	const validated = await runEffectEither(
		Effect.gen(function* () {
			const approvals = yield* ApprovalService
			return yield* approvals.validateForExecution(approvalId, agentIdentifier, orgId, freshTerms)
		}),
	)

	if (Either.isLeft(validated)) {
		const { status, body: errBody } = mapErrorToResponse(validated.left)
		writeAuditLog({
			userId: 0,
			orgId,
			agentId: agentIdentifier,
			eventType: 'approval.validation_failed',
			details: { approvalId, error: errBody.message ?? errBody.error },
		})
		return { kind: 'response', response: c.json({ success: false, ...errBody }, status) }
	}

	// Always re-run the policy gate (kill switches / block rules still apply).
	// A valid, price-checked approval only satisfies a 'require_approval'
	// verdict — 'block' still 403s even with an approved approval_id.
	// Org-less agents are gated too (per-agent policy rows), matching the first
	// evaluation in enforcePolicyGateForFreshQuote — skip only when there is
	// neither an org nor an agent identity.
	let reserve: ApprovalReserve = null
	if (orgId || agentIdentifier) {
		const policyIntent: PolicyIntent = {
			organizationId: orgId,
			agentId: agentIdentifier,
			chain: freshTerms.fromChain,
			fromToken: freshTerms.fromToken,
			toToken: freshTerms.toToken,
			valueUsd: freshTerms.valueUsd,
			// termsFromSolanaQuote carries no USD value, so USD limits must fail closed.
			valueUnpriced: isSolana,
			...quotePolicyInputs(freshQuote, isSolana),
		}
		const verdict = await runEffectEither(
			Effect.gen(function* () {
				const policy = yield* PolicyService
				return yield* policy.evaluate(policyIntent)
			}),
		)

		// Fail CLOSED if the policy/cap evaluation errored: previously a Left fell
		// through, skipping both the block check and the cap reservation, so an
		// approved resubmit executed with no cap accounting.
		if (Either.isLeft(verdict)) {
			return {
				kind: 'response',
				response: policyUnavailableResponse(c, {
					orgId,
					agentId: agentIdentifier,
					stage: 'approval_resubmit_evaluate',
					error: verdict.left,
				}),
			}
		}

		if (Either.isRight(verdict) && verdict.right.decision === 'block') {
			writeAuditLog({
				userId: 0,
				orgId,
				agentId: agentIdentifier,
				eventType: 'approval.blocked_on_resubmit',
				details: { approvalId, reason: verdict.right.reason },
			})
			return {
				kind: 'response',
				response: c.json(
					{
						success: false,
						status: 'block',
						error: 'Transaction blocked by org policy',
						reason: verdict.right.reason ?? null,
					},
					403,
				),
			}
		}

		if (Either.isRight(verdict) && verdict.right.decision === 'require_approval') {
			// Reserve the cap-accounting 'allow' row NOW — atomically with the cap
			// read, inside PolicyService.reserveApprovalAllowance's transaction —
			// BEFORE the caller builds/broadcasts the transaction. This closes the
			// TOCTOU where two concurrent approved resubmits both read the
			// pre-insert cap sum and jointly exceed it. The caller MUST release
			// this reservation if the build subsequently fails.
			const reserved = await runEffectEither(
				Effect.gen(function* () {
					const policy = yield* PolicyService
					return yield* policy.reserveApprovalAllowance(policyIntent, approvalId)
				}),
			)

			if (Either.isLeft(reserved)) {
				writeAuditLog({
					userId: 0,
					orgId,
					agentId: agentIdentifier,
					eventType: 'approval.reserve_failed',
					details: { approvalId, error: String(reserved.left) },
				})
				return {
					kind: 'response',
					response: policyUnavailableResponse(c, {
						orgId,
						agentId: agentIdentifier,
						stage: 'approval_reserve',
						error: reserved.left,
					}),
				}
			}

			if ('blocked' in reserved.right) {
				writeAuditLog({
					userId: 0,
					orgId,
					agentId: agentIdentifier,
					eventType: 'approval.blocked_on_resubmit',
					details: { approvalId, reason: reserved.right.reason },
				})
				return {
					kind: 'response',
					response: c.json(
						{
							success: false,
							status: 'block',
							error: 'Transaction blocked by org policy',
							reason: reserved.right.reason,
						},
						403,
					),
				}
			}

			// Another request is already executing this approval and owns the cap
			// row. Continuing would let it finish first, then lose its row when the
			// slower request fails and releases: a real spend no cap would count.
			// So only the request that made the reservation may go on. If that one
			// died without releasing, the approval stays refused; ask for a new one.
			if (!reserved.right.created) {
				writeAuditLog({
					userId: 0,
					orgId,
					agentId: agentIdentifier,
					eventType: 'approval.already_executing',
					details: { approvalId },
				})
				return {
					kind: 'response',
					response: c.json({ success: false, error: 'Approval is already being executed' }, 409),
				}
			}

			reserve = { id: reserved.right.id, approvalId, created: true }
		}
	}

	return {
		kind: 'ready',
		freshQuote,
		isSolana,
		decidedBy: approvalRow.decidedBy,
		decidedAt: approvalRow.decidedAt,
		payload: approvalRow.payload,
		reserve,
	}
}

// POST /v1/agent/swap - Execute a swap (returns unsigned transaction)
agentRoutes.post('/swap', async (c) => {
	const agent = c.get('agent')
	const agentIdentifier = agentIdentifierOf(agent)
	const apiKeyCtx = c.get('apiKeyAuth') as { orgId: string } | undefined

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	const parsed = SwapRequestSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{
				success: false,
				error: 'Validation error',
				error_code: 'VALIDATION_ERROR',
				fields: formatZodErrors(parsed.error),
			},
			400,
		)
	}

	const { quote_id, wallet_address, approval_id } = parsed.data

	// Track swap attempt
	await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			yield* agentService.incrementAgentStats(agent.id, 'swap')
		}),
	)

	// --- Resubmission of a previously deferred (require_approval) execute call ---
	// The agent polled GET /v1/agent/approvals/:id until status flipped to
	// 'approved', then re-submits with approval_id set (quote_id is NOT required —
	// the original cached quote is long expired by the time a human approves).
	// We re-quote server-side from the approval's stored economic terms, validate
	// the fresh terms match (same chain/tokens/amount_in/wallet) and the fresh
	// amount_out_min is >= the approved minimum (never a worse price), THEN
	// re-run PolicyService.evaluate() — a valid approval only satisfies a
	// require_approval verdict; a block (incl. kill switches) still 403s.
	if (approval_id) {
		const orgId = apiKeyCtx?.orgId ?? agent.organizationId ?? null

		const outcome = await resolveApprovalResubmit(c, agent, agentIdentifier, orgId, approval_id, wallet_address)
		if (outcome.kind === 'response') return outcome.response

		const { freshQuote, isSolana, decidedBy, decidedAt, payload, reserve } = outcome

		// Build the transaction. Only flip the approval to 'consumed' AFTER a
		// successful build — a Jupiter/RPC failure here must not burn the
		// single-use approval for nothing.
		const response = await buildSwapTxResponse(c, agent, freshQuote, isSolana, wallet_address, approval_id)

		if (response.status >= 400) {
			writeAuditLog({
				userId: 0,
				orgId,
				agentId: agentIdentifier,
				eventType: 'approval.execution_failed',
				details: { approvalId: approval_id, httpStatus: response.status },
			})
			await releaseApprovalReserve(reserve)
			return response
		}

		const finalized = await runEffectEither(
			Effect.gen(function* () {
				const approvals = yield* ApprovalService
				return yield* approvals.finalizeConsume(approval_id)
			}),
		)

		if (Either.isLeft(finalized)) {
			// Build succeeded but the single-use flip lost a race (e.g. a duplicate
			// concurrent resubmit consumed it first). Surface as a conflict rather
			// than silently returning a tx tied to an already-consumed approval.
			writeAuditLog({
				userId: 0,
				orgId,
				agentId: agentIdentifier,
				eventType: 'approval.consume_race_lost',
				details: { approvalId: approval_id },
			})
			await releaseApprovalReserve(reserve)
			return c.json({ success: false, error: 'Approval was already consumed by a concurrent request' }, 409)
		}

		writeAuditLog({
			userId: 0,
			orgId,
			agentId: agentIdentifier,
			eventType: 'approval.consumed',
			details: {
				approvalId: approval_id,
				approvedBy: decidedBy,
				approvedAt: decidedAt,
				payload,
			},
		})

		return response
	}

	// If quote_id provided, use cached quote
	if (quote_id) {
		// getCachedQuote returns null once the TTL has elapsed (expiry handled by the
		// shared TTLCache). Reject a missing/expired quote OR one created by a different
		// agent — same generic message so an attacker can't tell "no quote" from "not
		// your quote" (cross-agent quote hijacking).
		const cached = getCachedQuote(quote_id)
		if (!cached || cached.agentId !== agent.id) {
			return c.json(
				{
					success: false,
					error: 'Quote expired or not found',
					error_code: 'QUOTE_NOT_FOUND',
					hint: 'Request a new quote using POST /v1/agent/quote',
				},
				400,
			)
		}

		const quote = cached.quote

		// --- Institutional policy gate ---
		// Evaluate the trade intent against the org's policy rules + this agent's
		// spend profile + kill switches BEFORE returning a signable tx. Org context
		// comes from the API key when one is used, else from the agent's own org link
		// (agents.organizationId, as in MCP execute_swap); an agent with neither is
		// checked against its own org-less policy rows only.
		// Enforcement is hard for Suwappu-issued-key / custodial flows; advisory for
		// a self-signing EOA that could bypass this API entirely. Shared with
		// POST /swap/execute — see enforcePolicyGateForFreshQuote.
		const gateResponse = await enforcePolicyGateForFreshQuote(
			c,
			agentIdentifier,
			apiKeyCtx?.orgId ?? agent.organizationId ?? null,
			quote,
			!!cached.isSolana,
			wallet_address,
		)
		if (gateResponse) return gateResponse

		return buildSwapTxResponse(c, agent, quote, !!cached.isSolana, wallet_address, quote_id)
	}

	// No quote_id - need to get a fresh quote first
	return agentError(c, 400, 'VALIDATION_ERROR', 'quote_id required', {
		hint: 'First get a quote using POST /v1/agent/quote, then pass the quote_id here',
		example: {
			step_1: 'POST /v1/agent/quote with {from_token, to_token, amount, chain, wallet_address}',
			step_2: 'POST /v1/agent/swap with {quote_id, wallet_address}',
		},
	})
})

// POST /v1/agent/swap/simulate - Tenderly-style dry run: fetch/reuse a quote and
// report balance/allowance/gas/revert checks WITHOUT signing, broadcasting, or
// persisting anything. Zero funds move. MONEY-PATH: reads live balances/quotes
// and sits next to execution paths (/swap, /swap/execute) — reviewed accordingly.
agentRoutes.post('/swap/simulate', async (c) => {
	const agent = c.get('agent')

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return c.json({ success: false, error: 'Invalid JSON body' }, 400)
	}

	const parsed = SimulateSwapSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{
				success: false,
				error: 'Validation error',
				fields: formatZodErrors(parsed.error),
				hint: 'Provide quote_id, or from_token + to_token + amount (+ optional chain, wallet_address).',
			},
			400,
		)
	}

	const { quote_id, from_token, to_token, amount, chain, from_chain, to_chain, wallet_address, slippage } =
		parsed.data

	// Track request (read-only — no swap-attempt counter bump, this never executes)
	await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			yield* agentService.incrementAgentStats(agent.id, 'request')
		}),
	)

	// --- Case 1: simulate a previously fetched quote ---
	if (quote_id) {
		const cached = getCachedQuote(quote_id)
		// Same generic message for missing vs. cross-agent quote — avoids leaking
		// which quote_ids exist (mirrors /swap and /swap/execute).
		if (!cached || cached.agentId !== agent.id) {
			return c.json(
				{
					success: false,
					error: 'Quote expired or not found',
					hint: 'Request a new quote using POST /v1/agent/quote, or pass from_token/to_token/amount to fetch and simulate in one call',
				},
				400,
			)
		}

		if (cached.isSolana) {
			const quote = cached.quote as JupiterQuote
			const report = await buildSolanaSimulationReport({
				quoteId: quote_id,
				fromAddress: wallet_address,
				inputMint: quote.inputMint,
				outputMint: quote.outputMint,
				fromAmount: quote.inAmount,
				toAmount: quote.outAmount,
				toAmountMin: quote.otherAmountThreshold,
				priceImpactPct: quote.priceImpactPct ? parseFloat(quote.priceImpactPct) : null,
				platformFeeAmount: quote.platformFee?.amount,
			})
			return c.json(report)
		}

		const quote = cached.quote as SwapQuote
		const report = await buildEvmSimulationReport({
			quoteId: quote_id,
			fromAddress: wallet_address,
			fromTokenSymbol: quote.fromToken.symbol,
			fromTokenAddress: quote.fromToken.address,
			toTokenSymbol: quote.toToken.symbol,
			chainId: quote.transactionRequest.chainId,
			fromAmount: quote.fromAmount,
			toAmount: quote.toAmount,
			toAmountMin: quote.toAmountMin,
			toAmountUsd: quote.toAmountUsd,
			priceImpactPct: Number.isFinite(parseFloat(quote.priceImpact)) ? parseFloat(quote.priceImpact) : null,
			approvalAddress: quote._rawQuote?.estimate?.approvalAddress,
			gasEstimateUsd: quote.estimatedGasUsd,
			bridgeFeeUsd: quote.bridgeFeeUsd,
			tx: wallet_address
				? {
						to: quote.transactionRequest.to,
						data: quote.transactionRequest.data,
						value: quote.transactionRequest.value,
						from: wallet_address,
					}
				: undefined,
		})
		return c.json(report)
	}

	// --- Case 2: no quote_id — fetch a fresh quote, then simulate it ---
	if (!from_token || !to_token || !amount) {
		return c.json(
			{ success: false, error: 'quote_id is required, or from_token + to_token + amount' },
			400,
		)
	}

	const chainKey = from_chain || chain || 'ethereum'

	if (isStarknet(chainKey) || (to_chain && isStarknet(to_chain))) {
		return c.json(
			{ success: false, error: 'Starknet transactions are handled by the bot backend' },
			400,
		)
	}

	// Mirror the /quote routing: solana->solana simulates via Jupiter, every
	// other combination (including EVM<->Solana) via Li.Fi. Routing on the
	// source chain alone would silently simulate the wrong leg.
	if (classifyQuoteRoute(chainKey, to_chain) === 'jupiter') {
		const result = await runEffectEither(
			Effect.gen(function* () {
				const jupiterService = yield* JupiterService

				const fromTokenInfo = jupiterService.resolveToken(from_token)
				if (!fromTokenInfo) {
					return yield* Effect.fail(
						new ValidationError({ message: `Token not found on Solana: ${from_token}` }),
					)
				}
				const toTokenInfo = jupiterService.resolveToken(to_token)
				if (!toTokenInfo) {
					return yield* Effect.fail(
						new ValidationError({ message: `Token not found on Solana: ${to_token}` }),
					)
				}

				const amountNum = parseFloat(amount)
				if (isNaN(amountNum) || amountNum <= 0) {
					return yield* Effect.fail(new ValidationError({ message: 'Invalid amount' }))
				}
				const fromAmountLamports = BigInt(
					Math.floor(amountNum * 10 ** fromTokenInfo.decimals),
				).toString()

				const quote = yield* jupiterService
					.getQuote({
						inputMint: fromTokenInfo.address,
						outputMint: toTokenInfo.address,
						amount: fromAmountLamports,
						slippageBps: slippage ? Math.floor(slippage * 10000) : 300,
						agent,
					})
					.pipe(
						Effect.mapError((e) => (e instanceof ValidationError ? e : new ValidationError({ message: e.message }))),
					)

				const quoteId = `jupiter_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
				cacheAgentQuote(quoteId, quote, agent.id, true, {
					fromDecimals: fromTokenInfo.decimals,
					toDecimals: toTokenInfo.decimals,
				})

				return { quoteId, quote }
			}),
		)

		if (Either.isLeft(result)) {
			const { status, body } = mapErrorToResponse(result.left)
			return c.json(body, status)
		}

		const { quoteId, quote } = result.right
		const report = await buildSolanaSimulationReport({
			quoteId,
			fromAddress: wallet_address,
			inputMint: quote.inputMint,
			outputMint: quote.outputMint,
			fromAmount: quote.inAmount,
			toAmount: quote.outAmount,
			toAmountMin: quote.otherAmountThreshold,
			priceImpactPct: quote.priceImpactPct ? parseFloat(quote.priceImpactPct) : null,
			platformFeeAmount: quote.platformFee?.amount,
		})
		return c.json(report)
	}

	// EVM chains - use Li.Fi (same routing as POST /quote)
	const result = await runEffectEither(
		Effect.gen(function* () {
			const tokenService = yield* TokenService
			const swapService = yield* SwapService

			const sourceChain = from_chain || chain || 'ethereum'
			const destChain = to_chain || chain || 'ethereum'

			const sourceChainInfo = tokenService.resolveChain(sourceChain)
			const destChainInfo = tokenService.resolveChain(destChain)

			if (!sourceChainInfo) {
				return yield* Effect.fail(new ValidationError({ message: `Unknown chain: ${sourceChain}` }))
			}
			if (!destChainInfo) {
				return yield* Effect.fail(new ValidationError({ message: `Unknown chain: ${destChain}` }))
			}

			const fromTokenInfo = yield* tokenService.resolveToken(from_token, sourceChainInfo.id)
			if (!fromTokenInfo) {
				return yield* Effect.fail(
					new ValidationError({ message: `Token not found: ${from_token} on ${sourceChainInfo.name}` }),
				)
			}
			const toTokenInfo = yield* tokenService.resolveToken(to_token, destChainInfo.id)
			if (!toTokenInfo) {
				return yield* Effect.fail(
					new ValidationError({ message: `Token not found: ${to_token} on ${destChainInfo.name}` }),
				)
			}

			const amountNum = parseFloat(amount)
			if (isNaN(amountNum) || amountNum <= 0) {
				return yield* Effect.fail(new ValidationError({ message: 'Invalid amount' }))
			}
			const fromAmountWei = BigInt(Math.floor(amountNum * 10 ** fromTokenInfo.decimals)).toString()

			// A placeholder sender when none is given keeps Li.Fi routing working (as
			// /quote does); the simulation checks below only run against a REAL
			// fromAddress (wallet_address), never the placeholder.
			const { fromAddress, toAddress } = resolveQuoteAddresses({
				fromIsSolana: sourceChainInfo.key === 'solana',
				toIsSolana: destChainInfo.key === 'solana',
				walletAddress: wallet_address,
				toWalletAddress: undefined,
				agentMetadata: (agent.metadata as Record<string, unknown> | null) ?? null,
			})

			const quoteParams: QuoteParams = {
				fromChain: sourceChainInfo.id,
				toChain: destChainInfo.id,
				fromToken: fromTokenInfo.address,
				toToken: toTokenInfo.address,
				fromAmount: fromAmountWei,
				fromAddress,
				toAddress,
				slippage: slippage || 0.03,
				order: 'RECOMMENDED',
				integrator: 'suwappu-agent',
				agent,
			}

			const quote = yield* swapService.getQuote(quoteParams).pipe(
				Effect.mapError((e) => (e instanceof ValidationError ? e : new ValidationError({ message: e.message }))),
			)

			cacheAgentQuote(quote.quoteId, quote, agent.id, false, {
				fromDecimals: fromTokenInfo.decimals,
				toDecimals: toTokenInfo.decimals,
			})

			return quote
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	const quote = result.right
	const report = await buildEvmSimulationReport({
		quoteId: quote.quoteId,
		fromAddress: wallet_address,
		fromTokenSymbol: quote.fromToken.symbol,
		fromTokenAddress: quote.fromToken.address,
		toTokenSymbol: quote.toToken.symbol,
		chainId: quote.transactionRequest.chainId,
		fromAmount: quote.fromAmount,
		toAmount: quote.toAmount,
		toAmountMin: quote.toAmountMin,
		toAmountUsd: quote.toAmountUsd,
		priceImpactPct: Number.isFinite(parseFloat(quote.priceImpact)) ? parseFloat(quote.priceImpact) : null,
		approvalAddress: quote._rawQuote?.estimate?.approvalAddress,
		gasEstimateUsd: quote.estimatedGasUsd,
		bridgeFeeUsd: quote.bridgeFeeUsd,
		tx: wallet_address
			? {
					to: quote.transactionRequest.to,
					data: quote.transactionRequest.data,
					value: quote.transactionRequest.value,
					from: wallet_address,
				}
			: undefined,
	})
	return c.json(report)
})

// POST /v1/agent/execute - Natural language command execution
agentRoutes.post('/execute', async (c) => {
	const agent = c.get('agent')

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	const parsed = ExecuteCommandSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{
				success: false,
				error: 'Validation error',
				error_code: 'VALIDATION_ERROR',
				fields: formatZodErrors(parsed.error),
				hint: 'Example: {"command": "swap 0.5 ETH to USDC on Base", "wallet_address": "0x..."}',
			},
			400,
		)
	}

	const { command, wallet_address } = parsed.data

	// AEGIS observe-mode scan (Phase 3, docs/plans/aegis-fork-extend.md). Log-only —
	// never blocks /execute and never alters the response below. onVerdict feeds
	// AgentTrustService as a fire-and-forget write (RECORD-ONLY — see
	// services/AgentTrustService.ts; nothing here gates or denies on it, and a
	// trust-write failure can never affect this response since recordVerdict is
	// itself fail-open and this call isn't awaited).
	scanForThreatsObserveOnly(command, { source: 'agent_execute', agentId: agent.id }, undefined, (isThreat) => {
		// Only threats hit the DB — a clean verdict is the common case and its
		// recordVerdict would be a no-op UPDATE (row absent, or recovery interval
		// not elapsed), so gating here keeps the hot path free of a per-request
		// write. Clean-path recovery is deferred to a future periodic job.
		if (!isThreat) return
		runEffectEither(
			Effect.gen(function* () {
				const trustService = yield* AgentTrustService
				yield* trustService.recordVerdict(agent.id, true)
			}),
		)
	})

	// If a wallet_address is supplied it must be the agent's own managed EVM wallet —
	// otherwise a natural-language command could carry a victim's address as the swap
	// sender (C17).
	if (wallet_address && !checkEvmWalletOwnership(agent, wallet_address)) {
		return c.json({ success: false, error: 'wallet_address is not your managed wallet', error_code: 'POLICY_VIOLATION' }, 403)
	}

	// Track request
	await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			yield* agentService.incrementAgentStats(agent.id, 'request')
		}),
	)

	const lowerCommand = command.toLowerCase()

	// Parse swap command
	const swapMatch = lowerCommand.match(
		/swap\s+([\d.]+)\s+(\w+)\s+(?:to|for)\s+(\w+)(?:\s+on\s+(\w+))?/,
	)

	if (swapMatch) {
		const [, amount, fromToken, toToken, chain] = swapMatch

		if (!amount || !fromToken || !toToken) {
			return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid swap command format')
		}

		// Get a quote
		const result = await runEffectEither(
			Effect.gen(function* () {
				const tokenService = yield* TokenService
				const swapService = yield* SwapService

				const chainKey = chain || 'ethereum'
				const chainInfo = tokenService.resolveChain(chainKey)

				if (!chainInfo) {
					return yield* Effect.fail(
						new ValidationError({
							message: `Unknown chain: ${chainKey}`,
						}),
					)
				}

				const fromTokenInfo = yield* tokenService.resolveToken(fromToken, chainInfo.id)
				if (!fromTokenInfo) {
					return yield* Effect.fail(
						new ValidationError({
							message: `Token not found: ${fromToken}`,
						}),
					)
				}

				const toTokenInfo = yield* tokenService.resolveToken(toToken, chainInfo.id)
				if (!toTokenInfo) {
					return yield* Effect.fail(
						new ValidationError({
							message: `Token not found: ${toToken}`,
						}),
					)
				}

				const amountNum = parseFloat(amount)
				const fromAmountWei = BigInt(
					Math.floor(amountNum * 10 ** fromTokenInfo.decimals),
				).toString()
				const fromAddress = wallet_address || '0x0000000000000000000000000000000000000001'

				const quote = yield* swapService
					.getQuote({
						fromChain: chainInfo.id,
						toChain: chainInfo.id,
						fromToken: fromTokenInfo.address,
						toToken: toTokenInfo.address,
						fromAmount: fromAmountWei,
						fromAddress,
						slippage: 0.03,
						integrator: 'suwappu-agent',
						agent,
					} as QuoteParams)
					.pipe(Effect.mapError((e) => new ValidationError({ message: e.message })))

				// Cache quote
				cacheAgentQuote(quote.quoteId, quote, agent.id, false, {
					fromDecimals: fromTokenInfo.decimals,
					toDecimals: toTokenInfo.decimals,
				})

				const toAmountHuman = parseFloat(quote.toAmount) / 10 ** toTokenInfo.decimals

				const response = {
					quote_id: quote.quoteId,
					from_token: fromTokenInfo.symbol,
					to_token: toTokenInfo.symbol,
					amount_in: amount,
					amount_out: toAmountHuman.toFixed(6),
					chain: chainInfo.name,
					chain_id: chainInfo.id,
					exchange_rate: quote.exchangeRate,
					gas_usd: quote.estimatedGasUsd,
					route: quote.route,
					has_transaction: !!wallet_address,
					transaction: wallet_address
						? {
								to: quote.transactionRequest.to,
								value: quote.transactionRequest.value,
								data: quote.transactionRequest.data,
								chain_id: quote.transactionRequest.chainId,
							}
						: undefined,
				}
				return { quote, response }
			}),
		)

		// Track swap attempt
		await runEffectEither(
			Effect.gen(function* () {
				const agentService = yield* AgentService
				yield* agentService.incrementAgentStats(agent.id, 'swap')
			}),
		)

		if (Either.isLeft(result)) {
			const { status, body } = mapErrorToResponse(result.left)
			return c.json({ success: false, ...body }, status)
		}

		const { quote, response } = result.right

		// MONEY-PATH. A response that carries a transaction goes through the same
		// policy gate as POST /swap, POST /swap/execute and MCP execute_swap.
		// Without wallet_address this is only a price quote, so nothing is gated.
		// An allowed trade is not counted here: wallet_address is always the agent's
		// managed wallet (checked above), which only POST /swap/execute signs for,
		// and that route checks and counts the trade before signing.
		if (wallet_address) {
			const gateResponse = await enforcePolicyGateForFreshQuote(
				c,
				agentIdentifierOf(agent),
				// requireAgentKey: an organisation key never reaches this route, so the
				// org can only come from the agent's own link (as in MCP execute_swap).
				agent.organizationId ?? null,
				quote,
				false,
				wallet_address,
				{ countAllow: false },
			)
			if (gateResponse) {
				await refundSwapExecuteCharge(c, agent, 'blocked or deferred by org policy')
				return gateResponse
			}
		}

		return c.json({
			success: true,
			action: 'swap',
			status: 'quoted',
			message: `Quote ready: ${amount} ${fromToken.toUpperCase()} -> ${response.amount_out} ${toToken.toUpperCase()} on ${response.chain}`,
			...response,
			next_step: wallet_address
				? 'Sign and submit the transaction to execute the swap'
				: 'Add wallet_address to get executable transaction data',
		})
	}

	// Parse quote/price command
	const quoteMatch = lowerCommand.match(
		/(?:quote|price)\s+(?:of\s+)?([\d.]+)\s+(\w+)\s+(?:to|in|for)\s+(\w+)(?:\s+on\s+(\w+))?/,
	)

	if (quoteMatch) {
		const [, amount, fromToken, toToken, chain] = quoteMatch
		if (!amount || !fromToken || !toToken) {
			return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid quote command format')
		}
		// Redirect to quote endpoint logic (same as swap but different message)
		return c.json({
			success: true,
			action: 'quote',
			message: `Use POST /v1/agent/quote for detailed quotes`,
			parsed: {
				from_token: fromToken.toUpperCase(),
				to_token: toToken.toUpperCase(),
				amount,
				chain: chain || 'ethereum',
			},
		})
	}

	// Parse balance/portfolio check
	if (lowerCommand.includes('balance') || lowerCommand.includes('portfolio')) {
		if (wallet_address) {
			return c.json({
				success: true,
				action: 'portfolio',
				message: 'Use GET /v1/agent/portfolio?wallet_address=... for balance details',
				wallet_address,
			})
		}
		return c.json({
			success: true,
			action: 'portfolio',
			message: 'Portfolio check requires a wallet address. Provide wallet_address in the request.',
		})
	}

	// Unknown command
	return c.json({
		success: true,
		action: 'unknown',
		status: 'unrecognized',
		message: `Could not parse command: "${command}"`,
		supported_commands: [
			'swap <amount> <token> to <token> on <chain>',
			'quote <amount> <token> to <token>',
			'check balance',
		],
		examples: [
			'swap 0.5 ETH to USDC on base',
			'swap 100 USDC to ETH on arbitrum',
			'quote 1 ETH to USDC',
		],
	})
})

// GET /v1/agent/portfolio - Real balance fetching
agentRoutes.get('/portfolio', async (c) => {
	const agent = c.get('agent')
	const walletAddress = c.req.query('wallet_address')

	if (!walletAddress) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Missing required query parameter: wallet_address', {
			hint: 'GET /v1/agent/portfolio?wallet_address=0x...',
		})
	}

	// Only allow an agent to read its own managed wallets' balances — otherwise the
	// endpoint discloses live balances for any address and enables wallet enumeration (H9).
	// Either managed wallet (EVM or Solana) is accepted; the portfolio service
	// already routes Solana addresses to its Solana path.
	if (!checkWalletOwnership(agent, walletAddress)) {
		return c.json({ success: false, error: 'wallet_address is not your managed wallet', error_code: 'POLICY_VIOLATION' }, 403)
	}

	const chain = c.req.query('chain')

	// Track request
	await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			yield* agentService.incrementAgentStats(agent.id, 'request')
		}),
	)

	// Determine if this is a Solana address (base58, 32-44 chars, no 0x prefix)
	const isSolana = chain
		? isSolanaChain(chain)
		: !walletAddress.startsWith('0x') && walletAddress.length >= 32 && walletAddress.length <= 44
	const isEvm = chain ? !isSolanaChain(chain) : walletAddress.startsWith('0x')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const balanceService = yield* BalanceService

			// Build a synthetic wallet object for BalanceService
			const wallet = {
				address: walletAddress,
				chainType: isSolana ? 'solana' : 'evm',
			} as any

			const balances = yield* balanceService
				.getWalletBalances(wallet)
				.pipe(Effect.mapError((e) => new ValidationError({ message: e.message })))

			// If a specific chain was requested, filter
			const filtered =
				chain && !isSolana
					? balances.filter((b) => b.chain.toLowerCase() === chain.toLowerCase())
					: balances

			const totalUsd = filtered.reduce((sum, b) => sum + b.usdValue, 0)

			return {
				wallet_address: walletAddress,
				wallet_type: isSolana ? 'solana' : 'evm',
				chain_filter: chain || 'all',
				total_usd: totalUsd.toFixed(2),
				balances: filtered.map((b) => ({
					symbol: b.symbol,
					name: b.name,
					chain: b.chain,
					balance: b.balance,
					usd_value: b.usdValue.toFixed(2),
				})),
			}
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({
		success: true,
		...result.right,
	})
})

// POST /v1/agent/wallets - Create agent wallet via Turnkey + internal provision
const SUPPORTED_WALLET_CHAINS = ['ethereum', 'polygon', 'arbitrum', 'optimism', 'base', 'bsc']
const SUPPORTED_SOLANA_WALLET_CHAINS = ['solana']

type WalletChainType = 'evm' | 'solana'

/** Per-chain metadata keys + response shape. EVM keys are unchanged for compatibility. */
const WALLET_CHAIN_CONFIG = {
	evm: {
		addressKey: 'wallet_address',
		subOrgKey: 'wallet_sub_org_id',
		turnkeyWalletKey: 'turnkey_wallet_id',
		internalUserKey: 'internal_user_id',
		internalWalletKey: 'internal_wallet_id',
		supportedChains: SUPPORTED_WALLET_CHAINS,
	},
	solana: {
		addressKey: 'wallet_address_solana',
		subOrgKey: 'wallet_sub_org_id_solana',
		turnkeyWalletKey: 'turnkey_wallet_id_solana',
		internalUserKey: 'internal_user_id_solana',
		internalWalletKey: 'internal_wallet_id_solana',
		supportedChains: SUPPORTED_SOLANA_WALLET_CHAINS,
	},
} as const

function existingWalletResponse(c: Context<AgentContext>, address: string, chainType: WalletChainType) {
	const cfg = WALLET_CHAIN_CONFIG[chainType]
	return c.json(
		{
			success: true,
			wallet: { address, chain_type: chainType, supported_chains: cfg.supportedChains },
			message: 'Agent already has a managed wallet.',
		},
		200,
	)
}

// Register the agent's Turnkey wallet with python-api for /swap/execute signing.
// Idempotent on the python side; null if python-api is unconfigured or fails.
function provisionInternalWallet(
	env: { INTERNAL_API_KEY?: string | undefined; INTERNAL_API_URL?: string | undefined },
	agentUuid: string,
	wallet: { walletId: string; subOrgId: string; address: string },
	chainType: WalletChainType,
) {
	if (!env.INTERNAL_API_KEY || !env.INTERNAL_API_URL) return Effect.succeed(null)
	return Effect.tryPromise({
		try: async () => {
			const res = await fetch(`${env.INTERNAL_API_URL}/internal/agent/provision-wallet`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Internal-Key': env.INTERNAL_API_KEY!,
				},
				body: JSON.stringify({
					agent_uuid: agentUuid,
					chain_type: chainType,
					turnkey_wallet_id: wallet.walletId,
					turnkey_sub_org_id: wallet.subOrgId,
					address: wallet.address,
				}),
				signal: AbortSignal.timeout(15_000),
			})
			if (res.ok) {
				return (await res.json()) as { internal_user_id: number; internal_wallet_id: number }
			}
			return null
		},
		catch: () => null, // Non-fatal
	}).pipe(Effect.catchAll(() => Effect.succeed(null)))
}

async function createManagedWallet(
	c: Context<AgentContext>,
	agent: Agent,
	chainType: WalletChainType,
) {
	const cfg = WALLET_CHAIN_CONFIG[chainType]

	// Idempotent per chain: a second call must not mint a new wallet and
	// overwrite the address — that strands any funds sent to the first one.
	const md = (agent.metadata as Record<string, unknown> | null) ?? {}
	if (typeof md[cfg.addressKey] === 'string') {
		const address = md[cfg.addressKey] as string
		// Repair: if python provisioning failed when the wallet was created, the
		// internal_* ids are null and /swap/execute can't sign. Re-provision the
		// same Turnkey wallet (idempotent) instead of leaving the agent stuck.
		if (
			(md[cfg.internalUserKey] == null || md[cfg.internalWalletKey] == null) &&
			typeof md[cfg.turnkeyWalletKey] === 'string' &&
			typeof md[cfg.subOrgKey] === 'string'
		) {
			const walletId = md[cfg.turnkeyWalletKey] as string
			const subOrgId = md[cfg.subOrgKey] as string
			await runEffectEither(
				Effect.gen(function* () {
					const env = yield* EnvService
					// Python signs with whatever is registered here, so register only a
					// wallet Turnkey confirms is this agent's.
					const turnkeyService = yield* TurnkeyService
					yield* turnkeyService.verifyAgentWallet(agent.id, subOrgId, address, chainType)
					const provisioned = yield* provisionInternalWallet(
						env,
						agent.uuid,
						{ walletId, subOrgId, address },
						chainType,
					)
					if (!provisioned) return
					const agentService = yield* AgentService
					yield* agentService.updateAgent(agent.id, {
						mergeMetadata: {
							[cfg.internalUserKey]: provisioned.internal_user_id,
							[cfg.internalWalletKey]: provisioned.internal_wallet_id,
						},
					})
				}),
			)
		}
		return existingWalletResponse(c, address, chainType)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const turnkeyService = yield* TurnkeyService

			// Create wallet for agent
			const wallet = yield* turnkeyService
				.createAgentWallet(agent.id, chainType)
				.pipe(Effect.mapError((e) => new ValidationError({ message: e.message })))

			// Call internal Python API to provision a User + Wallet row for swap execution
			const env = yield* EnvService
			let internalUserId: number | undefined
			let internalWalletId: number | undefined

			const provisioned = yield* provisionInternalWallet(env, agent.uuid, wallet, chainType)
			if (provisioned) {
				internalUserId = provisioned.internal_user_id
				internalWalletId = provisioned.internal_wallet_id
			}

			// Store wallet address in agent metadata
			const agentService = yield* AgentService
			// Atomic jsonb merge (a snapshot-spread could drop a concurrent PATCH /me),
			// and only while this chain's address key is unset: if a concurrent call
			// won, keep its wallet (ours stays unfunded and unused) and return that one.
			const claimed = yield* agentService.mergeMetadataIfAbsent(agent.id, cfg.addressKey, {
				[cfg.addressKey]: wallet.address,
				[cfg.subOrgKey]: wallet.subOrgId,
				[cfg.turnkeyWalletKey]: wallet.walletId,
				// Always write: if provisioning failed, a stale internal_* pair from an
				// earlier wallet would sign with a different wallet than the address.
				[cfg.internalUserKey]: internalUserId ?? null,
				[cfg.internalWalletKey]: internalWalletId ?? null,
			})

			let winnerAddress: string | null = null
			if (!claimed) {
				const current = yield* agentService.getAgentById(agent.id)
				const curMd = Option.isSome(current)
					? (current.value.metadata as Record<string, unknown> | null)
					: null
				winnerAddress =
					typeof curMd?.[cfg.addressKey] === 'string' ? (curMd[cfg.addressKey] as string) : null
			}

			return { wallet, claimed, winnerAddress }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	const { wallet, claimed, winnerAddress } = result.right
	if (!claimed) {
		if (winnerAddress !== null) return existingWalletResponse(c, winnerAddress, chainType)
		return agentError(c, 500, 'INTERNAL', 'Wallet creation raced another request; retry')
	}

	return c.json(
		{
			success: true,
			wallet: {
				address: wallet.address,
				chain_type: chainType,
				supported_chains: cfg.supportedChains,
			},
			message: 'Wallet created. Fund it to start swapping.',
		},
		201,
	)
}

agentRoutes.post('/wallets', async (c) => {
	const agent = c.get('agent')

	// Optional body: { chain_type }. Existing clients POST with no body, which
	// keeps the historical EVM default.
	let chainType: WalletChainType = 'evm'
	try {
		const body = (await c.req.json()) ?? {}
		const parsed = CreateWalletSchema.safeParse(body)
		if (!parsed.success) {
			return c.json(
				{
					success: false,
					error: 'Validation error',
					error_code: 'VALIDATION_ERROR',
					fields: formatZodErrors(parsed.error),
				},
				400,
			)
		}
		chainType = parsed.data.chain_type
	} catch {
		// No/empty body: default EVM behavior (backward compatible).
	}

	return createManagedWallet(c, agent, chainType)
})

// Refund a pay-per-call charge for POST /v1/agent/swap/execute when the request
// fails before (or without) actually executing a swap, and for POST /v1/agent/execute
// when the policy gate stops it. Mirrors the MCP tool-dispatch
// refund guard in mcp.ts (refundChargedCall call sites there) — only refund when the
// charge actually deducted prepaid credits (kind === 'ok'); a facilitator-settled
// on-chain payment ('settled') is never refunded here, matching that guard.
async function refundSwapExecuteCharge(c: Context<AgentContext>, agent: Agent, reason: string): Promise<void> {
	const charge = c.get('meterCharge')
	if (charge?.kind === 'ok') {
		await refundChargedCall({ agentId: agent.id, cost: charge.cost, reason })
	}
}

// MONEY-PATH: STRICT session-key execution (flag AGENT_SESSION_EXECUTION_ENABLED).
// Once a wallet has an ACTIVE session on the swap's SOURCE chain, the API never signs
// that wallet's swaps from that chain with the custody signer: the swap either rides the
// chain-enforced delegation or is refused. Flag off / Solana / no active row => `none`
// (the unchanged custody path). Never throws; every failure inside is a fail-closed refuse.
type SessionExecutionPayload = {
	delegation_id: number
	session_wallet_id: number
	tx: { to: string; data: string; value: '0'; chain_id: number }
}
type SessionRefusal = {
	kind: 'refuse'
	status: 403 | 503
	code: 'POLICY_VIOLATION' | 'POLICY_CHECK_UNAVAILABLE'
	message: string
	hint: string
	retryAfter?: number
	audit: Record<string, unknown>
}
type SessionOutcome = { kind: 'none' } | { kind: 'session'; session_execution: SessionExecutionPayload } | SessionRefusal

const ENFORCER_REFUSALS: Record<string, string> = {
	NativeTokenPeriodTransferEnforcer: "This wallet's daily session limit has been reached (it resets every 24h from the session start).",
	ValueLteEnforcer: "This swap is over the wallet's per-transaction session limit.",
	TimestampEnforcer: "This wallet's session has expired. Revoke it and create a new session.",
	CannotUseADisabledDelegation: "This wallet's session was revoked on-chain.",
}

// Revert text from the on-chain pre-flight -> enforcer name, if any.
function enforcerNameFromError(e: unknown): string | null {
	const err = e as { message?: string; shortMessage?: string; details?: string; metaMessages?: string[] }
	const text = [err?.shortMessage, err?.details, err?.message, ...(err?.metaMessages ?? [])].filter(Boolean).join(' ')
	if (/CannotUseADisabledDelegation/.test(text)) return 'CannotUseADisabledDelegation'
	return /\b([A-Za-z0-9]+Enforcer)\b/.exec(text)?.[1] ?? null
}

// One eth_call of the redeem tx FROM the session key TO the DelegationManager. Returns the
// enforcer name when the chain's policy would reject it; null for success, transport
// failure, or a revert that does not name an enforcer (Python re-checks and the swap itself
// may simply be reverting / underfunded — not a policy matter).
async function preflightEnforcer(chainId: number, from: string, tx: { to: string; data: string }): Promise<string | null> {
	const urls = [getRpcUrl(chainId), getRpcFallbackUrl(chainId)].filter((u): u is string => !!u)
	for (const url of urls) {
		try {
			const client = createPublicClient({ transport: http(url, { timeout: 4_000, retryCount: 0 }) })
			await client.call({ account: from as `0x${string}`, to: tx.to as `0x${string}`, data: tx.data as `0x${string}`, value: 0n })
			return null
		} catch (e) {
			const name = enforcerNameFromError(e)
			if (name) return name
			// Revert without an enforcer name: the call reached the node; do not retry or refuse.
			if (/revert/i.test(String((e as Error)?.message ?? e))) return null
			// else transport failure: try the fallback RPC, then give up (Python pre-flights too).
		}
	}
	return null
}

async function maybeSessionExecution(a: {
	agentId: number
	walletAddress: string
	isSolana: boolean
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	quote: any
	fromChainId: unknown
	toChainId: unknown
}): Promise<SessionOutcome> {
	const none: SessionOutcome = { kind: 'none' }
	if (a.isSolana) return none
	let chainId = Number(a.fromChainId)
	let delegationId: number | undefined
	const unavailable = (reason: string, extra: Record<string, unknown> = {}): SessionRefusal => ({
		kind: 'refuse',
		status: 503,
		code: 'POLICY_CHECK_UNAVAILABLE',
		message: "This wallet has an active session whose on-chain limits could not be verified, so the swap was not executed.",
		hint: 'Retry shortly. If it persists, revoke the session or contact support.',
		retryAfter: 5,
		audit: { reason, chainId, delegationId, ...extra },
	})
	try {
		const envResult = await runEffectEither(
			Effect.gen(function* () {
				return yield* EnvService
			}),
		)
		if (Either.isLeft(envResult) || String(envResult.right.AGENT_SESSION_EXECUTION_ENABLED).toLowerCase() !== 'true') return none

		if (!Number.isInteger(chainId) || chainId <= 0) return none

		let row: AgentSessionDelegation | null
		try {
			row = await findActiveSessionDelegation(a.agentId, chainId)
		} catch (e) {
			// Strict mode: a DB hiccup must not bypass the wallet's limits.
			logger.error(
				{ event: 'session_execution_lookup_failed', agentId: a.agentId, chainId, error: String(e).slice(0, 200) },
				'[swap/execute] session delegation lookup failed; refusing (fail closed)',
			)
			return unavailable('LOOKUP_FAILED')
		}
		if (!row) return none
		delegationId = row.id

		if (row.ownerAddress.toLowerCase() !== a.walletAddress.toLowerCase()) {
			logger.error(
				{ event: 'session_owner_mismatch', agentId: a.agentId, chainId, delegationId },
				'[swap/execute] active session owner != managed wallet; refusing (data inconsistency)',
			)
			return unavailable('OWNER_MISMATCH')
		}

		if (Number(a.toChainId) !== chainId) {
			return {
				kind: 'refuse',
				status: 403,
				code: 'POLICY_VIOLATION',
				message: `This wallet has chain-enforced session limits on chain ${chainId}; bridges are not available while the session is active.`,
				hint: 'Swap within the same chain, or revoke the session to bridge.',
				audit: { reason: 'CROSS_CHAIN_WITH_ACTIVE_SESSION', chainId, delegationId, toChainId: Number(a.toChainId) },
			}
		}

		const txReq = a.quote?.transactionRequest
		if (!txReq || typeof txReq.to !== 'string' || typeof txReq.data !== 'string') return unavailable('NO_TX_REQUEST')

		let value: bigint
		try {
			value = txReq.value === undefined || txReq.value === null || txReq.value === '' ? 0n : BigInt(txReq.value)
		} catch {
			return unavailable('INVALID_VALUE')
		}

		let delegation
		try {
			delegation = parseSignedDelegation(row.swapDelegation)
		} catch (e) {
			logger.error({ event: 'session_delegation_parse_failed', agentId: a.agentId, chainId, delegationId, error: String(e).slice(0, 200) }, '[swap/execute] stored delegation unparseable; refusing')
			return unavailable('DELEGATION_PARSE_ERROR')
		}

		const expiry = delegationExpiry(delegation)
		if (expiry !== null && expiry <= Math.floor(Date.now() / 1000)) {
			return {
				kind: 'refuse',
				status: 403,
				code: 'POLICY_VIOLATION',
				message: "This wallet's session expired; revoke it and create a new session.",
				hint: 'Revoke the expired session and create a new one.',
				audit: { reason: 'SESSION_EXPIRED', chainId, delegationId, expiry },
			}
		}

		// Over the chain-enforced cap: REFUSED, never handed to the custody signer.
		if (value > BigInt(row.perTxCapWei)) {
			return {
				kind: 'refuse',
				status: 403,
				code: 'POLICY_VIOLATION',
				message: `Native value ${value.toString()} wei exceeds this wallet's chain-enforced per-transaction limit of ${String(row.perTxCapWei)} wei.`,
				hint: 'Lower the swap amount. This limit is enforced on-chain for the wallet session.',
				audit: { reason: 'session_cap_exceeded', chainId, delegationId, valueWei: value.toString(), capWei: String(row.perTxCapWei) },
			}
		}

		let built
		try {
			built = buildRedeemSwapTx({
				chainId,
				signedDelegation: delegation,
				lifiTx: { to: txReq.to as `0x${string}`, data: txReq.data as `0x${string}`, value },
			})
		} catch (e) {
			if (e instanceof SessionDelegationError) {
				return {
					kind: 'refuse',
					status: 403,
					code: 'POLICY_VIOLATION',
					message:
						'This swap cannot be executed while the wallet session is active: token-in swaps are not available, only native-ETH-in swaps through the supported router functions are (' +
						`reason: ${e.code}).`,
					hint: 'Swap native ETH through a supported route, or revoke the session to use other swaps.',
					audit: { reason: 'NOT_SESSION_ELIGIBLE', chainId, delegationId, errorCode: e.code },
				}
			}
			logger.error({ event: 'session_build_failed', agentId: a.agentId, chainId, delegationId, error: String(e).slice(0, 200) }, '[swap/execute] redeem build errored; refusing')
			return unavailable('BUILD_ERROR')
		}

		// Pre-flight against the chain's enforcers (see preflightEnforcer for what is NOT refused).
		const enforcer = await preflightEnforcer(chainId, row.sessionAddress, built)
		if (enforcer) {
			return {
				kind: 'refuse',
				status: 403,
				code: 'POLICY_VIOLATION',
				message: ENFORCER_REFUSALS[enforcer] ?? `Refused by the wallet's on-chain policy (${enforcer}).`,
				hint: 'This limit is enforced on-chain for the wallet session.',
				audit: { reason: 'ENFORCER_PREFLIGHT', chainId, delegationId, enforcer },
			}
		}

		logger.info({ event: 'session_execution_used', agentId: a.agentId, chainId, delegationId }, '[swap/execute] session execution selected')
		return {
			kind: 'session',
			session_execution: {
				delegation_id: delegationId,
				session_wallet_id: row.sessionWalletId,
				tx: { to: built.to, data: built.data, value: '0', chain_id: chainId },
			},
		}
	} catch (e) {
		logger.error({ event: 'session_execution_error', agentId: a.agentId, chainId, delegationId, error: String(e).slice(0, 200) }, '[swap/execute] session execution check errored; refusing (fail closed)')
		return unavailable('UNEXPECTED_ERROR')
	}
}

/**
 * Token name for the Python pipeline. Its balance guard reads the native SOL
 * balance only for the symbol "SOL"; given the wrapped-SOL mint it reads an SPL
 * token account, which a wallet holding plain SOL does not have. Jupiter wraps
 * SOL itself, so native is the balance that gets spent. Other mints pass through.
 */
function solanaPipelineToken(mint: string): string {
	return mint === SOLANA_TOKENS.SOL?.address ? 'SOL' : mint
}

// POST /v1/agent/swap/execute - Managed swap execution via Python pipeline
agentRoutes.post('/swap/execute', async (c) => {
	const agent = c.get('agent')
	const agentIdentifier = agentIdentifierOf(agent)
	const apiKeyCtx = c.get('apiKeyAuth') as { orgId: string } | undefined
	const orgId = apiKeyCtx?.orgId ?? agent.organizationId ?? null

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		await refundSwapExecuteCharge(c, agent, 'invalid JSON body')
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	const parsed = ExecuteSwapSchema.safeParse(body)
	if (!parsed.success) {
		await refundSwapExecuteCharge(c, agent, 'schema validation failed')
		return c.json(
			{
				success: false,
				error: 'Validation error',
				error_code: 'VALIDATION_ERROR',
				fields: formatZodErrors(parsed.error),
			},
			400,
		)
	}

	const { quote_id, approval_id } = parsed.data

	// Resolve the quote first: its chain decides which managed wallet signs.
	let cachedQuote: CachedQuote | null = null
	if (!approval_id) {
		if (!quote_id) {
			await refundSwapExecuteCharge(c, agent, 'quote_id or approval_id required')
			return agentError(c, 400, 'VALIDATION_ERROR', 'quote_id or approval_id required', {
				hint: 'First get a quote using POST /v1/agent/quote, then pass the quote_id here — or resubmit with approval_id after a require_approval response.',
			})
		}

		// Look up cached quote (getCachedQuote returns null once the TTL has elapsed).
		// Reject a missing/expired quote OR one created by a different agent — same generic
		// message so cross-agent quote hijacking can't be probed.
		cachedQuote = getCachedQuote(quote_id)
		if (!cachedQuote || cachedQuote.agentId !== agent.id) {
			await refundSwapExecuteCharge(c, agent, 'QUOTE_NOT_FOUND')
			return agentError(c, 400, 'QUOTE_NOT_FOUND', 'Quote expired or not found', {
				hint: 'Request a new quote using POST /v1/agent/quote',
			})
		}
	}

	// Check the agent has a Turnkey wallet with internal IDs on the quote's chain.
	// Must stay ahead of the approval lookup and the policy gate, which both take
	// walletAddress. An approval_id is always an EVM trade: the policy gate refuses
	// Solana approvals, and resolveApprovalResubmit rejects a wallet that does not
	// match the stored terms.
	const walletChain: WalletChainType = cachedQuote?.isSolana ? 'solana' : 'evm'
	const walletCfg = WALLET_CHAIN_CONFIG[walletChain]
	const metadata = (agent.metadata as Record<string, unknown>) || {}
	const internalUserId = metadata[walletCfg.internalUserKey] as number | undefined
	const internalWalletId = metadata[walletCfg.internalWalletKey] as number | undefined
	const walletAddress = metadata[walletCfg.addressKey] as string | undefined

	if (!internalUserId || !internalWalletId || !walletAddress) {
		await refundSwapExecuteCharge(c, agent, 'WALLET_NOT_FOUND')
		return agentError(c, 400, 'WALLET_NOT_FOUND', `No managed ${walletChain === 'solana' ? 'Solana' : 'EVM'} wallet found`, {
			hint: `Create a wallet first using POST /v1/agent/wallets with {"chain_type":"${walletChain}"}`,
		})
	}

	// Validate the Idempotency-Key FORMAT up front — before the approval_id
	// branch below can finalizeConsume() + reserve a cap allowance. A
	// malformed header is a pure request-validation failure that never
	// executes anything, so it must be rejected before any approval/cap state
	// is mutated, not after (a prior version returned this 400 post-consume,
	// silently burning the single-use approval on a client typo).
	const clientIdempotencyKey = c.req.header('Idempotency-Key')?.trim()
	if (clientIdempotencyKey && !/^[A-Za-z0-9_.:-]{1,64}$/.test(clientIdempotencyKey)) {
		await refundSwapExecuteCharge(c, agent, 'invalid Idempotency-Key')
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid Idempotency-Key', {
			hint: 'Use 1-64 characters from A-Za-z0-9_.:-',
		})
	}

	// quote / isSolana / fromDecimals / toDecimals are populated by whichever
	// branch below resolves them (fresh quote_id lookup vs. approval_id resubmit).
	// Typed `any` (matching CachedQuote.quote) since the quote_data ternary below
	// accesses shape-specific fields (Jupiter vs. Li.Fi) keyed on the isSolana
	// runtime flag rather than a type-level discriminant.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	let quote: any
	let isSolana: boolean
	let fromDecimals: number | undefined
	let toDecimals: number | undefined
	// Set only on the approval_id resubmit path — the caller MUST finalize (or
	// release, on failure) the approval + cap reservation this holds.
	let approvalToFinalize: { id: string; reserve: ApprovalReserve } | null = null

	if (approval_id) {
		// --- Resubmission of a previously deferred (require_approval) execute call ---
		// Same re-quote + validate + policy-recheck + cap-reservation flow as
		// POST /swap (see resolveApprovalResubmit) — this is the SAME gate the
		// custodial execute path was previously missing entirely (money-path fix).
		const outcome = await resolveApprovalResubmit(c, agent, agentIdentifier, orgId, approval_id, walletAddress)
		if (outcome.kind === 'response') {
			await refundSwapExecuteCharge(c, agent, 'approval resubmit failed')
			return outcome.response
		}

		// Recipient pin, also before consume so a refusal does not burn the approval.
		if (!outcome.isSolana && !managedQuoteRecipientOk(outcome.freshQuote as SwapQuote, metadata)) {
			await releaseApprovalReserve(outcome.reserve)
			await refundSwapExecuteCharge(c, agent, 'quote recipient is not the managed wallet')
			return agentError(c, 403, 'POLICY_VIOLATION', "Managed execution only pays out to the agent's own managed wallet.", {
				hint: 'Request a new approval using your managed wallet as wallet_address.',
			})
		}

		// Wallet native-value cap: checked BEFORE the approval is consumed so a
		// blocked swap does not burn the single-use approval.
		const capBlock = await enforceAgentNativeCap(c, agent, agentIdentifier, orgId, outcome.freshQuote, outcome.isSolana)
		if (capBlock) {
			await releaseApprovalReserve(outcome.reserve)
			await refundSwapExecuteCharge(c, agent, 'wallet native-value cap')
			return capBlock
		}

		// Unlike POST /swap (which only returns an UNSIGNED tx from "build" — no
		// funds move, so it's safe to consume the approval after build), this
		// route's "build" step immediately signs AND broadcasts through the
		// internal Python pipeline. Consuming the single-use approval must
		// therefore happen BEFORE that call, not after, or two concurrent
		// resubmits could both pass validation and both broadcast the same
		// approved trade before either flips the approval to 'consumed'.
		const finalized = await runEffectEither(
			Effect.gen(function* () {
				const approvals = yield* ApprovalService
				return yield* approvals.finalizeConsume(approval_id)
			}),
		)

		if (Either.isLeft(finalized)) {
			writeAuditLog({
				userId: 0,
				orgId,
				agentId: agentIdentifier,
				eventType: 'approval.consume_race_lost',
				details: { approvalId: approval_id },
			})
			await releaseApprovalReserve(outcome.reserve)
			await refundSwapExecuteCharge(c, agent, 'approval already consumed by a concurrent request')
			return c.json({ success: false, error: 'Approval was already consumed by a concurrent request' }, 409)
		}

		quote = outcome.freshQuote
		isSolana = outcome.isSolana
		approvalToFinalize = { id: approval_id, reserve: outcome.reserve }
		;({ fromDecimals, toDecimals } = resolveSwapExecuteDecimals({ quote, isSolana }))
	} else {
		const cached = cachedQuote as CachedQuote // resolved above when approval_id is absent

		if (!cached.isSolana && !managedQuoteRecipientOk(cached.quote as SwapQuote, metadata)) {
			await refundSwapExecuteCharge(c, agent, 'quote recipient is not the managed wallet')
			return agentError(c, 403, 'POLICY_VIOLATION', "Managed execution only pays out to the agent's own managed wallet; this quote's recipient or sender is a different address.", {
				hint: 'Request a new quote without to_wallet_address, with wallet_address set to your managed wallet.',
			})
		}

		// --- Institutional policy gate ---
		// This is the SAME gate POST /swap enforces on its quote_id path — this
		// custodial route signs + broadcasts via the internal pipeline with no
		// client-side signing step, so the gate here is hard enforcement, not
		// advisory. See enforcePolicyGateForFreshQuote.
		const gateResponse = await enforcePolicyGateForFreshQuote(
			c,
			agentIdentifier,
			orgId,
			cached.quote,
			!!cached.isSolana,
			walletAddress,
		)
		if (gateResponse) {
			await refundSwapExecuteCharge(c, agent, 'blocked or deferred by org policy')
			return gateResponse
		}

		const capBlock = await enforceAgentNativeCap(c, agent, agentIdentifier, orgId, cached.quote, !!cached.isSolana)
		if (capBlock) {
			await refundSwapExecuteCharge(c, agent, 'wallet native-value cap')
			return capBlock
		}

		quote = cached.quote
		isSolana = !!cached.isSolana
		;({ fromDecimals, toDecimals } = resolveSwapExecuteDecimals(cached))
	}

	// Recipient pin (managed execution): the payout address inside the quote must
	// be this agent's own managed wallet, never a caller-supplied to_wallet_address.
	if (!isSolana && !managedQuoteRecipientOk(quote as SwapQuote, metadata)) {
		await refundSwapExecuteCharge(c, agent, 'quote recipient is not the managed wallet')
		if (approvalToFinalize) await releaseApprovalReserve(approvalToFinalize.reserve)
		return agentError(
			c,
			403,
			'POLICY_VIOLATION',
			"Managed execution only pays out to the agent's own managed wallet; this quote's recipient or sender is a different address.",
			{ hint: 'Request a new quote without to_wallet_address (or set it to your managed wallet) and wallet_address set to your managed wallet.' },
		)
	}

	// Resolve decimals used to build the human-readable amounts that the Python
	// pipeline's pre-swap balance guard relies on (bot/utils/quote_validator.py).
	if (fromDecimals === undefined) {
		await refundSwapExecuteCharge(c, agent, 'unresolvable quote decimals')
		if (approvalToFinalize) await releaseApprovalReserve(approvalToFinalize.reserve)
		return agentError(
			c,
			422,
			'QUOTE_NOT_FOUND',
			'Unable to resolve token decimals for this quote; request a fresh quote before executing',
			{ hint: 'Request a new quote using POST /v1/agent/quote' },
		)
	}

	// Chain ids for the Python endpoint. The cached quote is a normalized
	// SwapQuote: fromChain is a display string and action lives on _rawQuote, so
	// the old `quote.fromChain?.key || quote.action?.fromChainId || 'ethereum'`
	// ALWAYS fell through to 'ethereum' — a Base quote was balance-checked (and
	// would have been executed) on Ethereum mainnet. Take the id of the tx being
	// signed; never default a chain.
	const evmFromChainId = isSolana
		? undefined
		: (quote.transactionRequest?.chainId ?? quote._rawQuote?.action?.fromChainId ?? quote.action?.fromChainId)
	const evmToChainId = isSolana
		? undefined
		: (quote._rawQuote?.action?.toChainId ?? quote.action?.toChainId ?? evmFromChainId)
	if (!isSolana && (!evmFromChainId || !evmToChainId)) {
		await refundSwapExecuteCharge(c, agent, 'unresolvable quote chain')
		if (approvalToFinalize) await releaseApprovalReserve(approvalToFinalize.reserve)
		return agentError(c, 422, 'QUOTE_NOT_FOUND', 'Unable to resolve the chain for this quote; request a fresh quote', {
			hint: 'Request a new quote using POST /v1/agent/quote',
		})
	}

	// Build quote_data for the Python endpoint
	const quoteData: Record<string, unknown> = isSolana
		? {
				provider: 'jupiter',
				from_chain: 'solana',
				to_chain: 'solana',
				from_token: solanaPipelineToken(quote.inputMint),
				to_token: solanaPipelineToken(quote.outputMint),
				from_amount: quote.inAmount,
				from_amount_human: parseFloat(quote.inAmount) / 10 ** fromDecimals,
				to_amount: quote.outAmount,
				to_amount_human: parseFloat(quote.outAmount) / 10 ** (toDecimals ?? fromDecimals),
				to_amount_min: quote.otherAmountThreshold,
				gas_cost_usd: 0,
				fee_cost_usd: 0,
				total_cost_usd: 0,
				estimated_time: 30,
				price_impact: parseFloat(quote.priceImpactPct || '0'),
				exchange_rate: 0,
				raw_quote: quote,
			}
		: {
				provider: 'lifi',
				from_chain: String(evmFromChainId),
				to_chain: String(evmToChainId),
				from_token: quote.fromToken?.symbol || '',
				to_token: quote.toToken?.symbol || '',
				from_amount: quote.fromAmount || '',
				from_amount_human: parseFloat(quote.fromAmount || '0') / 10 ** fromDecimals,
				to_amount: quote.toAmount || '',
				to_amount_human: parseFloat(quote.toAmount || '0') / 10 ** (toDecimals ?? fromDecimals),
				to_amount_min: quote.toAmountMin || quote.toAmount || '',
				gas_cost_usd: parseFloat(quote.estimatedGasUsd || '0'),
				fee_cost_usd: parseFloat(quote.bridgeFeeUsd || '0'),
				total_cost_usd:
					parseFloat(quote.estimatedGasUsd || '0') + parseFloat(quote.bridgeFeeUsd || '0'),
				estimated_time: quote.estimatedDuration || 60,
				price_impact: parseFloat(quote.priceImpact || '0'),
				exchange_rate: parseFloat(quote.exchangeRate || '0'),
				raw_quote: quote,
			}

	// Prefer a client-supplied Idempotency-Key (scoped per agent so agents can't
	// collide on each other's keys) over the derived quote_id key. This lets a
	// caller safely retry a request that timed out client-side without risking a
	// duplicate on-chain swap, even if it regenerates a fresh quote_id on retry.
	// The key embeds a fingerprint of the request (quote_id + route + amounts) so
	// reusing the same key with a DIFFERENT quote can never return a stale swap's
	// result as if it were this request's success — a mismatched reuse executes as
	// a new swap instead of silently misreporting. Format already validated above,
	// before the approval/cap-mutating branch.
	const requestFingerprint = crypto
		.createHash('sha256')
		.update(
			// Deliberately EXCLUDES quote_id: a client retrying a timed-out request
			// typically re-quotes first, so binding to quote_id would mint a new key
			// and execute a second swap — the exact duplicate this header prevents.
			// The fingerprint binds the economic terms instead, so reusing a key for a
			// genuinely different trade executes fresh rather than returning a stale swap.
			`${quoteData.from_chain}|${quoteData.to_chain}|${quoteData.from_token}|${quoteData.to_token}|${quoteData.from_amount}`,
		)
		.digest('hex')
		.slice(0, 12)
	const idempotencyKey = clientIdempotencyKey
		? `agent_${agent.id}_${clientIdempotencyKey}_${requestFingerprint}`
		: `agent_${agent.id}_${quote_id ?? approval_id}`

	// All guards (recipient pin, policy gate, native cap) have passed on both entry paths
	// (the approval path's fresh re-quote is what `quote` holds). Optional session-key path.
	const sessionOutcome = await maybeSessionExecution({
		agentId: agent.id,
		walletAddress,
		isSolana,
		quote,
		fromChainId: evmFromChainId,
		toChainId: evmToChainId,
	})
	if (sessionOutcome.kind === 'refuse') {
		// Provably pre-submit: nothing was signed. Same accounting as any other
		// pre-submit rejection (refund the charge exactly once, free the approval reservation).
		// KNOWN LIMITATION: on the approval path the approval was already consumed (flipped
		// before this point to prevent a concurrent-broadcast race), so a session refusal
		// burns it; the agent must request a fresh approval.
		await refundSwapExecuteCharge(c, agent, `session policy refusal: ${String(sessionOutcome.audit.reason)}`)
		if (approvalToFinalize) await releaseApprovalReserve(approvalToFinalize.reserve)
		writeAuditLog({
			userId: 0,
			orgId,
			agentId: agentIdentifier,
			eventType: 'policy.session_refused',
			details: { ...sessionOutcome.audit, code: sessionOutcome.code },
		})
		if (sessionOutcome.retryAfter) c.header('Retry-After', String(sessionOutcome.retryAfter))
		if (sessionOutcome.code === 'POLICY_CHECK_UNAVAILABLE') {
			return c.json(
				{ success: false, status: 'error', code: 'POLICY_CHECK_UNAVAILABLE', retryable: true, error: sessionOutcome.message, hint: sessionOutcome.hint },
				503,
			)
		}
		return agentError(c, 403, 'POLICY_VIOLATION', sessionOutcome.message, { hint: sessionOutcome.hint })
	}
	const sessionExecution = sessionOutcome.kind === 'session' ? sessionOutcome.session_execution : undefined

	// Set when a failure leaves the swap's on-chain outcome UNKNOWN (the request may
	// have been received and broadcast). Such failures must NOT be refunded.
	let internalOutcomeUnknown = false

	// Call internal Python endpoint
	const result = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService

			if (!env.INTERNAL_API_KEY || !env.INTERNAL_API_URL) {
				return yield* Effect.fail(new ValidationError({ message: 'Internal API not configured' }))
			}

			const internalUrl = env.INTERNAL_API_URL
			const internalKey = env.INTERNAL_API_KEY

			const swapResponse = yield* Effect.tryPromise({
				try: async () => {
					const res = await fetch(`${internalUrl}/internal/agent/execute-swap`, {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							'X-Internal-Key': internalKey,
						},
						body: JSON.stringify({
							agent_id: agent.id,
							agent_uuid: agent.uuid,
							wallet_address: walletAddress,
							internal_user_id: internalUserId,
							internal_wallet_id: internalWalletId,
							chain_type: isSolana ? 'solana' : 'evm',
							idempotency_key: idempotencyKey,
							quote_data: quoteData,
							...(sessionExecution ? { session_execution: sessionExecution } : {}),
						}),
						signal: AbortSignal.timeout(30_000),
					})

					if (!res.ok) {
						// A 5xx can arrive after the Python side already broadcast the tx
						// (e.g. it failed while recording the swap), so the outcome is unknown.
						// A 4xx is an explicit pre-submit rejection.
						if (res.status >= 500) internalOutcomeUnknown = true
						const errBody = (await res.json().catch(() => ({ detail: 'Unknown error' }))) as {
							detail?: string
						}
						throw new Error(errBody.detail || `Internal API error: ${res.status}`)
					}

					return (await res.json()) as { swap_id: number; tx_hash: string | null; status: string }
				},
				catch: (e) => {
					// execute-swap is synchronous through broadcast on the Python side and
					// can wait ~120s on an ERC-20 approval receipt, while this fetch aborts
					// at 30s. A timeout/abort/network error therefore does NOT mean the swap
					// didn't execute — refunding here would hand credits back for trades that
					// landed on-chain, which an agent could trigger deliberately.
					if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
						internalOutcomeUnknown = true
					} else if (e instanceof TypeError) {
						// fetch() throws TypeError for connection-level failures, which may
						// occur after the request was received and acted upon.
						internalOutcomeUnknown = true
					}
					return new ValidationError({ message: e instanceof Error ? e.message : String(e) })
				},
			})

			return swapResponse
		}),
	)

	// Track swap
	await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			yield* agentService.incrementAgentStats(agent.id, 'swap')
		}),
	)

	if (Either.isLeft(result)) {
		// Refund ONLY when the swap provably did not execute (misconfiguration, or an
		// explicit 4xx rejection from execute-swap). On a timeout/abort/network error or
		// a 5xx the tx may already be on-chain, so we keep the charge and log for
		// reconciliation — the idempotency key identifies the swap.
		if (internalOutcomeUnknown) {
			console.warn(
				`[swap/execute] outcome unknown for agent=${agent.id} idempotency_key=${idempotencyKey}: ${result.left.message} — charge retained, needs reconciliation`,
			)
			// Ambiguous outcome: the trade may have actually broadcast, so keep the
			// cap-accounting reservation counted rather than freeing capacity for a
			// trade that might have executed. The approval itself was already
			// consumed above (before this call), which is intentional here.
		} else {
			await refundSwapExecuteCharge(
				c,
				agent,
				`internal execute-swap call failed pre-submit: ${result.left.message}`,
			)
			// Provable pre-submit rejection — the trade never executed, so release
			// the cap reservation. The approval stays 'consumed' (it was flipped
			// before this call to prevent a concurrent-broadcast race); a clean
			// pre-submit rejection burning the approval is the accepted tradeoff
			// for that race-safety, and the agent can request a fresh approval.
			if (approvalToFinalize) {
				await releaseApprovalReserve(approvalToFinalize.reserve)
				writeAuditLog({
					userId: 0,
					orgId,
					agentId: agentIdentifier,
					eventType: 'approval.execution_failed',
					details: { approvalId: approvalToFinalize.id, error: result.left.message },
				})
			}
		}
		// The signer (Turnkey / backup key) could not sign the swap, so no swap was
		// executed (a token approval may already have been sent) and the charge was
		// refunded above. Say so plainly as a 503; never relay the
		// signer's own message (plan/quota details, internal wallet ids).
		if (!internalOutcomeUnknown && /turnkey|backup key|signing is disabled/i.test(result.left.message ?? '')) {
			logger.error(
				{ event: 'managed_signing_unavailable', agentId: agentIdentifier, error: String(result.left.message).slice(0, 300) },
				'[swap/execute] managed signing unavailable',
			)
			c.header('Retry-After', '60')
			return agentError(
				c,
				503,
				'UPSTREAM_ERROR',
				'Managed wallet signing is temporarily unavailable. No swap was executed, and the charge was refunded.',
				{ hint: 'Retry later. If it persists, contact support.' },
			)
		}
		// Python's own session pre-flight: `SESSION_LIMIT:<EnforcerName>:...` (400, pre-submit;
		// charge and reservation were already released above).
		const sessionLimit = !internalOutcomeUnknown ? /SESSION_LIMIT:([A-Za-z0-9]+)/.exec(result.left.message ?? '') : null
		if (sessionLimit) {
			const enforcer = sessionLimit[1]
			writeAuditLog({
				userId: 0,
				orgId,
				agentId: agentIdentifier,
				eventType: 'policy.session_refused',
				details: { reason: 'ENFORCER_PREFLIGHT_PYTHON', enforcer, code: 'POLICY_VIOLATION' },
			})
			return agentError(
				c,
				403,
				'POLICY_VIOLATION',
				ENFORCER_REFUSALS[enforcer] ?? `Refused by the wallet's on-chain policy (${enforcer}).`,
				{ hint: 'This limit is enforced on-chain for the wallet session.' },
			)
		}
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	const swapResult = result.right

	if (approvalToFinalize) {
		writeAuditLog({
			userId: 0,
			orgId,
			agentId: agentIdentifier,
			eventType: 'approval.consumed',
			details: { approvalId: approvalToFinalize.id, swapId: swapResult.swap_id },
		})
	}

	return c.json({
		success: true,
		swap_id: swapResult.swap_id,
		status: swapResult.status,
		tx_hash: swapResult.tx_hash,
		// No replay marker is returned by /internal/agent/execute-swap today, so an idempotent
		// replay of an earlier custody swap with a session_execution payload would still say
		// 'session_key'. TODO: gate on a replay marker once Python returns one.
		execution: sessionExecution ? 'session_key' : 'custody_signer',
		tracking: {
			poll_url: `/v1/agent/swap/status/${swapResult.swap_id}`,
			webhook_note: agent.callbackUrl
				? 'You will receive webhook notifications at your callback_url'
				: 'Set callback_url via PATCH /v1/agent/me to receive webhook notifications',
		},
	})
})

// GET /v1/agent/swap/status/:swapId - Get swap status
agentRoutes.get('/swap/status/:swapId', async (c) => {
	const agent = c.get('agent')
	const swapId = parseInt(c.req.param('swapId'), 10)

	if (isNaN(swapId)) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid swap ID')
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb

			const rows = yield* Effect.tryPromise({
				try: () =>
					db
						.select()
						.from(swapTransactions)
						.where(and(eq(swapTransactions.id, swapId), eq(swapTransactions.agentId, agent.id)))
						.limit(1),
				catch: (e) => new Error(`Database error: ${e}`),
			})

			const s = rows[0]
			if (!s) {
				return yield* Effect.fail(new ValidationError({ message: 'Swap not found' }))
			}
			return {
				swap_id: s.id,
				status: s.status,
				tx_hash: s.txHash,
				from_chain: s.fromChain,
				to_chain: s.toChain,
				from_token: s.fromToken,
				to_token: s.toToken,
				from_amount: s.fromAmount,
				to_amount: s.toAmount,
				error_message: s.errorMessage,
				created_at: s.createdAt,
				completed_at: s.completedAt,
			}
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ success: true, ...result.right })
})

// GET /v1/agent/swaps - Paginated swap history for agent
agentRoutes.get('/swaps', async (c) => {
	const agent = c.get('agent')

	const statusFilter = c.req.query('status')
	const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '20', 10) || 20, 1), 100)
	const offset = Math.max(parseInt(c.req.query('offset') || '0', 10) || 0, 0)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb

			const conditions = [eq(swapTransactions.agentId, agent.id)]
			if (statusFilter) {
				conditions.push(eq(swapTransactions.status, statusFilter))
			}

			const rows = yield* Effect.tryPromise({
				try: () =>
					db
						.select()
						.from(swapTransactions)
						.where(and(...conditions))
						.orderBy(desc(swapTransactions.createdAt))
						.limit(limit)
						.offset(offset),
				catch: (e) => new Error(`Database error: ${e}`),
			})

			const countRows = yield* Effect.tryPromise({
				try: () =>
					db
						.select({ count: sql<number>`count(*)` })
						.from(swapTransactions)
						.where(and(...conditions)),
				catch: (e) => new Error(`Database error: ${e}`),
			})

			const total = countRows[0]?.count ?? 0

			return {
				swaps: rows.map((s) => ({
					swap_id: s.id,
					status: s.status,
					tx_hash: s.txHash,
					from_chain: s.fromChain,
					to_chain: s.toChain,
					from_token: s.fromToken,
					to_token: s.toToken,
					from_amount: s.fromAmount,
					to_amount: s.toAmount,
					created_at: s.createdAt,
					completed_at: s.completedAt,
				})),
				pagination: {
					total,
					limit,
					offset,
					has_more: offset + limit < total,
				},
			}
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ success: true, ...result.right })
})

// ===========================================
// TOKEN PRICES
// ===========================================

// GET /v1/agent/prices - Get token prices
agentRoutes.get('/prices', async (c) => {
	const symbolsParam = c.req.query('symbols')
	if (!symbolsParam) {
		return c.json(
			{
				success: false,
				error: 'Missing required query parameter: symbols',
				error_code: 'VALIDATION_ERROR',
				hint: 'GET /v1/agent/prices?symbols=ETH,SOL,USDC',
				supported: SUPPORTED_PRICE_SYMBOLS,
			},
			400,
		)
	}

	const symbols = symbolsParam
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean)
	if (symbols.length === 0 || symbols.length > 20) {
		return c.json(
			{
				success: false,
				error: 'Provide 1-20 comma-separated symbols',
				error_code: 'VALIDATION_ERROR',
			},
			400,
		)
	}

	const prices = await fetchTokenPrices(symbols)
	const unknownSymbols = symbols.filter((s) => !prices[s.toUpperCase()]).map((s) => s.toUpperCase())

	return c.json({
		success: true,
		prices,
		...(unknownSymbols.length > 0 && { unknown_symbols: unknownSymbols }),
	})
})

// ===========================================
// TOKEN SEARCH / LISTING
// ===========================================

// GET /v1/agent/tokens - List available tokens per chain
agentRoutes.get('/tokens', async (c) => {
	const chainParam = c.req.query('chain')
	const searchParam = c.req.query('search')?.toUpperCase()

	const buildTokenList = (chainId: number, tokens: Record<string, string>) => {
		let entries = Object.entries(tokens).map(([symbol, address]) => ({
			symbol,
			address,
			// On-chain table (COMMON_TOKEN_DECIMALS); the old symbol guess reported
			// BSC USDC/USDT as 6dp (they're 18), WBTC as 18 (8), pathUSD/USDG/USDT0 as 18 (6).
			decimals: commonTokenDecimals(chainId, symbol) ?? 18,
		}))
		if (searchParam) {
			entries = entries.filter((t) => t.symbol.includes(searchParam))
		}
		return entries
	}

	if (chainParam) {
		const lower = chainParam.toLowerCase().trim()

		// Handle Solana
		if (lower === 'solana' || lower === 'sol') {
			let tokens = Object.entries(SOLANA_TOKENS).map(([symbol, info]) => ({
				symbol,
				address: info.address,
				decimals: info.decimals,
			}))
			if (searchParam) {
				tokens = tokens.filter((t) => t.symbol.includes(searchParam))
			}
			return c.json({
				success: true,
				chain: 'Solana',
				chain_id: 'solana',
				tokens,
			})
		}

		// EVM chain
		const chainInfo = CHAINS[lower]
		if (!chainInfo) {
			return c.json(
				{
					success: false,
					error: `Unknown chain: ${chainParam}`,
					error_code: 'CHAIN_UNSUPPORTED',
					supported: [...new Set(Object.values(CHAINS).map((c) => c.key)), 'solana'],
				},
				400,
			)
		}

		const chainTokens = COMMON_TOKENS[chainInfo.id] || {}
		return c.json({
			success: true,
			chain: chainInfo.name,
			chain_id: chainInfo.id,
			tokens: buildTokenList(chainInfo.id, chainTokens),
		})
	}

	// No chain param — return all
	const chains: Array<{
		chain: string
		chain_id: number | string
		tokens: Array<{ symbol: string; address: string; decimals: number }>
	}> = []

	for (const [chainId, tokens] of Object.entries(COMMON_TOKENS)) {
		const id = parseInt(chainId, 10)
		const name = CHAIN_NAMES[id] || `Chain ${id}`
		chains.push({
			chain: name,
			chain_id: id,
			tokens: buildTokenList(id, tokens),
		})
	}

	// Add Solana
	let solanaTokens = Object.entries(SOLANA_TOKENS).map(([symbol, info]) => ({
		symbol,
		address: info.address,
		decimals: info.decimals,
	}))
	if (searchParam) {
		solanaTokens = solanaTokens.filter((t) => t.symbol.includes(searchParam))
	}
	chains.push({ chain: 'Solana', chain_id: 'solana' as any, tokens: solanaTokens })

	return c.json({ success: true, chains })
})

// ===========================================
// WALLETS (GET)
// ===========================================

// GET /v1/agent/wallets - List agent wallets
agentRoutes.get('/wallets', async (c) => {
	const agent = c.get('agent')
	const metadata = (agent.metadata as Record<string, unknown>) || {}

	const wallets: Array<{ address: string; chain_type: WalletChainType; supported_chains: string[] }> = []
	const evmAddress = metadata[WALLET_CHAIN_CONFIG.evm.addressKey]
	if (typeof evmAddress === 'string' && evmAddress) {
		wallets.push({
			address: evmAddress,
			chain_type: 'evm',
			supported_chains: [
				'ethereum',
				'polygon',
				'arbitrum',
				'optimism',
				'base',
				'bsc',
				'avalanche',
			],
		})
	}
	const solanaAddress = metadata[WALLET_CHAIN_CONFIG.solana.addressKey]
	if (typeof solanaAddress === 'string' && solanaAddress) {
		wallets.push({
			address: solanaAddress,
			chain_type: 'solana',
			supported_chains: [...SUPPORTED_SOLANA_WALLET_CHAINS],
		})
	}

	if (wallets.length === 0) {
		return c.json({
			success: true,
			wallets: [],
			hint: 'Create a wallet with POST /v1/agent/wallets',
		})
	}

	return c.json({
		success: true,
		wallets,
	})
})

// ===========================================
// WALLET POLICIES (Turnkey)
// ===========================================

// Agent-created policies are name-prefixed so the delete endpoint can distinguish
// them from admin/guardrail policies (spending caps, whitelists) that an agent must
// not be able to remove.
const AGENT_POLICY_PREFIX = 'agent-'
const MAX_AGENT_POLICIES = 20
const MAX_POLICY_ADDRESSES = 50

const POLICY_LIMITS_NOTE =
	'Limits: caps only the native-token value (wei) of each transaction; does not cap ERC-20 amounts, is not a time-window limit, and the same agent key can delete it, so it guards against runaway logic, not a compromised key.'

/** Truthful enforcement metadata attached to created/listed policies. */
function policyTruth(kind: 'spending_limit' | 'whitelist') {
	return kind === 'spending_limit'
		? { enforced: true, scope: 'native_value_per_transaction', note: POLICY_LIMITS_NOTE }
		: {
				enforced: false,
				note: 'Recorded only: address whitelists are stored but not enforced yet (tx.to is the router/approval target, not the bought token).',
			}
}

// POST /v1/agent/wallet/policy - Create a Turnkey policy for agent wallet
agentRoutes.post('/wallet/policy', async (c) => {
	const agent = c.get('agent')
	const body = await c.req.json()
	const parsed = CreatePolicySchema.safeParse(body)
	if (!parsed.success) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid request', { details: formatZodErrors(parsed.error) })
	}

	const metadata = (agent.metadata || {}) as Record<string, unknown>
	const subOrgId = metadata.wallet_sub_org_id as string
	if (!subOrgId) {
		return agentError(c, 400, 'WALLET_NOT_FOUND', 'No managed wallet found', { hint: 'Create a wallet first' })
	}

	const { type, params } = parsed.data

	// MONEY-PATH: the Turnkey condition below is a PER-TRANSACTION cap
	// (eth.value <= N). Nothing sums spend across a window, so accepting
	// timeWindowSeconds would give a false sense of safety. Reject it.
	if (params.timeWindowSeconds !== undefined) {
		return agentError(
			c,
			400,
			'VALIDATION_ERROR',
			'timeWindowSeconds is not supported: spending_limit is a per-transaction cap only (native value in wei). Aggregate per-window limits are not enforced.',
			{ hint: 'Omit timeWindowSeconds and set maxAmountWei as the per-transaction maximum.' },
		)
	}
	if (type === 'spending_limit' && !params.maxAmountWei) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'maxAmountWei is required for spending_limit')
	}
	// Turnkey ints are i128 (~1.7e38): reject anything that cannot be stored.
	if (type === 'spending_limit' && !weiFitsTurnkey(params.maxAmountWei!)) {
		return agentError(
			c,
			400,
			'VALIDATION_ERROR',
			`maxAmountWei must be a decimal integer of 1-${MAX_WEI_DIGITS} digits and at most 2^127-1`,
		)
	}
	if (type === 'whitelist' && (!params.allowedAddresses || params.allowedAddresses.length === 0)) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'allowedAddresses is required for whitelist')
	}
	if (type === 'whitelist' && params.allowedAddresses!.length > MAX_POLICY_ADDRESSES) {
		return agentError(c, 400, 'VALIDATION_ERROR', `allowedAddresses accepts at most ${MAX_POLICY_ADDRESSES} entries`)
	}
	// Stored EIP-55 checksummed (Turnkey compares addresses case-sensitively).
	// isAddress(strict:false) validates 20-byte hex regardless of input casing.
	let checksummed: string[] = []
	if (type === 'whitelist') {
		if (!params.allowedAddresses!.every((a) => isAddress(a, { strict: false }))) {
			return agentError(c, 400, 'VALIDATION_ERROR', 'allowedAddresses must be valid 20-byte hex EVM addresses')
		}
		checksummed = [...new Set(params.allowedAddresses!.map((a) => getAddress(a)))]
	}

	// Turnkey policy names are labels that must be unique within the sub-org, so
	// every created policy gets a unique, readable name. Both the list and delete
	// endpoints match on AGENT_POLICY_PREFIX only, so this stays compatible.
	// Semantics: each call ADDS a policy. spending_limit policies are EFFECT_DENY
	// conditions, so all of them are enforced and the strictest cap wins.
	// whitelist policies are EFFECT_ALLOW, so multiple whitelists union.
	const uniq = randomBytes(3).toString('hex')
	// Type/name collision guard: only spending_limit may carry the spending-limit
	// name prefix (the cap is derived from it + stored condition); a whitelist can
	// never be named so it is read as a cap.
	const generatedName =
		type === 'spending_limit'
			? `${AGENT_POLICY_PREFIX}spending-limit-${params.maxAmountWei}-${uniq}`
			: `${AGENT_POLICY_PREFIX}whitelist-${checksummed.length}-${uniq}`
	if ((type === 'spending_limit') !== generatedName.startsWith(`${AGENT_POLICY_PREFIX}spending-limit`)) {
		return agentError(c, 500, 'INTERNAL', 'Policy name collision; request rejected')
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const turnkeyService = yield* TurnkeyService

			yield* turnkeyService.verifyAgentWallet(agent.id, subOrgId, String(metadata.wallet_address), 'evm')
			const existing = yield* turnkeyService.listPolicies(subOrgId)
			if (existing.filter((p) => p.policyName.startsWith(AGENT_POLICY_PREFIX)).length >= MAX_AGENT_POLICIES) {
				return { limitReached: true as const }
			}

			if (type === 'spending_limit') {
				// DENY when value exceeds N (the correct polarity for a cap). NOTE:
				// Turnkey does not evaluate this today (root quorum); the API enforces
				// the cap itself — see enforceAgentNativeCap.
				const condition = `eth.tx.value > ${params.maxAmountWei}`
				const policyId = yield* turnkeyService.createPolicy(
					subOrgId,
					`${AGENT_POLICY_PREFIX}spending-limit-${params.maxAmountWei}-${uniq}`,
					'EFFECT_DENY',
					condition,
				)
				return { policyId, type, condition, ...policyTruth('spending_limit') }
			} else {
				const addresses = checksummed.map((a) => `'${a}'`).join(', ') // Turnkey strings are single-quoted only
				const condition = `eth.tx.to in [${addresses}]`
				const policyId = yield* turnkeyService.createPolicy(
					subOrgId,
					`${AGENT_POLICY_PREFIX}whitelist-${checksummed.length}-${uniq}`,
					'EFFECT_ALLOW',
					condition,
				)
				return { policyId, type, condition, ...policyTruth('whitelist') }
			}
		})
	)

	invalidateCachedCap(subOrgId)

	if (Either.isLeft(result)) {
		// Log upstream detail server-side only; never echo it to the caller.
		logger.error({ event: 'wallet_policy_create_failed', agentId: agentIdentifierOf(agent), error: result.left.message }, '[policy] create failed')
		const code = (result.left.cause as { code?: unknown } | undefined)?.code
		// Turnkey exposes a gRPC status code (TurnkeyRequestError.code): 6 = ALREADY_EXISTS.
		if (code === 6) {
			return agentError(c, 409, 'VALIDATION_ERROR', 'A policy with this name already exists. Retry the request.')
		}
		return agentError(c, 503, 'UPSTREAM_ERROR', 'Wallet policy service error. Please retry later.') // 503 not 502: the edge replaces 502 bodies with its own HTML page
	}
	if ('limitReached' in result.right) {
		return agentError(c, 400, 'VALIDATION_ERROR', `At most ${MAX_AGENT_POLICIES} policies per wallet. Delete one first.`)
	}

	return c.json({ success: true, policy: result.right })
})

// GET /v1/agent/wallet/policies - List policies for agent wallet
agentRoutes.get('/wallet/policies', async (c) => {
	const agent = c.get('agent')
	const metadata = (agent.metadata || {}) as Record<string, unknown>
	const subOrgId = metadata.wallet_sub_org_id as string
	if (!subOrgId) {
		return agentError(c, 400, 'WALLET_NOT_FOUND', 'No managed wallet found', { hint: 'Create a wallet first' })
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const turnkeyService = yield* TurnkeyService
			return yield* turnkeyService.listPolicies(subOrgId)
		})
	)

	if (Either.isLeft(result)) {
		logger.error({ event: 'wallet_policy_list_failed', agentId: agentIdentifierOf(agent), error: result.left.message }, '[policy] list failed')
		return agentError(c, 503, 'UPSTREAM_ERROR', 'Wallet policy service error. Please retry later.') // 503 not 502: the edge replaces 502 bodies with its own HTML page
	}

	const policies = result.right.map((p) => {
		const isCap = p.policyName.startsWith(`${AGENT_POLICY_PREFIX}spending-limit`)
		const isWl = p.policyName.startsWith(`${AGENT_POLICY_PREFIX}whitelist`)
		return isCap ? { ...p, ...policyTruth('spending_limit') } : isWl ? { ...p, ...policyTruth('whitelist') } : p
	})
	return c.json({ success: true, policies })
})

// DELETE /v1/agent/wallet/policy/:policyId - Delete a policy
agentRoutes.delete('/wallet/policy/:policyId', async (c) => {
	const agent = c.get('agent')
	const policyId = c.req.param('policyId')
	const metadata = (agent.metadata || {}) as Record<string, unknown>
	const subOrgId = metadata.wallet_sub_org_id as string
	if (!subOrgId) {
		return agentError(c, 400, 'WALLET_NOT_FOUND', 'No managed wallet found', { hint: 'Create a wallet first' })
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const turnkeyService = yield* TurnkeyService
			// Only allow deleting agent-created policies. An agent must not be able to
			// remove admin/guardrail policies (spending caps, address whitelists) on its
			// own sub-org and then swap freely. Identify by the agent name-prefix.
			yield* turnkeyService.verifyAgentWallet(agent.id, subOrgId, String(metadata.wallet_address), 'evm')
			const policies = yield* turnkeyService.listPolicies(subOrgId)
			const target = policies.find((p) => p.policyId === policyId)
			if (!target) {
				return yield* Effect.fail(new ValidationError({ message: 'Policy not found' }))
			}
			if (!target.policyName.startsWith(AGENT_POLICY_PREFIX)) {
				return yield* Effect.fail(
					new ValidationError({ message: 'Cannot delete a protected (non-agent) policy' }),
				)
			}
			return yield* turnkeyService.deletePolicy(subOrgId, policyId)
		})
	)

	// Drop the cached cap whether or not the delete succeeded (cheap, safe).
	invalidateCachedCap(subOrgId)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({ success: true, deleted: true })
})

// ===========================================
// SPEND POLICIES (evaluated by this API, not by Turnkey)
// ===========================================
//
// The org-less `policies` rows PolicyService evaluates for this agent. They sit
// beside the wallet policies above and the on-chain wallet session: every layer
// is checked, the strictest wins. What this one adds: USD limits (ERC-20 amounts
// included), rolling totals, chain/token lists, slippage and human approval.
//
// Scope: rows on the calling agent only (organization_id IS NULL AND agent_id =
// this agent). Organization rows are never listed or touched here.

const SPEND_POLICY_ENFORCEMENT =
	'Checked by the Suwappu API before a transaction is built, on POST /v1/agent/swap, POST /v1/agent/swap/execute, the MCP execute_swap tool, and Suwappu Bank transfers and currency exchange by this agent. ' +
	'Hard limit for the managed wallet, whose swaps only this API can sign; advisory for a wallet you sign with yourself. ' +
	'Not covered: prediction-market orders, Suwappu Bank earn and credit, and the unsigned transaction data that quote endpoints return. ' +
	'Caps count transactions approved for building, whether or not they settle. Solana swaps are priced from the token sold; one that cannot be priced (a token outside the known list, or the price feed is down) is blocked by any USD limit. ' +
	'An agent token can always add a policy. While the agent has no linked owner it can also remove or replace them, so they guard against runaway logic, not a compromised key. Once an owner is linked, only the owner can remove one.'

/** Chain keys a policy may name; numeric EVM ids are accepted and stored as keys. */
const KNOWN_CHAIN_KEYS = new Set<string>([...Object.values(CHAIN_ID_TO_KEY), 'solana'])

type SpendPolicyRow = typeof policies.$inferSelect

function spendPolicyView(p: SpendPolicyRow) {
	return {
		id: p.id,
		name: p.name,
		enabled: p.enabled,
		priority: p.priority,
		max_tx_usd: p.maxTxUsd,
		max_slippage_bps: p.maxSlippageBps,
		max_gas_usd: p.maxGasUsd,
		daily_cap_usd: p.dailyCapUsd,
		session_cap_usd: p.sessionCapUsd,
		max_tx_per_hour: p.maxTxPerHour,
		allowed_chains: p.allowedChains,
		blocked_chains: p.blockedChains,
		allowed_tokens: p.allowedTokens,
		blocked_tokens: p.blockedTokens,
		allowed_contracts: p.allowedContracts,
		destination_allowlist: p.destinationAllowlist,
		approval_mode: p.approvalMode,
		require_approval_above_usd: p.requireApprovalAboveUsd,
		expires_at: p.expiresAt ? p.expiresAt.toISOString() : null,
		created_at: p.createdAt.toISOString(),
		updated_at: p.updatedAt.toISOString(),
	}
}

const ownSpendPolicies = (agentId: string) =>
	and(isNull(policies.organizationId), eq(policies.agentId, agentId))

/** 403 when an agent key tries to drop a limit its linked owner relies on. */
function ownerOnlyPolicyChange(c: Context, agentId: string, policyIds: string[]) {
	writeAuditLog({
		userId: 0,
		orgId: null,
		agentId,
		eventType: 'policy.spend_policy_change_refused',
		details: { policyIds },
	})
	return agentError(c, 403, 'POLICY_VIOLATION', 'This agent has a linked owner, so its own key can add spend policies but not remove or replace them.', {
		hint: 'The owner can remove one while signed in: DELETE /v1/agent/owner/policies/{id}. To tighten limits, add a policy without replaces; the strictest one wins.',
	})
}

/** Log the cause server-side; never echo a database error to the caller. */
function spendPolicyDbError(c: Context, agentId: string, op: string, error: unknown) {
	logger.error({ event: 'spend_policy_failed', op, agentId, error: String(error) }, '[policy] spend policy request failed')
	return agentError(c, 500, 'INTERNAL', 'Could not read or change spend policies. Nothing was changed; retry shortly.')
}

// GET /v1/agent/policies - This agent's own spend policies
agentRoutes.get('/policies', async (c) => {
	const agentId = agentIdentifierOf(c.get('agent'))
	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () =>
					db.select().from(policies).where(ownSpendPolicies(agentId)).orderBy(policies.priority, desc(policies.createdAt)),
				catch: (e) => new Error(String(e)),
			})
		}),
	)
	if (Either.isLeft(result)) return spendPolicyDbError(c, agentId, 'list', result.left)
	return c.json({
		success: true,
		policies: result.right.map(spendPolicyView),
		enforcement: SPEND_POLICY_ENFORCEMENT,
	})
})

// POST /v1/agent/policies - Install a spend policy on this agent
agentRoutes.post('/policies', async (c) => {
	const agent = c.get('agent')
	const agentId = agentIdentifierOf(agent)
	const body = await c.req.json().catch(() => null)
	const parsed = CreateSpendPolicySchema.safeParse(body)
	if (!parsed.success) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid request', { details: formatZodErrors(parsed.error) })
	}
	const p = parsed.data
	const list = (xs: string[] | undefined, map: (s: string) => string) =>
		xs ? Array.from(new Set(xs.map(map))) : null
	const lower = (s: string) => s.toLowerCase()
	const allowedChains = list(p.allowed_chains, canonicalChain)
	const blockedChains = list(p.blocked_chains, canonicalChain)
	// A misspelled chain in an allow-list would block every trade; in a block-list
	// it would block nothing. Refuse it instead of storing it.
	const unknown = [...(allowedChains ?? []), ...(blockedChains ?? [])].filter((k) => !KNOWN_CHAIN_KEYS.has(k))
	if (unknown.length > 0) {
		return agentError(c, 400, 'CHAIN_UNSUPPORTED', `Unknown chain in allowed_chains/blocked_chains: ${unknown.join(', ')}`, {
			hint: 'Use chain keys such as base, arbitrum, ethereum, solana, or a numeric EVM chain id',
		})
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () =>
					db.transaction(async (tx) => {
						// Serialize installs for this agent so the row limit holds.
						await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agent:${agentId}`})::bigint)`)
						const existing = await tx.select({ id: policies.id }).from(policies).where(ownSpendPolicies(agentId))
						const retiring = existing.filter((row) => p.replaces?.includes(row.id)).map((row) => row.id)
						if (retiring.length > 0 && agent.ownerUserId != null) return { ownerOnly: retiring }
						if (existing.length - retiring.length >= MAX_AGENT_POLICIES) return null
						if (retiring.length > 0) {
							await tx.delete(policies).where(and(ownSpendPolicies(agentId), inArray(policies.id, retiring)))
						}
						const [row] = await tx
							.insert(policies)
							.values({
								organizationId: null,
								agentId,
								name: p.name,
								priority: p.priority ?? 100,
								maxTxUsd: p.max_tx_usd ?? null,
								maxSlippageBps: p.max_slippage_bps ?? null,
								maxGasUsd: p.max_gas_usd ?? null,
								dailyCapUsd: p.daily_cap_usd ?? null,
								sessionCapUsd: p.session_cap_usd ?? null,
								maxTxPerHour: p.max_tx_per_hour ?? null,
								allowedChains,
								blockedChains,
								allowedTokens: list(p.allowed_tokens, lower),
								blockedTokens: list(p.blocked_tokens, lower),
								allowedContracts: list(p.allowed_contracts, lower),
								destinationAllowlist: list(p.destination_allowlist, lower),
								approvalMode: p.approval_mode ?? 'above_limit',
								requireApprovalAboveUsd: p.require_approval_above_usd ?? null,
								expiresAt: p.expires_at ? new Date(p.expires_at) : null,
							})
							.returning()
						if (!row) throw new Error('policy insert returned no row')
						return { row, retired: retiring }
					}),
				catch: (e) => new Error(String(e)),
			})
		}),
	)
	if (Either.isLeft(result)) return spendPolicyDbError(c, agentId, 'create', result.left)
	if (result.right === null) {
		return agentError(c, 400, 'VALIDATION_ERROR', `At most ${MAX_AGENT_POLICIES} spend policies per agent. Remove or replace one first; if the agent has a linked owner, only the owner can.`)
	}
	if ('ownerOnly' in result.right && result.right.ownerOnly) return ownerOnlyPolicyChange(c, agentId, result.right.ownerOnly)
	const { row, retired } = result.right
	writeAuditLog({
		userId: 0,
		orgId: null,
		agentId,
		eventType: 'policy.spend_policy_created',
		details: { policyId: row.id, retired, body: p },
	})
	return c.json({ success: true, policy: spendPolicyView(row), replaced: retired, enforcement: SPEND_POLICY_ENFORCEMENT }, 201)
})

// DELETE /v1/agent/policies/:id - Remove one of this agent's own spend policies
agentRoutes.delete('/policies/:id', async (c) => {
	const agent = c.get('agent')
	const agentId = agentIdentifierOf(agent)
	const id = c.req.param('id')
	if (!z.string().uuid().safeParse(id).success) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Policy id must be a UUID')
	}
	if (agent.ownerUserId != null) return ownerOnlyPolicyChange(c, agentId, [id])
	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () =>
					db.delete(policies).where(and(ownSpendPolicies(agentId), eq(policies.id, id))).returning({ id: policies.id }),
				catch: (e) => new Error(String(e)),
			})
		}),
	)
	if (Either.isLeft(result)) return spendPolicyDbError(c, agentId, 'delete', result.left)
	if (result.right.length === 0) return agentError(c, 404, 'NOT_FOUND', 'No spend policy with that id on this agent')
	writeAuditLog({
		userId: 0,
		orgId: null,
		agentId,
		eventType: 'policy.spend_policy_deleted',
		details: { policyId: id },
	})
	return c.json({ success: true, deleted: true, id })
})

/** Agent-scoped rows of every agent linked to this user; never organization rows. */
const ownedSpendPolicies = (db: DbClient, userId: number) =>
	and(
		isNull(policies.organizationId),
		inArray(
			policies.agentId,
			db.select({ id: sql<string>`${agents.uuid}::text` }).from(agents).where(eq(agents.ownerUserId, userId)),
		),
	)

// GET /v1/agent/owner/policies - owner (signed in) lists spend policies on their linked agents
agentRoutes.get('/owner/policies', async (c) => {
	const { userId } = c.get('authUser')
	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () => db.select().from(policies).where(ownedSpendPolicies(db, userId)).orderBy(policies.agentId, policies.priority),
				catch: (e) => new Error(String(e)),
			})
		}),
	)
	if (Either.isLeft(result)) return spendPolicyDbError(c, `owner:${userId}`, 'owner_list', result.left)
	return c.json({
		success: true,
		policies: result.right.map((p) => ({ agent_id: p.agentId, ...spendPolicyView(p) })),
	})
})

// DELETE /v1/agent/owner/policies/:id - owner (signed in) removes a spend policy from an agent linked to them
agentRoutes.delete('/owner/policies/:id', async (c) => {
	const { userId } = c.get('authUser')
	const id = c.req.param('id')
	if (!z.string().uuid().safeParse(id).success) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Policy id must be a UUID')
	}
	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () =>
					db.delete(policies).where(and(eq(policies.id, id), ownedSpendPolicies(db, userId))).returning({ agentId: policies.agentId }),
				catch: (e) => new Error(String(e)),
			})
		}),
	)
	if (Either.isLeft(result)) return spendPolicyDbError(c, `owner:${userId}`, 'owner_delete', result.left)
	const [removed] = result.right
	if (!removed) return agentError(c, 404, 'NOT_FOUND', 'No spend policy with that id on an agent linked to you')
	writeAuditLog({
		userId,
		orgId: null,
		agentId: removed.agentId,
		eventType: 'policy.spend_policy_deleted',
		details: { policyId: id, by: 'owner' },
	})
	return c.json({ success: true, deleted: true, id })
})

// ===========================================
// WEBHOOK EVENTS
// ===========================================

// GET /v1/agent/webhooks - List webhook events
agentRoutes.get('/webhooks', async (c) => {
	const agent = c.get('agent')

	const parsed = WebhookEventsQuerySchema.safeParse(c.req.query())
	if (!parsed.success) {
		return c.json(
			{
				success: false,
				error: 'Validation error',
				error_code: 'VALIDATION_ERROR',
				fields: formatZodErrors(parsed.error),
			},
			400,
		)
	}

	const { status, event_type, limit, offset } = parsed.data

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb

			const conditions = [eq(webhookEvents.agentId, agent.id)]
			if (status) {
				conditions.push(eq(webhookEvents.status, status))
			}
			if (event_type) {
				conditions.push(eq(webhookEvents.eventType, event_type))
			}

			const rows = yield* Effect.tryPromise({
				try: () =>
					db
						.select()
						.from(webhookEvents)
						.where(and(...conditions))
						.orderBy(desc(webhookEvents.createdAt))
						.limit(limit)
						.offset(offset),
				catch: (e) => new Error(`Database error: ${e}`),
			})

			const countRows = yield* Effect.tryPromise({
				try: () =>
					db
						.select({ count: sql<number>`count(*)` })
						.from(webhookEvents)
						.where(and(...conditions)),
				catch: (e) => new Error(`Database error: ${e}`),
			})

			const total = countRows[0]?.count ?? 0

			return {
				events: rows.map((ev) => ({
					id: ev.id,
					event_type: ev.eventType,
					status: ev.status,
					attempts: ev.attempts,
					last_error: ev.lastError,
					response_status: ev.responseStatus,
					callback_url: ev.callbackUrl,
					created_at: ev.createdAt,
					delivered_at: ev.deliveredAt,
				})),
				pagination: {
					total,
					limit,
					offset,
					has_more: offset + limit < total,
				},
			}
		}),
	)

	if (Either.isLeft(result)) {
		const { status: errStatus, body } = mapErrorToResponse(result.left)
		return c.json(body, errStatus)
	}

	return c.json({ success: true, ...result.right })
})

// POST /v1/agent/webhooks/test - Test webhook delivery
agentRoutes.post('/webhooks/test', async (c) => {
	const agent = c.get('agent')

	if (!agent.callbackUrl) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'No callback_url configured', {
			hint: 'Set callback_url via PATCH /v1/agent/me first',
		})
	}

	// Extract raw API key from Authorization header for signing
	const rawApiKey = c.req.header('Authorization')!.slice(7)
	const signingKey = crypto.createHash('sha256').update(rawApiKey).digest()

	const testPayload = {
		event: 'webhook.test',
		timestamp: new Date().toISOString(),
		data: {
			message: 'Test webhook from Suwappu',
			agent_id: agent.uuid,
		},
	}

	const jsonBody = JSON.stringify(testPayload)
	const deliveryId = crypto.randomUUID()
	const timestamp = Math.floor(Date.now() / 1000).toString()
	const signature = crypto.createHmac('sha256', signingKey).update(jsonBody).digest('hex')

	// Re-validate the stored callback URL right before fetching so a URL that now
	// points at a private/metadata endpoint returns a clean 400 (policy error)
	// rather than a generic connection failure.
	try {
		await assertUrlSafeForFetch(agent.callbackUrl)
	} catch (err) {
		return c.json(
			{
				success: false,
				callback_url: agent.callbackUrl,
				error: err instanceof Error ? err.message : 'callback_url is not allowed',
			},
			400,
		)
	}

	// safeFetch re-resolves+validates and PINS the socket to that exact vetted IP,
	// so the HTTP client cannot re-resolve to a freshly-rebound private address
	// (closes the TOCTOU DNS-rebinding window left by validate-then-fetch).
	const startTime = Date.now()
	try {
		const res = await safeFetch(agent.callbackUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-Suwappu-Event': 'webhook.test',
				'X-Suwappu-Delivery': deliveryId,
				'X-Suwappu-Timestamp': timestamp,
				'X-Suwappu-Signature': signature,
			},
			body: jsonBody,
			timeoutMs: 10000,
		})

		return c.json({
			success: true,
			callback_url: agent.callbackUrl,
			status_code: res.status,
			response_time_ms: Date.now() - startTime,
		})
	} catch (err) {
		return c.json({
			success: false,
			callback_url: agent.callbackUrl,
			error: err instanceof Error ? err.message : 'Connection failed',
			response_time_ms: Date.now() - startTime,
		})
	}
})

// ===========================================
// API KEY ROTATION
// ===========================================

// POST /v1/agent/keys/rotate - Rotate API key
agentRoutes.post('/keys/rotate', async (c) => {
	const agent = c.get('agent')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			return yield* agentService.rotateApiKey(agent.id)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({
		success: true,
		api_key: result.right.apiKey,
		message: 'API key rotated. Save this key — the old key is now invalid.',
	})
})

// ===========================================
// AGENT LIFECYCLE
// ===========================================

// POST /v1/agent/me/deactivate - Deactivate agent
agentRoutes.post('/me/deactivate', async (c) => {
	const agent = c.get('agent')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			return yield* agentService.deactivateAgent(agent.id)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({
		success: true,
		message: 'Agent deactivated. Use POST /v1/agent/reactivate to restore.',
	})
})

// POST /v1/agent/reactivate - Reactivate agent (uses allow-inactive auth)
agentRoutes.post('/reactivate', async (c) => {
	const agent = c.get('agent')

	if (agent.isActive) {
		return c.json({
			success: true,
			message: 'Agent is already active.',
		})
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			return yield* agentService.reactivateAgent(agent.id)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.json({
		success: true,
		message: 'Agent reactivated.',
	})
})

// DELETE /v1/agent/me - Permanently delete agent
agentRoutes.delete('/me', async (c) => {
	const agent = c.get('agent')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const agentService = yield* AgentService
			yield* agentService.deleteAgent(agent.id)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	return c.body(null, 204)
})

// ===========================================
// BILLING / PAY-PER-CALL METERING
// ===========================================

const BYPASS_TIERS_DOC = Array.from(BYPASS_TIERS)

// GET /v1/agent/billing - Current credit balance, usage, tier, cost weights
agentRoutes.get('/billing', async (c) => {
	const agent = c.get('agent')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			const db = yield* requireDb
			const rows = yield* Effect.tryPromise({
				try: () =>
					db.select().from(agentCredits).where(eq(agentCredits.agentId, agent.id)).limit(1),
				catch: (e) => new Error(`Database error: ${e}`),
			})
			return { credit: rows[0] ?? null, meteringEnabled: env.AGENT_METERING_ENABLED === 'true' }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	const { credit, meteringEnabled } = result.right
	const tier = agent.rateLimitTier || 'free'

	return c.json({
		success: true,
		agent_id: agent.uuid,
		tier,
		metering_enabled: meteringEnabled,
		// Tiers that bypass metering entirely (treated as paid / active subscription).
		bypass_tiers: BYPASS_TIERS_DOC,
		is_metered: !BYPASS_TIERS_DOC.includes(tier),
		credits: {
			balance: credit?.balance ?? 0,
			lifetime_purchased: credit?.lifetimePurchased ?? 0,
			lifetime_used: credit?.lifetimeUsed ?? 0,
		},
		credit_usd_value: CREDIT_USD_VALUE,
		cost_weights: COST_WEIGHTS,
		topup: {
			endpoint: 'POST /v1/agent/billing/topup',
			body: { txHash: '0x...', chain: 'base', amount: '<USDC amount paid>' },
			note: '1 credit ≈ $0.001 USD. Pay USDC to the collector address, then submit the txHash here.',
		},
		subscribe: {
			endpoint: 'POST /v1/agent/billing/subscribe',
			body: { txHash: '0x...', chain: 'base', amount: '<USDC paid>', tier: 'pro' },
			tier_prices_usd: TIER_PRICES_USD,
			period_days: SUBSCRIPTION_PERIOD_DAYS,
			note: 'Pay the tier price in USDC to the collector, then submit the txHash. Grants a PREPAID access window (no auto-renew) of unmetered API + MCP access; re-POST before expiry to extend (time stacks).',
			auto_renew: false,
			active: agent.subscriptionTier && agent.subscriptionExpiresAt && new Date(agent.subscriptionExpiresAt).getTime() > Date.now()
				? { tier: agent.subscriptionTier, expires_at: agent.subscriptionExpiresAt }
				: null,
		},
	})
})

// POST /v1/agent/billing/topup - Credit the agent's balance from an on-chain USDC payment.
// Idempotent on txHash (no double-credit). Body: { txHash, chain, amount }.
agentRoutes.post('/billing/topup', async (c) => {
	const agent = c.get('agent')

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	const parsed = TopupSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{ success: false, error: 'Validation error', error_code: 'VALIDATION_ERROR', fields: formatZodErrors(parsed.error) },
			400,
		)
	}

	const { txHash: rawTxHash, chain, amount } = parsed.data
	// Legacy rows may hold the bare / as-given spelling: CHECK against every variant,
	// WRITE only the canonical (0x + lowercase) form. Strictly additive (lib/txHash.ts).
	// Lowercased on BOTH sides: the queries below fold lower() over the stored
	// column, and txHashVariants carries the incoming value's own casing too.
	const txHashLookup = [...new Set(txHashVariants(rawTxHash).map((v) => v.toLowerCase()))]
	const txHash = ['solana', 'tron'].includes(chain.trim().toLowerCase()) ? rawTxHash.trim() : String(rpcTxHash(rawTxHash))
	if (!Number.isFinite(amount) || amount <= 0) {
		return c.json(
			{ success: false, error: 'amount must be a positive number (USDC)', error_code: 'VALIDATION_ERROR' },
			400,
		)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			const db = yield* requireDb

			// 1) Fast idempotency pre-check: already processed this txHash?
			const existing = yield* Effect.tryPromise({
				try: () =>
					db
						.select()
						.from(agentCreditTopups)
						// lower() on the STORED column, not just on the variants:
						// legacy rows were inserted with the client's own casing
						// (the old code wrote txHash unmodified), so an agent
						// holding a `0xAbC...` topup could resubmit `0xabc...`,
						// miss this pre-check AND miss the unique-target conflict.
						// Only consumed_payments currently stops that, which makes
						// this guard decorative without the fold. Needs a
						// lower(tx_hash) functional index to stay cheap.
						.where(inArray(sql`lower(${agentCreditTopups.txHash})`, txHashLookup))
						.limit(1),
				catch: (e) => new Error(`Database error: ${e}`),
			})
			if (existing[0]) {
				const balRows = yield* Effect.tryPromise({
					try: () =>
						db.select().from(agentCredits).where(eq(agentCredits.agentId, agent.id)).limit(1),
					catch: (e) => new Error(`Database error: ${e}`),
				})
				return {
					alreadyProcessed: true as const,
					creditsAdded: existing[0].creditsAdded,
					balance: balRows[0]?.balance ?? 0,
				}
			}

			// 2) Verify the on-chain USDC payment via the internal Python x402 verifier
			//    (same path mppAuth uses). If the internal API isn't configured, fail closed —
			//    we must never credit an unverified payment.
			if (!env.INTERNAL_API_KEY || !env.INTERNAL_API_URL) {
				return yield* Effect.fail(
					new ValidationError({ message: 'Payment verification is not configured' }),
				)
			}
			const collector = env.AGENT_METERING_COLLECTOR_ADDRESS || env.FEE_WALLET_EVM
			const internalUrl = env.INTERNAL_API_URL
			const internalKey = env.INTERNAL_API_KEY

			const verification = yield* Effect.tryPromise({
				try: () =>
					verifyX402Payment({
						internalUrl,
						internalKey,
						txHash,
						chain,
						expectedAmount: String(amount),
						expectedToken: 'USDC',
						expectedRecipient: collector,
					}),
				catch: (e) =>
					new ValidationError({ message: e instanceof Error ? e.message : String(e) }),
			})
			if (!verification.verified) {
				return yield* Effect.fail(
					new ValidationError({ message: verification.error || 'Payment not verified on-chain' }),
				)
			}

			// 2b) Sender-spoof defense: the on-chain payer MUST be this agent's own
			//     managed wallet. Otherwise an agent could credit itself with another
			//     user's inbound payment txHash.
			if (!assertSenderBound(verification.sender, [getAgentWalletAddress(agent)])) {
				return yield* Effect.fail(
					new ValidationError({
						message:
							'Payment sender does not match your managed wallet (sender-spoof rejected).',
					}),
				)
			}

			// 3) Credit atomically + idempotently inside a transaction. Consume the
			//    payment in the SHARED (chain, txHash) ledger FIRST — this is the global
			//    replay / cross-table double-redeem guard. If it's already consumed
			//    (any path) or a concurrent request wins the race, we credit nothing.
			const creditsAdded = amount / CREDIT_USD_VALUE

			const txResult = yield* Effect.tryPromise({
				try: () =>
					db.transaction(async (tx) => {
						const consumed = await consumePayment(tx, {
							chain,
							txHash,
							purpose: 'agent_topup',
							consumedBy: String(agent.id),
						})
						if (!consumed) {
							const balRows = await tx
								.select()
								.from(agentCredits)
								.where(eq(agentCredits.agentId, agent.id))
								.limit(1)
							return { credited: false, balance: balRows[0]?.balance ?? 0 }
						}

						const inserted = await tx
							.insert(agentCreditTopups)
							.values({ agentId: agent.id, txHash, chain, amountUsd: amount, creditsAdded })
							.onConflictDoNothing({ target: agentCreditTopups.txHash })
							.returning({ id: agentCreditTopups.id })

						if (inserted.length === 0) {
							// Lost the race — another request already processed this txHash.
							const balRows = await tx
								.select()
								.from(agentCredits)
								.where(eq(agentCredits.agentId, agent.id))
								.limit(1)
							return { credited: false, balance: balRows[0]?.balance ?? 0 }
						}

						// Upsert the credit balance (create row if first topup).
						const upserted = await tx
							.insert(agentCredits)
							.values({
								agentId: agent.id,
								balance: creditsAdded,
								lifetimePurchased: creditsAdded,
								lifetimeUsed: 0,
							})
							.onConflictDoUpdate({
								target: agentCredits.agentId,
								set: {
									balance: sql`${agentCredits.balance} + ${creditsAdded}`,
									lifetimePurchased: sql`${agentCredits.lifetimePurchased} + ${creditsAdded}`,
									updatedAt: new Date(),
								},
							})
							.returning({ balance: agentCredits.balance })

						return { credited: true, balance: upserted[0]?.balance ?? creditsAdded }
					}),
				catch: (e) => new Error(`Database error during topup: ${e}`),
			})

			// Normalize BOTH "already done" cases to a single idempotent no-op success
			// shape: the fast-path pre-check (existing topup row) AND the consume-loss /
			// race branches (credited:false) collapse to alreadyProcessed=true with
			// creditsAdded=0. The caller renders this as a success ("already credited"),
			// NOT a spurious error — a lost replay/race is a no-op, not a failure.
			return {
				alreadyProcessed: !txResult.credited,
				creditsAdded: txResult.credited ? creditsAdded : 0,
				balance: txResult.balance,
			}
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	const r = result.right
	return c.json({
		success: true,
		already_processed: r.alreadyProcessed,
		tx_hash: txHash,
		credits_added: r.creditsAdded,
		balance: r.balance,
		message: r.alreadyProcessed
			? 'This transaction was already credited (idempotent — no double-credit).'
			: `Credited ${r.creditsAdded} credits.`,
	})
})

// POST /v1/agent/billing/subscribe - Crypto-native subscription.
// Verifies an on-chain USDC payment >= the tier price and grants the agent a
// metering-bypass tier for SUBSCRIPTION_PERIOD_DAYS. Idempotent on txHash.
// Body: { txHash, chain, amount (USDC paid), tier }.
const SubscribeSchema = z.object({
	txHash: z.string().min(4).max(128),
	chain: z.string().min(2).max(32).default('base'),
	amount: z.number().positive(),
	tier: z.enum(['pro', 'premium', 'enterprise']),
})

agentRoutes.post('/billing/subscribe', async (c) => {
	const agent = c.get('agent')

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}

	const parsed = SubscribeSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{ success: false, error: 'Validation error', error_code: 'VALIDATION_ERROR', fields: formatZodErrors(parsed.error) },
			400,
		)
	}

	const { txHash: rawTxHash, chain, amount, tier } = parsed.data
	// Legacy rows may hold the bare / as-given spelling: CHECK against every variant,
	// WRITE only the canonical (0x + lowercase) form. Strictly additive (lib/txHash.ts).
	// Lowercased on BOTH sides: the queries below fold lower() over the stored
	// column, and txHashVariants carries the incoming value's own casing too.
	const txHashLookup = [...new Set(txHashVariants(rawTxHash).map((v) => v.toLowerCase()))]
	const txHash = ['solana', 'tron'].includes(chain.trim().toLowerCase()) ? rawTxHash.trim() : String(rpcTxHash(rawTxHash))
	const price = TIER_PRICES_USD[tier]
	if (price === undefined) {
		return c.json({ success: false, error: `Unknown tier: ${tier}`, error_code: 'VALIDATION_ERROR', purchasable: PURCHASABLE_TIERS }, 400)
	}
	if (amount + 1e-9 < price) {
		return c.json(
			{
				success: false,
				error: `Insufficient payment: ${tier} costs $${price}/30d, paid $${amount}`,
				error_code: 'INSUFFICIENT_CREDITS',
			},
			400,
		)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			const db = yield* requireDb

			// 1) Fast idempotency pre-check on the funding tx.
			const existing = yield* Effect.tryPromise({
				try: () =>
					// lower() on the stored column — see the agentCreditTopups
					// pre-check above for why the fold is load-bearing.
					db
						.select()
						.from(agentSubscriptions)
						.where(inArray(sql`lower(${agentSubscriptions.txHash})`, txHashLookup))
						.limit(1),
				catch: (e) => new Error(`Database error: ${e}`),
			})
			if (existing[0]) {
				return {
					alreadyProcessed: true as const,
					tier: existing[0].tier,
					expiresAt: existing[0].expiresAt,
				}
			}

			// 2) Verify the on-chain payment via the internal Python verifier.
			//    Fail closed if not configured — never grant an unverified sub.
			if (!env.INTERNAL_API_KEY || !env.INTERNAL_API_URL) {
				return yield* Effect.fail(
					new ValidationError({ message: 'Payment verification is not configured' }),
				)
			}
			const collector = env.AGENT_METERING_COLLECTOR_ADDRESS || env.FEE_WALLET_EVM
			const internalUrl = env.INTERNAL_API_URL
			const internalKey = env.INTERNAL_API_KEY

			const verification = yield* Effect.tryPromise({
				try: () =>
					verifyX402Payment({
						internalUrl,
						internalKey,
						txHash,
						chain,
						expectedAmount: String(price),
						expectedToken: 'USDC',
						expectedRecipient: collector,
					}),
				catch: (e) => new ValidationError({ message: e instanceof Error ? e.message : String(e) }),
			})
			if (!verification.verified) {
				return yield* Effect.fail(
					new ValidationError({ message: verification.error || 'Payment not verified on-chain' }),
				)
			}

			// 2b) Sender-spoof defense: on-chain payer must be this agent's managed wallet.
			if (!assertSenderBound(verification.sender, [getAgentWalletAddress(agent)])) {
				return yield* Effect.fail(
					new ValidationError({
						message:
							'Payment sender does not match your managed wallet (sender-spoof rejected).',
					}),
				)
			}

			// 3) Grant atomically + idempotently. The ledger row's UNIQUE txHash is the
			//    idempotency guard; we also denormalize the active window onto the agent
			//    row so auth-time tier resolution needs no join.
			const now = new Date()
			// Prepaid access WINDOW (no auto-renew): if a paid window is still active,
			// extend from its current expiry so early renewal never burns paid time.
			const currentRows = yield* Effect.tryPromise({
				try: () =>
					db
						.select({ expiresAt: agentSubscriptions.expiresAt })
						.from(agentSubscriptions)
						.where(eq(agentSubscriptions.agentId, agent.id))
						.limit(1),
				catch: (e) => new Error(`Database error: ${e}`),
			})
			const currentExpiry = currentRows[0]?.expiresAt
			const base =
				currentExpiry && new Date(currentExpiry).getTime() > now.getTime()
					? new Date(currentExpiry)
					: now
			const expiresAt = new Date(base.getTime() + SUBSCRIPTION_PERIOD_DAYS * 24 * 60 * 60 * 1000)

			const txResult = yield* Effect.tryPromise({
				try: () =>
					db.transaction(async (tx) => {
						// Consume the payment in the SHARED (chain, txHash) ledger FIRST —
						// global replay / cross-table double-redeem guard. Note the
						// agent_subscriptions row is keyed by agentId (upserted on renew),
						// so its own txHash uniqueness does NOT stop the same payment being
						// reused for a topup or a webapp sub; this ledger does.
						const consumed = await consumePayment(tx, {
							chain,
							txHash,
							purpose: 'agent_subscribe',
							consumedBy: String(agent.id),
						})
						if (!consumed) {
							return { granted: false as const }
						}

						const inserted = await tx
							.insert(agentSubscriptions)
							.values({ agentId: agent.id, tier, txHash, chain, amountUsd: amount, startedAt: now, expiresAt })
							.onConflictDoUpdate({
								// Renew/upgrade: one active row per agent.
								target: agentSubscriptions.agentId,
								set: { tier, txHash, chain, amountUsd: amount, startedAt: now, expiresAt },
							})
							.returning({ id: agentSubscriptions.id })

						if (inserted.length === 0) {
							return { granted: false as const }
						}

						await tx
							.update(agents)
							.set({ subscriptionTier: tier, subscriptionExpiresAt: expiresAt, updatedAt: now })
							.where(eq(agents.id, agent.id))

						return { granted: true as const }
					}),
				catch: (e) => {
					// A unique-violation on txHash means a concurrent request won the race.
					const msg = String(e)
					if (msg.includes('unique') || msg.includes('duplicate')) {
						return new ValidationError({ message: 'duplicate_tx' })
					}
					return new Error(`Database error during subscribe: ${e}`)
				},
			})

			return { alreadyProcessed: !txResult.granted, tier, expiresAt }
		}),
	)

	if (Either.isLeft(result)) {
		// Treat a lost idempotency race as success (already granted).
		if (result.left instanceof ValidationError && result.left.message === 'duplicate_tx') {
			return c.json({ success: true, already_processed: true, tier, message: 'Already subscribed (idempotent).' })
		}
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	const r = result.right
	return c.json({
		success: true,
		already_processed: r.alreadyProcessed,
		tx_hash: txHash,
		tier: r.tier,
		expires_at: r.expiresAt,
		auto_renew: false,
		renew: 'Prepaid window — re-POST before expiry to extend; time stacks.',
		message: r.alreadyProcessed
			? 'This transaction was already credited (idempotent — no double-grant).'
			: `Prepaid ${r.tier} access window active until ${new Date(r.expiresAt).toISOString()} (no auto-renew). Metered API + MCP calls are free for the window.`,
	})
})

// POST /v1/agent/billing/recurring - TRUE auto-renew via Base Spend Permissions.
// The user signs an EIP-712 SpendPermission letting our operator pull the tier
// price in USDC once per period. We validate + record it (and register on-chain
// when the operator is enabled). A scheduler then calls spend() each period.
// Idempotent on the permission (account, spender, token, salt).
const RecurringSchema = z.object({
	tier: z.enum(['pro', 'premium', 'enterprise']),
	signature: z.string().min(4),
	permission: z.object({
		account: z.string().min(4),
		spender: z.string().min(4),
		token: z.string().min(4),
		allowance: z.string().min(1),
		period: z.union([z.string(), z.number()]),
		start: z.union([z.string(), z.number()]),
		end: z.union([z.string(), z.number()]),
		salt: z.string().min(1),
		extraData: z.string().default('0x'),
	}),
})

agentRoutes.post('/billing/recurring', async (c) => {
	const agent = c.get('agent')

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid JSON body')
	}
	const parsed = RecurringSchema.safeParse(body)
	if (!parsed.success) {
		return c.json(
			{ success: false, error: 'Validation error', error_code: 'VALIDATION_ERROR', fields: formatZodErrors(parsed.error) },
			400,
		)
	}
	const { tier, signature, permission: pin } = parsed.data
	const price = TIER_PRICES_USD[tier]
	if (price === undefined) {
		return c.json({ success: false, error: `Unknown tier: ${tier}`, error_code: 'VALIDATION_ERROR', purchasable: PURCHASABLE_TIERS }, 400)
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			const db = yield* requireDb

			const operator = operatorAddress(env)
			if (!operator) {
				return yield* Effect.fail(
					new ValidationError({ message: 'Recurring billing operator is not configured' }),
				)
			}

			// Parse numeric permission fields (uint160/uint256 → bigint).
			let perm: SpendPermission
			try {
				perm = {
					account: pin.account as `0x${string}`,
					spender: pin.spender as `0x${string}`,
					token: pin.token as `0x${string}`,
					allowance: BigInt(pin.allowance),
					period: Number(pin.period),
					start: Number(pin.start),
					end: Number(pin.end),
					salt: BigInt(pin.salt),
					extraData: (pin.extraData || '0x') as `0x${string}`,
				}
			} catch {
				return yield* Effect.fail(new ValidationError({ message: 'Malformed permission numeric field' }))
			}

			// Security: spender must be OUR operator, token the configured USDC,
			// allowance bounded (>= tier price, <= 10x to cap blast radius).
			const usdc = env.AGENT_METERING_USDC_ADDRESS as `0x${string}`
			const priceAtomic = BigInt(Math.round(price * 1_000_000))
			const nowSec = Math.floor(Date.now() / 1000)
			const check = validateSpendPermission(perm, {
				spender: operator,
				token: usdc,
				nowSec,
				maxAllowance: priceAtomic * 10n,
			})
			if (!check.ok) {
				return yield* Effect.fail(new ValidationError({ message: `Invalid permission: ${check.error}` }))
			}
			if (perm.allowance < priceAtomic) {
				return yield* Effect.fail(new ValidationError({ message: 'allowance below tier price' }))
			}

			// Register on-chain when the operator is live (gated). The contract is the
			// real signature gate; a bad signature fails here and nothing is recorded.
			let approvedTx: string | null = null
			if (isRecurringEnabled(env)) {
				const appr = yield* Effect.tryPromise({
					try: () => approveSpendPermission(env, perm, signature as `0x${string}`),
					catch: (e) => new Error(String(e)),
				})
				if (!appr.ok) {
					return yield* Effect.fail(
						new ValidationError({ message: `On-chain approval failed: ${appr.error}` }),
					)
				}
				approvedTx = appr.txHash
			}

			const nextChargeAt = new Date(Number(perm.start) * 1000)
			const inserted = yield* Effect.tryPromise({
				try: () =>
					db
						.insert(recurringSubscriptions)
						.values({
							agentId: agent.id,
							account: perm.account,
							spender: perm.spender,
							token: perm.token,
							allowance: perm.allowance.toString(),
							periodSeconds: Number(perm.period),
							startTs: Number(perm.start),
							endTs: Number(perm.end),
							salt: perm.salt.toString(),
							signature,
							tier,
							status: 'active',
							approvedTx,
							nextChargeAt,
						})
						.onConflictDoNothing()
						.returning({ id: recurringSubscriptions.id }),
				catch: (e) => new Error(`Database error: ${e}`),
			})

			return { alreadyExists: inserted.length === 0, approvedTx, tier, nextChargeAt, operator }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}
	const r = result.right
	return c.json({
		success: true,
		already_exists: r.alreadyExists,
		tier: r.tier,
		operator: r.operator,
		approved_onchain: !!r.approvedTx,
		approved_tx: r.approvedTx,
		next_charge_at: r.nextChargeAt,
		note: r.approvedTx
			? 'Recurring authorization registered on-chain — we pull the tier price each period (cancel by revoking the permission).'
			: 'Recurring authorization recorded; on-chain registration pending (operator not yet enabled).',
	})
})

// ===========================================
// AGENT <-> OWNER LINKING
// ===========================================

// POST /v1/agent/link/code - agent mints a short-lived link code; the human
// owner redeems it via /claim <code> in the Telegram bot to set
// agents.ownerUserId. Only the sha256 hash of the code is ever persisted.
agentRoutes.post('/link/code', async (c) => {
	const agent = c.get('agent')

	// Already-linked check runs BEFORE World ID proof verification (money-path
	// review finding 6) so an already-linked agent gets a fast 409 without us
	// spending a call against the World ID portal.
	if (agent.ownerUserId != null) {
		writeAuditLog({
			userId: 0,
			agentId: agentIdentifierOf(agent),
			eventType: 'agent.link_code_rejected',
			details: { reason: 'already_linked' },
		})
		return c.json(
			{
				success: false,
				error: 'Agent is already linked to an owner. Ask the owner to /unlink first.',
			},
			409,
		)
	}

	// Optional World ID proof (ETHGlobal Tokyo 2026 "Agent Swap Passport" Phase 1):
	// when present, verify it before minting the code and stamp the result into
	// agents.metadata. This makes the *claim* step sybil-resistant — World ID's
	// nullifier is per-human-per-action, so one real human can't mint unlimited
	// linked agents. Body is optional/additive: omitting it preserves prior behavior.
	//
	// Verification now goes through the real AgentKit-based guardian gate
	// (../hackathon/tokyo2026/world-id/guardianGate.ts) instead of the
	// superseded hand-rolled lib/worldId.ts: real @worldcoin/idkit-core
	// verifier call, and replay defense via the Postgres-backed
	// PostgresNullifierStore (DB-level UNIQUE (action, nullifier) constraint)
	// instead of an application-level SELECT check.
	const body = await c.req.json().catch(() => ({}) as Record<string, unknown>)
	const worldIdProof = body?.world_id_proof as unknown | undefined

	// Distinct action from the trade-approval gate so nullifiers don't
	// collide across features (same human verifying for a trade vs. for
	// linking an agent must yield independent nullifiers).
	const code = randomBytes(8).toString('hex')
	const codeHash = createHash('sha256').update(code).digest('hex')
	const expiresAt = new Date(Date.now() + 10 * 60 * 1000)

	let worldIdMetadata: Record<string, unknown> | undefined

	if (worldIdProof) {
		if (!isWorldIdConfigured()) {
			writeAuditLog({
				userId: 0,
				agentId: agentIdentifierOf(agent),
				eventType: 'agent.link_code_rejected',
				details: { reason: 'world_id_env_unavailable' },
			})
			return c.json(
				{
					success: false,
					error: 'World ID verification failed. Ask the owner to re-verify and try again.',
					reason: 'world_id_env_unavailable',
				},
				409,
			)
		}

		const cfg = loadWorldIdConfig()
		// The claim intent (agent + one-time link code) is the bound signal,
		// mirroring guardianGate.ts's intent-hashing pattern for trades.
		// The signal must be something the prover can know BEFORE calling this
		// route. The previous derivation mixed in the link code's hash, but the
		// code is generated inside this very request, so no client could ever
		// produce a proof bound to it and every proof failed the signal check.
		// Bind to the agent identifier instead: the caller proves "this human
		// claims THIS agent"; replay across agents is stopped by the signal,
		// replay across humans by the (action, nullifier) uniqueness store.
		const signal = worldIdLinkSignal(agent)

		const dbEither = await runEffectEither(
			Effect.gen(function* () {
				return yield* requireDb
			}),
		)
		if (Either.isLeft(dbEither)) {
			return c.json(
				{ success: false, error: 'World ID verification unavailable.', reason: 'db_unavailable' },
				503,
			)
		}
		const nullifierStore = new PostgresNullifierStore(dbEither.right)

		const verifyResult = await verifyTradeProof(
			cfg,
			worldIdProof,
			signal,
			WORLD_ID_AGENT_LINK_ACTION,
			nullifierStore,
		)

		if (!verifyResult.ok) {
			writeAuditLog({
				userId: 0,
				agentId: agentIdentifierOf(agent),
				eventType: 'agent.link_code_rejected',
				details: { reason: 'world_id_verification_failed', error: verifyResult.reason },
			})
			return c.json(
				{
					success: false,
					error: 'World ID verification failed. Ask the owner to re-verify and try again.',
					reason: verifyResult.reason,
				},
				409,
			)
		}

		// Sybil-resistance across agents is enforced by the nullifier store's
		// DB-level UNIQUE (action, nullifier) constraint above — a nullifier
		// already consumed under WORLD_ID_AGENT_LINK_ACTION fails verifyResult.ok
		// before we get here, so no separate application-level SELECT check is
		// needed (replacing the prior query-based uniqueness check).
		worldIdMetadata = {
			worldId: {
				verified: true,
				nullifierHash: verifyResult.nullifier,
				verifiedAt: new Date().toISOString(),
			},
		}
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			const rows = yield* Effect.tryPromise({
				try: () =>
					db
						.insert(agentLinkCodes)
						.values({ agentId: agent.id, codeHash, expiresAt })
						.returning(),
				catch: (e) => new ValidationError({ message: `Failed to create link code: ${describeError(e)}` }),
			})
			const row = rows[0]
			if (!row) {
				return yield* Effect.fail(new ValidationError({ message: 'Link code insert returned no row' }))
			}

			// Stamp World ID verification result into agents.metadata (jsonb, no
			// migration needed) so the claim can later be shown as sybil-resistant.
			if (worldIdMetadata) {
				yield* Effect.tryPromise({
					try: () =>
						db
							.update(agents)
							.set({
								metadata: sql`coalesce(${agents.metadata}, '{}'::jsonb) || ${JSON.stringify(worldIdMetadata)}::jsonb`,
								updatedAt: new Date(),
							})
							.where(eq(agents.id, agent.id)),
					catch: (e) => new ValidationError({ message: `Failed to store World ID metadata: ${describeError(e)}` }),
				})
			}

			return row
		}),
	)

	// ENS subname mint (ETHGlobal Tokyo 2026 "Agent Swap Passport" Phase 3):
	// once World ID verification has succeeded (worldIdMetadata set above),
	// mint `<agent-uuid-prefix>.suwappu-agents.eth` as a durable identity
	// anchor. Best-effort and non-blocking — a mint failure (unconfigured
	// minter key/subregistry, no EVM wallet on the agent, RPC error) never
	// fails the link-code issuance; the agent just proceeds without an ENS
	// name. NOTE: this fires at code-mint time, not at bot-side claim
	// completion (agents.ownerUserId is set by the Python bot's /claim
	// handler, outside this file's scope) — "claimed AND verified" from the
	// plan doc is approximated here as "verified", since claim finalization
	// isn't observable from api-ts.
	if (Either.isRight(result) && worldIdMetadata) {
		const walletAddress = ((agent.metadata || {}) as Record<string, unknown>).wallet_address
		if (typeof walletAddress === 'string' && walletAddress) {
			const env = await runEffectEither(Effect.gen(function* () { return yield* EnvService }))
			if (Either.isRight(env)) {
				const label = agent.uuid.split('-')[0]?.toLowerCase()
				if (label) {
					const mintResult = await mintAgentSubname(
						{
							rpcUrl: env.right.ENS_SEPOLIA_RPC_URL,
							minterPrivateKey: env.right.ENS_MINTER_PRIVATE_KEY,
							subregistryAddress: env.right.ENS_SUWAPPU_AGENTS_SUBREGISTRY,
							resolverAddress: env.right.ENS_RESOLVER_ADDRESS,
							parentName: 'suwappu-agents.eth',
						},
						label,
						walletAddress,
					)
					if (mintResult.minted) {
						// Point the freshly minted name at the agent's wallet: mint alone
						// only claims the name, it doesn't make it resolve. Never throws —
						// setAddr failure is logged/audited but never fails link/code.
						let addrTx: string | null = null
						try {
							addrTx = await setPassportAddr(mintResult.ensName ?? `${label}.suwappu-agents.eth`, walletAddress)
							writeAuditLog({
								userId: 0,
								agentId: agentIdentifierOf(agent),
								eventType: addrTx ? 'agent.ens_addr_set' : 'agent.ens_addr_skipped',
								details: { ensName: mintResult.ensName, txHash: addrTx },
							})
						} catch (e) {
							writeAuditLog({
								userId: 0,
								agentId: agentIdentifierOf(agent),
								eventType: 'agent.ens_addr_failed',
								details: { ensName: mintResult.ensName, reason: describeError(e) },
							})
						}
						await runEffectEither(
							Effect.gen(function* () {
								const db = yield* requireDb
								yield* Effect.tryPromise({
									try: () =>
										db
											.update(agents)
											.set({
												metadata: sql`coalesce(${agents.metadata}, '{}'::jsonb) || ${JSON.stringify({
													ensName: {
														name: mintResult.ensName,
														txHash: mintResult.txHash,
														addrTx,
														mintedAt: new Date().toISOString(),
													},
												})}::jsonb`,
												updatedAt: new Date(),
											})
											.where(eq(agents.id, agent.id)),
									catch: (e) => new ValidationError({ message: `Failed to store ENS metadata: ${describeError(e)}` }),
								})
							}),
						)
						writeAuditLog({
							userId: 0,
							agentId: agentIdentifierOf(agent),
							eventType: 'agent.ens_subname_minted',
							details: { ensName: mintResult.ensName, txHash: mintResult.txHash },
						})
					} else {
						writeAuditLog({
							userId: 0,
							agentId: agentIdentifierOf(agent),
							eventType: 'agent.ens_subname_mint_skipped',
							details: { reason: mintResult.error },
						})
					}
				}
			}
		}
	}

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json({ success: false, ...body }, status)
	}

	writeAuditLog({
		userId: 0,
		agentId: agentIdentifierOf(agent),
		eventType: 'agent.link_code_minted',
		details: { linkCodeId: result.right.id },
	})

	return c.json({
		success: true,
		code,
		expires_at: expiresAt.toISOString(),
		world_id_verified: !!worldIdMetadata,
		// What a client must prove to make the next /link/code call World ID-
		// verified (see worldIdLinkSignal). Stable per agent, so it can be
		// fetched with an unproven call first.
		world_id: {
			action: WORLD_ID_AGENT_LINK_ACTION,
			signal: worldIdLinkSignal(agent),
			environment: isWorldIdConfigured() ? loadWorldIdConfig().environment : null,
		},
		instructions:
			'Send /claim <code> to the Suwappu Telegram bot within 10 minutes to link this agent to your account.',
	})
})

// ===========================================
// HUMAN-IN-THE-LOOP APPROVALS
// ===========================================

// GET /v1/agent/approvals/:id - agent polls its own deferred (require_approval) request
agentRoutes.get('/approvals/:id', async (c) => {
	const agent = c.get('agent')
	const id = c.req.param('id')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const approvals = yield* ApprovalService
			return yield* approvals.getForAgent(id, agentIdentifierOf(agent))
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json({ success: false, ...body }, status)
	}

	const row = result.right
	return c.json({
		success: true,
		approval_id: row.id,
		status: row.status,
		action_type: row.actionType,
		reason: row.reason,
		expires_at: row.expiresAt.toISOString(),
		decided_at: row.decidedAt ? row.decidedAt.toISOString() : null,
		created_at: row.createdAt.toISOString(),
	})
})

// GET /v1/agent/approvals?status=pending - owner (JWT) lists approval requests
// across the organizations they own. Never accepts an agent key.
const APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'expired', 'consumed'] as const

agentRoutes.get('/approvals', async (c) => {
	const authUser = c.get('authUser')
	const statusRaw = c.req.query('status')
	if (statusRaw && !(APPROVAL_STATUSES as readonly string[]).includes(statusRaw)) {
		return c.json(
			{
				success: false,
				error: `Invalid status filter. Must be one of: ${APPROVAL_STATUSES.join(', ')}`,
			},
			400,
		)
	}
	const status = statusRaw as (typeof APPROVAL_STATUSES)[number] | undefined

	const result = await runEffectEither(
		Effect.gen(function* () {
			const approvals = yield* ApprovalService
			return yield* approvals.listForOwner(authUser.userId, status)
		}),
	)

	if (Either.isLeft(result)) {
		const { status: httpStatus, body } = mapErrorToResponse(result.left)
		return c.json({ success: false, ...body }, httpStatus)
	}

	return c.json({
		success: true,
		approvals: result.right.map((row) => ({
			approval_id: row.id,
			agent_id: row.agentId,
			organization_id: row.organizationId,
			action_type: row.actionType,
			payload: row.payload,
			reason: row.reason,
			status: row.status,
			expires_at: row.expiresAt.toISOString(),
			decided_at: row.decidedAt ? row.decidedAt.toISOString() : null,
			created_at: row.createdAt.toISOString(),
		})),
	})
})

// POST /v1/agent/approvals/:id/step-up/challenge - owner (JWT) issues a
// fresh single-use step-up nonce for a pending approval they own. Required
// before approve when APPROVAL_STEP_UP_REQUIRED='true'.
agentRoutes.post('/approvals/:id/step-up/challenge', async (c) => {
	const authUser = c.get('authUser')
	const id = c.req.param('id')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const approvals = yield* ApprovalService
			return yield* approvals.issueStepUpChallenge(id, authUser.userId)
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json({ success: false, ...body }, status)
	}

	const row = result.right
	writeAuditLog({
		userId: authUser.userId,
		agentId: null,
		eventType: 'approval.step_up_issued',
		details: { approvalId: id, stepUpChallengeId: row.insertedId },
	})

	return c.json({
		success: true,
		challenge: row.challenge,
		expires_at: row.expiresAt.toISOString(),
	})
})

// POST /v1/agent/approvals/:id/approve - owner (JWT) approves a pending request.
// Race-safe: ApprovalService.decide() uses a conditional UPDATE ... WHERE
// status='pending' so a duplicate click can only ever succeed once. When
// APPROVAL_STEP_UP_REQUIRED='true' a valid, unexpired, unused step-up
// challenge (see POST .../step-up/challenge) must also be presented.
agentRoutes.post('/approvals/:id/approve', async (c) => {
	const authUser = c.get('authUser')
	const id = c.req.param('id')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const env = yield* EnvService
			const approvals = yield* ApprovalService

			if (env.APPROVAL_STEP_UP_REQUIRED === 'true') {
				const body = yield* Effect.tryPromise({
					try: () => c.req.json(),
					catch: () => new ValidationError({ message: 'Invalid JSON body' }),
				})
				const stepUpChallenge =
					body && typeof body === 'object' && 'step_up_challenge' in body
						? (body as Record<string, unknown>).step_up_challenge
						: undefined
				if (typeof stepUpChallenge !== 'string' || stepUpChallenge.length === 0) {
					return yield* Effect.fail(
						new ValidationError({ message: 'step_up_challenge is required' }),
					)
				}
				return yield* approvals.decideApproveWithStepUp(id, authUser.userId, stepUpChallenge)
			}

			return yield* approvals.decide(id, authUser.userId, 'approved')
		}),
	)

	if (Either.isLeft(result)) {
		const err = result.left
		if (err instanceof ValidationError && err.message.startsWith(STEP_UP_REJECTED_PREFIX)) {
			return c.json(
				{
					success: false,
					code: 'STEP_UP_REQUIRED',
					error: err.message.slice(STEP_UP_REJECTED_PREFIX.length),
				},
				400,
			)
		}
		if (err instanceof ValidationError && err.message === 'step_up_challenge is required') {
			return c.json({ success: false, code: 'STEP_UP_REQUIRED', error: err.message }, 400)
		}
		const { status, body } = mapErrorToResponse(err)
		return c.json({ success: false, ...body }, status)
	}

	const row = result.right
	writeAuditLog({
		userId: authUser.userId,
		orgId: row.organizationId,
		agentId: row.agentId,
		eventType: 'approval.approved',
		details: { approvalId: row.id },
	})

	return c.json({
		success: true,
		approval_id: row.id,
		status: row.status,
		decided_at: row.decidedAt ? row.decidedAt.toISOString() : null,
		hint: 'The agent must re-submit the original request with approval_id set to execute it.',
	})
})

// POST /v1/agent/approvals/:id/deny - owner (JWT) denies a pending request.
agentRoutes.post('/approvals/:id/deny', async (c) => {
	const authUser = c.get('authUser')
	const id = c.req.param('id')

	const result = await runEffectEither(
		Effect.gen(function* () {
			const approvals = yield* ApprovalService
			return yield* approvals.decide(id, authUser.userId, 'denied')
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json({ success: false, ...body }, status)
	}

	const row = result.right
	writeAuditLog({
		userId: authUser.userId,
		orgId: row.organizationId,
		agentId: row.agentId,
		eventType: 'approval.denied',
		details: { approvalId: row.id },
	})

	return c.json({
		success: true,
		approval_id: row.id,
		status: row.status,
		decided_at: row.decidedAt ? row.decidedAt.toISOString() : null,
	})
})

// ===========================================
// AUDIT TRAIL (hash-chained)
// ===========================================

/**
 * Resolve the caller's audit scope from context set by agentFlexAuth: an org
 * API key scopes to that org's chain; a plain agent bearer token scopes to
 * the global (org-less) chain and further narrows to that agent's own rows.
 */
function resolveAuditScope(c: Context): { orgId: string | null; agentId: string | null } {
	const apiKeyCtx = c.get('apiKeyAuth') as { orgId: string } | undefined
	if (apiKeyCtx) return { orgId: apiKeyCtx.orgId, agentId: null }
	const agent = c.get('agent') as Agent | undefined
	const agentId = agent ? (agent.uuid ?? String(agent.id)) : null
	return { orgId: null, agentId }
}

// GET /v1/agent/audit - List audit events visible to the caller
agentRoutes.get('/audit', async (c) => {
	const { orgId, agentId } = resolveAuditScope(c)

	const eventType = c.req.query('event_type')
	const filterAgentId = c.req.query('agent_id')
	const since = c.req.query('since')
	const limitParam = parseInt(c.req.query('limit') ?? '100', 10)
	const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 100, 1), 500)

	const conditions: ReturnType<typeof eq>[] = []
	if (orgId) {
		// Org key: own org's rows only.
		conditions.push(eq(auditLogs.orgId, orgId))
	} else if (agentId) {
		// Plain agent token: own agentId only (global/org-less chain).
		conditions.push(isNull(auditLogs.orgId))
		conditions.push(eq(auditLogs.agentId, agentId))
	} else {
		return agentError(c, 401, 'UNAUTHORIZED', 'Authentication required')
	}
	if (eventType) conditions.push(eq(auditLogs.eventType, eventType))
	// agent_id filter only meaningful/allowed for org-key callers — a plain
	// agent token is already pinned to its own agentId above.
	if (orgId && filterAgentId) conditions.push(eq(auditLogs.agentId, filterAgentId))
	if (since) {
		const sinceDate = new Date(since)
		if (!Number.isNaN(sinceDate.getTime())) conditions.push(gte(auditLogs.createdAt, sinceDate))
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () =>
					db
						.select({
							eventType: auditLogs.eventType,
							agentId: auditLogs.agentId,
							orgId: auditLogs.orgId,
							details: auditLogs.details,
							createdAt: auditLogs.createdAt,
							entryHash: auditLogs.entryHash,
						})
						.from(auditLogs)
						.where(and(...conditions))
						.orderBy(desc(auditLogs.id))
						.limit(limit),
				catch: (e) => (e instanceof Error ? e : new Error(String(e))),
			})
		}),
	)

	if (Either.isLeft(result)) {
		return agentError(c, 500, 'INTERNAL', result.left.message)
	}

	return c.json({ success: true, events: result.right, count: result.right.length })
})

// GET /v1/agent/audit/verify - Walk the hash chain and confirm no tampering
agentRoutes.get('/audit/verify', async (c) => {
	const { orgId, agentId } = resolveAuditScope(c)
	if (!orgId && !agentId) {
		return agentError(c, 401, 'UNAUTHORIZED', 'Authentication required')
	}
	if (!orgId) {
		// Org-less callers (plain agent-token/MCP auth) share ONE global
		// hash-chain across every org-less agent — verifyAuditChain(null, ...)
		// would walk and return counts/firstBreakId derived from OTHER agents'
		// rows (cross-tenant metadata leak), and a caller could force scanning
		// up to 5000 rows that aren't theirs. Chain verification is inherently
		// a whole-chain operation (each row's integrity depends on its
		// neighbor), so there's no correct way to scope it to just this
		// agent's own rows. Refuse rather than leak or fake a per-agent result.
		return agentError(
			c,
			400,
			'VALIDATION_ERROR',
			'Chain verification requires org context — register this agent under an organization to use /audit/verify.',
		)
	}

	const limitParam = parseInt(c.req.query('limit') ?? '1000', 10)
	const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 1000, 1), 5000)

	const result = await runEffectEither(verifyAuditChain(orgId, limit))

	if (Either.isLeft(result)) {
		return agentError(c, 500, 'INTERNAL', result.left.message)
	}

	return c.json({ success: true, ...result.right })
})

/**
 * Resolve the org id an authenticated human owner is asking about, for the
 * owner-JWT audit surface below.
 *
 * `audit_logs`/the hash chain are keyed by org id (or the org-less 'global'
 * chain — see services/audit.ts), NOT by user, and a human can own more than
 * one organization. `?org_id=` lets an owner pick one explicitly; the
 * ownership check (organizations.ownerId = caller) is mandatory either way so
 * one owner can never read another owner's org chain. When no `org_id` is
 * given, this falls back to the caller's single/first owned org (by
 * createdAt) — a caller who owns zero orgs gets a NotFoundError rather than
 * silently returning the org-less global chain, since a human owner asking
 * "show me my org's audit trail" should never be answered with someone else's
 * org-less agent activity.
 */
function resolveOwnerAuditOrgId(
	db: DbClient,
	userId: number,
	requestedOrgId: string | null,
): Effect.Effect<string, DatabaseError | NotFoundError | ForbiddenError> {
	return Effect.gen(function* () {
		if (requestedOrgId) {
			const owned = yield* Effect.tryPromise({
				try: () =>
					db
						.select({ id: organizations.id })
						.from(organizations)
						.where(and(eq(organizations.id, requestedOrgId), eq(organizations.ownerId, userId)))
						.limit(1),
				catch: (e) => new DatabaseError({ message: 'Failed to verify org ownership', cause: e }),
			})
			if (!owned[0]) {
				return yield* Effect.fail(
					new ForbiddenError({ message: 'You do not own this organization' }),
				)
			}
			return owned[0].id
		}

		const rows = yield* Effect.tryPromise({
			try: () =>
				db
					.select({ id: organizations.id })
					.from(organizations)
					.where(eq(organizations.ownerId, userId))
					.orderBy(organizations.createdAt)
					.limit(1),
			catch: (e) => new DatabaseError({ message: 'Failed to load owned organizations', cause: e }),
		})
		const org = rows[0]
		if (!org) {
			return yield* Effect.fail(new NotFoundError({ resource: 'organization' }))
		}
		return org.id
	})
}

// GET /v1/agent/owner/audit - Owner (JWT) read of their org's audit trail.
// Distinct from GET /audit (agent-key/org-API-key scoped): this is for the
// human owner acting through the web dashboard's session, with no API key.
agentRoutes.get('/owner/audit', async (c) => {
	const authUser = c.get('authUser')
	const requestedOrgId = c.req.query('org_id') ?? null
	const eventType = c.req.query('event_type')
	const filterAgentId = c.req.query('agent_id')
	const since = c.req.query('since')
	const limitParam = parseInt(c.req.query('limit') ?? '100', 10)
	const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 100, 1), 500)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			const orgId = yield* resolveOwnerAuditOrgId(db, authUser.userId, requestedOrgId)

			const conditions = [eq(auditLogs.orgId, orgId)]
			if (eventType) conditions.push(eq(auditLogs.eventType, eventType))
			if (filterAgentId) conditions.push(eq(auditLogs.agentId, filterAgentId))
			if (since) {
				const sinceDate = new Date(since)
				if (!Number.isNaN(sinceDate.getTime())) conditions.push(gte(auditLogs.createdAt, sinceDate))
			}

			const events = yield* Effect.tryPromise({
				try: () =>
					db
						.select({
							eventType: auditLogs.eventType,
							agentId: auditLogs.agentId,
							orgId: auditLogs.orgId,
							details: auditLogs.details,
							createdAt: auditLogs.createdAt,
							entryHash: auditLogs.entryHash,
						})
						.from(auditLogs)
						.where(and(...conditions))
						.orderBy(desc(auditLogs.id))
						.limit(limit),
				catch: (e) => new DatabaseError({ message: 'Failed to list audit events', cause: e }),
			})
			return { orgId, events }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json({ success: false, ...body }, status)
	}

	const { orgId, events } = result.right
	return c.json({ success: true, org_id: orgId, events, count: events.length })
})

// GET /v1/agent/owner/audit/verify - Owner (JWT) hash-chain verification for
// their org's audit trail. See GET /audit/verify for the agent/API-key
// equivalent and resolveOwnerAuditOrgId() above for org selection rules.
agentRoutes.get('/owner/audit/verify', async (c) => {
	const authUser = c.get('authUser')
	const requestedOrgId = c.req.query('org_id') ?? null
	const limitParam = parseInt(c.req.query('limit') ?? '1000', 10)
	const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 1000, 1), 5000)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			const orgId = yield* resolveOwnerAuditOrgId(db, authUser.userId, requestedOrgId)
			const verified = yield* verifyAuditChain(orgId, limit)
			return { orgId, verified }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json({ success: false, ...body }, status)
	}

	const { orgId, verified } = result.right
	return c.json({ success: true, org_id: orgId, ...verified })
})

// ===========================================
// KILL SWITCH
// ===========================================

const KillSwitchSchema = z.object({
	scope: z.enum(['org', 'agent']),
	scope_id: z.string().optional(),
	active: z.boolean(),
	reason: z.string().max(300).optional(),
})

// POST /v1/agent/killswitch - Activate/deactivate a kill switch (org API key only)
agentRoutes.post('/killswitch', async (c) => {
	const apiKeyCtx = c.get('apiKeyAuth') as { orgId: string } | undefined
	if (!apiKeyCtx) {
		return agentError(c, 401, 'UNAUTHORIZED', 'Org API key required for kill-switch management')
	}

	const body = await c.req.json().catch(() => ({}))
	const parsed = KillSwitchSchema.safeParse(body)
	if (!parsed.success) {
		return agentError(c, 400, 'VALIDATION_ERROR', 'Invalid request', { details: formatZodErrors(parsed.error) })
	}
	const { scope, active, reason } = parsed.data

	// Org keys may only manage their OWN org's org-scope switch. There is no
	// agent->org ownership mapping in this schema, so agent-scope kill switches
	// via an org key are not permitted (would let one org silence an arbitrary
	// agentId it doesn't control). Global scope is admin/bot-only, never via
	// this API.
	if (scope !== 'org') {
		return agentError(c, 403, 'POLICY_VIOLATION', "Org API keys may only manage scope='org' kill switches")
	}
	if (parsed.data.scope_id && parsed.data.scope_id !== apiKeyCtx.orgId) {
		return agentError(c, 403, 'POLICY_VIOLATION', 'Cannot set a kill switch for another organization')
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			const [org] = yield* Effect.tryPromise({
				try: () =>
					db
						.select({ ownerId: organizations.ownerId })
						.from(organizations)
						.where(eq(organizations.id, apiKeyCtx.orgId))
						.limit(1),
				catch: (e) => (e instanceof Error ? e : new Error(String(e))),
			})
			if (!org) return yield* Effect.fail(new ValidationError({ message: 'Organization not found' }))

			const [existing] = yield* Effect.tryPromise({
				try: () =>
					db
						.select({ id: policyKillSwitches.id })
						.from(policyKillSwitches)
						.where(and(eq(policyKillSwitches.scope, 'org'), eq(policyKillSwitches.scopeId, apiKeyCtx.orgId)))
						.limit(1),
				catch: (e) => (e instanceof Error ? e : new Error(String(e))),
			})

			if (existing) {
				yield* Effect.tryPromise({
					try: () =>
						db
							.update(policyKillSwitches)
							.set({
								active,
								reason: reason ?? null,
								activatedBy: org.ownerId,
								activatedAt: new Date(),
								deactivatedAt: active ? null : new Date(),
							})
							.where(eq(policyKillSwitches.id, existing.id)),
					catch: (e) => (e instanceof Error ? e : new Error(String(e))),
				})
			} else {
				yield* Effect.tryPromise({
					try: () =>
						db.insert(policyKillSwitches).values({
							scope: 'org',
							scopeId: apiKeyCtx.orgId,
							active,
							reason: reason ?? null,
							activatedBy: org.ownerId,
							deactivatedAt: active ? null : new Date(),
						}),
					catch: (e) => (e instanceof Error ? e : new Error(String(e))),
				})
			}

			return { scope: 'org' as const, scopeId: apiKeyCtx.orgId, active }
		}),
	)

	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status)
	}

	writeAuditLog({
		userId: 0,
		orgId: apiKeyCtx.orgId,
		eventType: active ? 'killswitch.activated' : 'killswitch.deactivated',
		details: { scope: 'org', scopeId: apiKeyCtx.orgId, reason: reason ?? null },
	})

	return c.json({ success: true, killswitch: result.right })
})

// GET /v1/agent/killswitch - List active kill switches visible to the caller
agentRoutes.get('/killswitch', async (c) => {
	const apiKeyCtx = c.get('apiKeyAuth') as { orgId: string } | undefined
	if (!apiKeyCtx) {
		return agentError(c, 401, 'UNAUTHORIZED', 'Org API key required for kill-switch visibility')
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () =>
					db
						.select({
							scope: policyKillSwitches.scope,
							scopeId: policyKillSwitches.scopeId,
							active: policyKillSwitches.active,
							reason: policyKillSwitches.reason,
							activatedAt: policyKillSwitches.activatedAt,
							deactivatedAt: policyKillSwitches.deactivatedAt,
						})
						.from(policyKillSwitches)
						.where(
							and(
								eq(policyKillSwitches.active, true),
								or(
									eq(policyKillSwitches.scope, 'global'),
									and(eq(policyKillSwitches.scope, 'org'), eq(policyKillSwitches.scopeId, apiKeyCtx.orgId)),
								),
							),
						)
						.orderBy(desc(policyKillSwitches.activatedAt)),
				catch: (e) => (e instanceof Error ? e : new Error(String(e))),
			})
		}),
	)

	if (Either.isLeft(result)) {
		return agentError(c, 500, 'INTERNAL', result.left.message)
	}

	return c.json({ success: true, killswitches: result.right })
})

// ===========================================
// OPENAPI SPEC
// ===========================================

// GET /v1/agent/openapi - Machine-readable API spec
agentRoutes.get('/openapi', (c) => c.json(openApiSpec))

// GET /v1/agent/postman - Postman Collection v2.1, auto-derived from the live OpenAPI spec
agentRoutes.get('/postman', (c) => c.json(openApiToPostmanCollection(openApiSpec as never)))

export { agentRoutes }
