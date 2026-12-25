import { z } from 'zod'
import { isPublicUrl } from './ssrfGuard'

// The SSRF transport guard now lives in ./ssrfGuard. Re-export the pieces other
// modules import so existing import sites keep working after the extraction.
export {
	isPrivateIp,
	isPublicUrl,
	assertUrlSafeForFetch,
	safeFetch,
	type PinnedAddress,
	type SafeFetchInit,
	type SafeFetchResult,
} from './ssrfGuard'

// ---------------------------------------------------------------------------
// Shared field schemas
// ---------------------------------------------------------------------------

/** Maximum swap amount in token units (prevents accidental whole-portfolio swaps). */
const MAX_SWAP_AMOUNT = 1_000_000

const callbackUrlSchema = z
	.string()
	.url('Invalid callback URL')
	.refine(isPublicUrl, 'callback_url must not point to a private or metadata endpoint')

/** EVM address: 0x + 40 hex chars, rejecting the zero address. */
const evmAddressSchema = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/, 'Invalid EVM address format')
	.refine(
		(addr) => addr.toLowerCase() !== '0x0000000000000000000000000000000000000000',
		'Zero address is not allowed',
	)

/** Solana address: base58, 32-44 chars, no 0x prefix (same shape used for wallet lookups in routes/a2a.ts). */
const solanaAddressSchema = z
	.string()
	.regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'Invalid Solana address format')

/** Either an EVM or a Solana wallet address — simulate/quote requests are agnostic to chain_type at the schema level. */
const walletAddressSchema = z.union([evmAddressSchema, solanaAddressSchema], {
	error: 'Invalid wallet address: expected a 0x EVM address or a base58 Solana address',
})

/** A plain decimal, optionally with an exponent. The routes read amounts with
 * parseFloat, which stops at the first bad character: "1,000" would swap 1. */
const DECIMAL_AMOUNT_RE = /^\s*(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i

const positiveAmountSchema = z
	.string()
	.min(1, 'amount is required')
	.refine(
		(v) => DECIMAL_AMOUNT_RE.test(v) && parseFloat(v) > 0,
		'amount must be a positive number without separators or units, e.g. "1000.5"',
	)

/** Positive token amount with an upper cap to prevent accidental whole-portfolio swaps. */
const tokenAmountSchema = positiveAmountSchema.refine(
	(v) => parseFloat(v) <= MAX_SWAP_AMOUNT,
	`amount must not exceed ${MAX_SWAP_AMOUNT.toLocaleString()} units`,
)

/** Largest slippage tolerance any quote accepts, as a fraction (0.5 = 50%). */
const MAX_SLIPPAGE = 0.5

/**
 * Slippage from a query string, as a fraction. Absent -> `fallback`; anything
 * that is not a number in (0, MAX_SLIPPAGE] -> null, which the caller must refuse.
 */
export function parseSlippageParam(value: string | undefined, fallback: number): number | null {
	if (!value) return fallback
	const n = Number(value)
	return n > 0 && n <= MAX_SLIPPAGE ? n : null
}

// ---------------------------------------------------------------------------
// Exported schemas
// ---------------------------------------------------------------------------

// Keys inside agents.metadata that are written exclusively by server-side
// logic (World ID verification, ENS subname minting, wallet provisioning,
// internal user/wallet linkage). Callers must never be able to set or
// overwrite these via public /register or PATCH /me — doing so would let a
// caller self-grant the World ID fee discount, forge an ENS identity claim,
// or corrupt the nullifier-uniqueness sybil check. Keep this list in sync
// with every `metadata.<key>` write in routes/agent.ts and AgentService.ts.
export const RESERVED_METADATA_KEYS = [
	'worldId',
	'ensName',
	'wallet_address',
	'wallet_sub_org_id',
	'internal_user_id',
	'internal_wallet_id',
	'intercepta',
	// Verified keyless x402 payer; server-written only (middleware/x402Keyless.ts).
	'x402_payer',
	// camelCase aliases that routes/predict.ts used to trust for signing.
	'walletAddress',
	'subOrgId',
] as const

function rejectReservedMetadataKeys(metadata: Record<string, unknown> | undefined) {
	if (!metadata) return true
	return !RESERVED_METADATA_KEYS.some((key) => key in metadata)
}

const reservedMetadataMessage = `metadata must not contain server-managed keys: ${RESERVED_METADATA_KEYS.join(', ')}`

export const RegisterAgentSchema = z.object({
	name: z
		.string()
		.min(3, 'Name must be at least 3 characters')
		.max(50, 'Name must be at most 50 characters')
		.regex(/^[a-zA-Z0-9_-]+$/, 'Name must be alphanumeric with underscores and hyphens only'),
	description: z.string().max(500).optional(),
	callback_url: callbackUrlSchema.optional(),
	metadata: z
		.record(z.string(), z.unknown())
		.optional()
		.refine(rejectReservedMetadataKeys, { message: reservedMetadataMessage }),
})

export const QuoteRequestSchema = z.object({
	from_token: z.string().min(1, 'from_token is required'),
	to_token: z.string().min(1, 'to_token is required'),
	amount: tokenAmountSchema,
	chain: z.string().optional(),
	from_chain: z.string().optional(),
	to_chain: z.string().optional(),
	wallet_address: walletAddressSchema.optional(),
	// Destination address for cross-chain quotes. Required in practice for
	// EVM<->Solana (one address cannot serve both address families); when
	// omitted, the agent's managed wallet for the destination chain is used,
	// falling back to a chain-appropriate quote-only placeholder.
	to_wallet_address: walletAddressSchema.optional(),
	slippage: z.number().min(0).max(0.5).optional(),
})

/**
 * What the MCP get_quote tool enforces. The per-swap unit cap is left off: MCP
 * never applied it, and a normal trade in a low-priced token can exceed it.
 */
export const McpGetQuoteSchema = QuoteRequestSchema.extend({ amount: positiveAmountSchema })

/**
 * POST /v1/agent/swap/simulate — same shape as QuoteRequestSchema, plus an
 * optional quote_id to simulate a previously fetched quote instead of pulling
 * a fresh one. Quote fields are optional when quote_id is supplied.
 */
export const SimulateSwapSchema = z
	.object({
		quote_id: z.string().min(1).optional(),
		from_token: z.string().min(1, 'from_token is required').optional(),
		to_token: z.string().min(1, 'to_token is required').optional(),
		amount: tokenAmountSchema.optional(),
		chain: z.string().optional(),
		from_chain: z.string().optional(),
		to_chain: z.string().optional(),
		wallet_address: walletAddressSchema.optional(),
		slippage: z.number().min(0).max(0.5).optional(),
	})
	.refine(
		(data) => !!data.quote_id || (!!data.from_token && !!data.to_token && !!data.amount),
		'Provide either quote_id, or from_token + to_token + amount',
	)

export const SwapRequestSchema = z.object({
	quote_id: z.string().optional(),
	from_token: z.string().optional(),
	to_token: z.string().optional(),
	amount: z.string().optional(),
	chain: z.string().optional(),
	wallet_address: z.string().min(1, 'wallet_address is required'),
	slippage: z.number().min(0).max(1).optional(),
	// Present when re-submitting an execute call that was previously deferred
	// with a 202 require_approval response — see ApprovalService.consume().
	approval_id: z.string().uuid().optional(),
})

export const ExecuteCommandSchema = z.object({
	command: z.string().min(1, 'command is required').max(500),
	wallet_address: z.string().optional(),
})

export const UpdateAgentSchema = z
	.object({
		description: z.string().max(500).optional(),
		callback_url: callbackUrlSchema.nullish(),
		metadata: z
			.record(z.string(), z.unknown())
			.optional()
			.refine(rejectReservedMetadataKeys, { message: reservedMetadataMessage }),
	})
	.refine(
		(data) =>
			data.description !== undefined ||
			data.callback_url !== undefined ||
			data.metadata !== undefined,
		'At least one field must be provided',
	)

export const CreatePolicySchema = z.object({
	type: z.enum(['spending_limit', 'whitelist']),
	params: z.object({
		maxAmountWei: z
			.string()
			.regex(/^\d+$/, 'maxAmountWei must be a decimal integer string')
			.optional(),
		timeWindowSeconds: z.number().optional(),
		allowedAddresses: z
			.array(z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'Must be a valid EVM address'))
			.optional(),
	}),
})

const policyList = (max: number) => z.array(z.string().trim().min(1).max(100)).min(1).max(max).optional()
const usdLimit = () => z.number().finite().positive().max(1_000_000_000).optional()

/**
 * POST /v1/agent/policies body: a spend policy on the calling agent. Every field
 * maps 1:1 onto a `policies` column (db/schema/policies.ts) that PolicyService
 * evaluates. Strict, so a misspelled limit is refused instead of ignored.
 */
export const CreateSpendPolicySchema = z
	.strictObject({
		name: z.string().trim().min(1).max(120),
		// Per transaction.
		max_tx_usd: usdLimit(),
		max_slippage_bps: z.number().int().min(0).max(10_000).optional(),
		max_gas_usd: usdLimit(),
		// Rolling totals: daily = trailing 24h, session = trailing hour.
		daily_cap_usd: usdLimit(),
		session_cap_usd: usdLimit(),
		max_tx_per_hour: z.number().int().positive().max(1_000_000).optional(),
		allowed_chains: policyList(50),
		blocked_chains: policyList(50),
		allowed_tokens: policyList(200),
		blocked_tokens: policyList(200),
		allowed_contracts: policyList(100),
		destination_allowlist: policyList(100),
		// Human approval. 'above_limit' (default) needs require_approval_above_usd.
		approval_mode: z.enum(['always_ask', 'above_limit', 'autonomous']).optional(),
		require_approval_above_usd: z.number().finite().min(0).max(1_000_000_000).optional(),
		expires_at: z.string().datetime({ offset: true }).optional(),
		priority: z.number().int().min(0).max(1000).optional(),
		replaces: z.array(z.string().uuid()).max(20).optional(),
	})
	.refine(
		({ name, priority, replaces, expires_at, approval_mode, ...limits }) =>
			approval_mode === 'always_ask' || Object.values(limits).some((v) => v !== undefined),
		'At least one limit must be set',
	)
	.refine((p) => p.require_approval_above_usd === undefined || (p.approval_mode ?? 'above_limit') === 'above_limit', {
		message: "require_approval_above_usd only applies when approval_mode is 'above_limit'",
		path: ['require_approval_above_usd'],
	})
	.refine((p) => !p.expires_at || Date.parse(p.expires_at) > Date.now(), {
		message: 'expires_at must be in the future',
		path: ['expires_at'],
	})

/** POST /v1/agent/wallets body. Defaults to 'evm' so bodyless calls keep working. */
export const CreateWalletSchema = z.object({
	chain_type: z.enum(['evm', 'solana']).optional().default('evm'),
})

/** Upper bound is enforced at the service against AGENT_SESSION_MAX_DAILY_CAP_WEI (env-driven); only sanity here. */
const sessionWeiString = z
	.string()
	.regex(/^[0-9]{1,30}$/, 'digits only (wei)')
	.refine((v) => BigInt(v) > 0n, 'must be > 0')

/** POST /v1/agent/wallet/session body. */
export const CreateWalletSessionSchema = z
	.object({
		chain: z.literal('base'),
		per_tx_cap_wei: sessionWeiString,
		daily_cap_wei: sessionWeiString,
	})
	.refine((b) => BigInt(b.per_tx_cap_wei) <= BigInt(b.daily_cap_wei), {
		message: 'per_tx_cap_wei must be <= daily_cap_wei',
		path: ['per_tx_cap_wei'],
	})

/** Format Zod errors into a flat field map */
export const ExecuteSwapSchema = z.object({
	quote_id: z.string().min(1).optional(),
	// Present when re-submitting an execute call that was previously deferred
	// with a 202 require_approval response — see ApprovalService.consume() and
	// the POST /v1/agent/swap/execute resubmit path.
	approval_id: z.string().uuid().optional(),
})

export const SwapStatusQuerySchema = z.object({
	status: z.string().optional(),
	limit: z.coerce.number().min(1).max(100).default(20),
	offset: z.coerce.number().min(0).default(0),
})

export const WebhookEventsQuerySchema = z.object({
	status: z.string().optional(),
	event_type: z.string().optional(),
	limit: z.coerce.number().min(1).max(100).default(20),
	offset: z.coerce.number().min(0).default(0),
})

export const PlaceOrderSchema = z.object({
	tokenId: z.string().min(1, 'tokenId is required').regex(/^\d+$/, 'tokenId must be a decimal token id'),
	price: z
		.string()
		.min(1, 'price is required')
		.refine((v) => {
			const n = parseFloat(v)
			return !isNaN(n) && n > 0 && n <= 1
		}, 'price must be between 0 and 1'),
	size: z
		.string()
		.min(1, 'size is required')
		.refine((v) => {
			const n = parseFloat(v)
			return !isNaN(n) && n > 0
		}, 'size must be a positive number'),
	side: z.enum(['BUY', 'SELL']),
}).strict()

export const CancelOrderSchema = z.object({
	orderId: z.string().min(1, 'orderId is required'),
})

/**
 * Top-up credits from a verified on-chain USDC payment.
 * `amount` accepts a string or number and is coerced to a number at runtime.
 */
export const TopupSchema = z.object({
	txHash: z.string().min(10).max(128),
	chain: z.string().min(1).max(32).default('base'),
	amount: z.union([z.string(), z.number()]).transform((v) => Number(v)),
})

/** Perp position quote request (Hyperliquid). */
export const PerpsQuoteSchema = z.object({
	market: z.string(),
	side: z.enum(['long', 'short']),
	size: z.number().positive(),
	leverage: z.number().min(1).max(20),
})

/** Numeric string (for DB numeric columns) — accepts string or number, stored as string. */
const numericString = z
	.union([z.string(), z.number()])
	.transform((v) => String(v))
	.refine((v) => v.trim() !== '' && !Number.isNaN(Number(v)) && Number(v) >= 0, {
		message: 'Must be a non-negative number',
	})

/** Create a native P2P offer (webapp). */
export const CreateP2POfferSchema = z
	.object({
		offerType: z.enum(['sell_crypto', 'buy_crypto']),
		fiatCurrency: z.string().length(3).toUpperCase(),
		cryptoAsset: z.string().min(1).max(20),
		cryptoChain: z.string().min(1).max(32).default('base'),
		pricePerUnit: numericString,
		minFiatAmount: numericString,
		maxFiatAmount: numericString,
		availableCrypto: z.string().max(78).optional(),
		paymentMethods: z.array(z.string().min(1).max(64)).min(1).max(20),
		region: z.string().max(8).optional(),
		terms: z.string().max(2000).optional(),
		paymentWindowMinutes: z.number().int().min(5).max(1440).default(30),
		makerWalletId: z.number().int().positive().optional(),
	})
	.refine((d) => Number(d.maxFiatAmount) >= Number(d.minFiatAmount), {
		message: 'maxFiatAmount must be >= minFiatAmount',
		path: ['maxFiatAmount'],
	})

export function formatZodErrors(error: z.ZodError): Record<string, string> {
	const fields: Record<string, string> = {}
	for (const issue of error.issues) {
		const path = issue.path.join('.') || '_root'
		fields[path] = issue.message
	}
	return fields
}

// ---------------------------------------------------------------
// MCP tool argument schemas
// ---------------------------------------------------------------
//
// These back the MCP `inputSchema` for read tools (see mcpTools.ts) so the
// constraints we advertise to agents are the ones the handlers apply.
//
// IMPORTANT on `limit`/`offset`: the handlers CLAMP out-of-range values rather
// than rejecting them (Math.min(Math.max(...))), and that behaviour is
// deliberately preserved — turning a clamp into a 400 would break agents that
// currently pass limit=100 and quietly receive the maximum. The bounds below
// therefore describe the EFFECTIVE range; values outside it are clamped, and
// each description says so, so an agent is never misled into believing it
// received more rows than the cap allows.

/** Wallet address in either EVM or Solana form. Exported for MCP schema derivation. */
export const anyWalletAddressSchema = walletAddressSchema

export const McpGetPortfolioSchema = z.object({
	wallet_address: walletAddressSchema,
	chain: z.string().optional(),
})

export const McpGetPricesSchema = z.object({
	symbols: z.string().min(1),
})

export const McpPerpsPositionsSchema = z.object({
	address: evmAddressSchema,
})

export const McpLendMarketsSchema = z.object({
	chain_id: z.number().int().positive().optional(),
})

export const McpLendMarketSchema = z.object({
	market_id: z.string().min(1),
	chain_id: z.number().int().positive().optional(),
})

export const McpPredictMarketsSchema = z.object({
	query: z.string().optional(),
	limit: z.number().int().min(1).max(50).optional(),
})

/** predict_market/_book/_price all take the same single market id. */
export const McpPredictMarketIdSchema = z.object({
	market_id: z.string().min(1),
})

export const McpPredictTradesSchema = z.object({
	market_id: z.string().min(1),
	limit: z.number().int().min(1).max(100).optional(),
})

export const McpGetSwapStatusSchema = z.object({
	swap_id: z.string().min(1),
})

export const McpGetSwapHistorySchema = z.object({
	status: z.string().optional(),
	limit: z.number().int().min(1).max(100).optional(),
	offset: z.number().int().min(0).optional(),
})

export const McpListWalletPoliciesSchema = z.object({
	wallet_address: walletAddressSchema.optional(),
})

/** list_chains and perps_markets take no arguments. */
export const McpNoArgsSchema = z.object({})

export const McpListTokensSchema = z.object({
	chain: z.string().optional(),
	search: z.string().optional(),
})

export const McpGetTempoTokensSchema = z.object({
	search: z.string().optional(),
})

/** `limit` is unbounded here because the handler clamps it instead of rejecting it. */
export const McpBrowseMppDirectorySchema = z.object({
	category: z.string().optional(),
	limit: z.coerce.number().optional(),
})

/** The MCP execute_swap tool, not ExecuteSwapSchema (POST /swap/execute, approval resubmit). */
export const McpExecuteSwapSchema = z.object({
	quote_id: z.string(),
	wallet_address: z.string(),
	// Only echoed back, so a numeric key is fine.
	idempotency_key: z.coerce.string().optional(),
})
