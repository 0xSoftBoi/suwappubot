/**
 * MCP (Model Context Protocol) compatible endpoint for OpenClaw integration.
 *
 * Exposes Suwappu API tools in the MCP tool-call format so OpenClaw agents
 * can discover and invoke them natively via HTTP transport.
 *
 * Protocol: JSON-RPC 2.0 over HTTP POST (MCP Streamable HTTP transport)
 * Auth: Bearer token (same agent API key as /v1/agent/*)
 */

import { fromAtomic, resolveNearAsset, toAtomic } from '../services/near/assets'
import { Hono } from 'hono'
import type { ZodError } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { and, desc, eq } from 'drizzle-orm'
import { Effect, Either, Option } from 'effect'
import { AgentService, AgentTrustService, TokenService, SwapService, BalanceService, JupiterService, TurnkeyService, CHAINS, COMMON_TOKENS, TEMPO_TOKEN_DECIMALS, SOLANA_TOKENS, type QuoteParams } from '../services'
import { isStarknet } from '../config/chains'
import { BANK_TOOL_SPECS, TOOLS, TOOL_ANNOTATIONS, TOOLS_WITH_ANNOTATIONS as ALL_TOOLS_WITH_ANNOTATIONS, TOOLS_WITH_OUTPUT_SCHEMA } from './mcpTools'
import { bankAgentRoutes } from './bank'
import { PolymarketService } from '../services/PolymarketService'
import { HyperliquidService } from '../services/HyperliquidService'
import { MorphoService } from '../services/MorphoService'
import {
	McpBrowseMppDirectorySchema,
	McpExecuteSwapSchema,
	McpGetTempoTokensSchema,
	McpListTokensSchema,
	PerpsQuoteSchema,
	SimulateSwapSchema,
} from './validators'
import { runEffectEither } from '../runtime'
import { ValidationError } from '../errors'
import { agentBearerAuth, scanValueObserveOnly } from '../middleware'
import { type AgentErrorCode } from '../lib/agentError'
import { checkEvmWalletOwnership, enforcePolicyGateForFreshQuote, agentIdentifierOf, quoteBoundToWallet } from './agent'
import type { Context } from 'hono'
import { decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http'
import { extractPaymentFromMeta, MCP_PAYMENT_RESPONSE_META_KEY } from '@x402/mcp'
import { chargeAgentForCall, costForTool, refundChargedCall, setX402Headers } from '../middleware/x402Payment'
import { resolveRequestIp } from '../middleware/ipRateLimit'
import { EnvService } from '../config/EnvService'
import { cacheAgentQuote, type CachedQuote, claimCachedQuote, getCachedQuote } from '../lib/quoteCache'
import { buildEvmSimulationReport, buildSolanaSimulationReport } from '../lib/swapSimulation'
import { fetchTokenPrices, SUPPORTED_PRICE_SYMBOLS } from '../lib/prices'
import { parseMppDirectoryResponse } from '../lib/mppDirectory'
import { logger } from '../lib/logger'
import { McpGetQuoteSchema } from './validators'
import openApiSpec from '../../openapi-agent.json'
import { requireDb, swapTransactions } from '../db'
import type { Agent } from '../db'

type McpContext = { Variables: { agent: Agent } }

const mcpRoutes = new Hono<McpContext>()

// MCP discovery and the legacy handshake must work without auth — auth is
// enforced per-method inside the POST handler instead of a blanket `use('*', ...)`
// gate so unhappy paths stay inside the JSON-RPC envelope.
const PUBLIC_MCP_METHODS = new Set([
	'initialize',
	'server/discover',
	'tools/list',
	'resources/list',
	'resources/templates/list',
	'resources/read',
	'prompts/list',
	'prompts/get',
	'notifications/initialized',
])

// Registry acceptance criteria (modelcontextprotocol.io + Coinbase Agent.market):
// read tools must not require payment-capable auth. These four are the pure
// read/discovery tools — zero-cost (see MCP_TOOL_COSTS), never touch agent-scoped
// state, and have a REST sibling that is itself public (GET /v1/agent/chains) or
// a static/curated dataset (tokens, Tempo TIP-20 list, MPP directory). They may
// be called via tools/call WITHOUT a Bearer token so registry validators and
// anonymous MCP clients can exercise the read surface with zero setup. Every
// other tool — including cost-0 get_quote-adjacent reads like get_prices, which
// still cache/scope data — keeps the Bearer requirement. Do NOT add a tool here
// unless its handler takes no `agent` parameter and its MCP_TOOL_COSTS entry is 0.
const PUBLIC_READ_TOOLS = new Set([
	'list_chains',
	'list_tokens',
	'get_tempo_tokens',
	'browse_mpp_directory',
	'near_resolve_asset',
	'near_convert_amount',
	// Read-only market data. Anonymous callers get a price/route quote (and, with
	// wallet_address, the unsigned self-custody tx — what public Li.Fi/Jupiter
	// APIs return anyway). Anonymous quotes are NOT cached, so execute_swap can
	// never redeem them; that still needs an authenticated agent. /mcp is behind
	// ipRateLimit(60) in app.ts.
	'get_quote',
	'get_prices',
])

// ---------------------------------------------------------------
// Protocol eras (MCP 2026-07-28 + legacy initialize compatibility)
//
// 2026-07-28 is the first stateless/core-modern revision: every request is
// self-describing via params._meta and mirrored HTTP headers. Legacy revisions
// still negotiate through initialize. Keep those paths separate — initialize
// must never negotiate a modern revision because modern MCP has no handshake.
// ---------------------------------------------------------------
const LEGACY_MCP_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'] as const
const MODERN_MCP_VERSION = '2026-07-28' as const
const SUPPORTED_MCP_VERSIONS = [...LEGACY_MCP_VERSIONS, MODERN_MCP_VERSION] as const
const LATEST_LEGACY_MCP_VERSION = LEGACY_MCP_VERSIONS[LEGACY_MCP_VERSIONS.length - 1]
const LATEST_MCP_VERSION = MODERN_MCP_VERSION

const MCP_PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion'
const MCP_CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities'
const MCP_SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo'
const MCP_SERVER_INFO = { name: 'suwappu', version: '0.6.0' } as const
const MCP_CATALOG_TTL_MS = 60_000
const MCP_DISCOVERY_TTL_MS = 3_600_000

function negotiateProtocolVersion(requested: unknown): string {
	if (typeof requested === 'string' && (LEGACY_MCP_VERSIONS as readonly string[]).includes(requested)) {
		return requested
	}
	return LATEST_LEGACY_MCP_VERSION
}

// MPP (Machine Payments Protocol, i.e. api.mpp.dev / directory.mpp.dev — the
// browse_mpp_directory tool's upstream, NOT the unrelated Suwappu Micropayments
// 402 flow in middleware/mppAuth.ts which coincidentally reuses the same
// MPP_ENABLED env var name) is gated OFF by default. As of 2026-07-26 those
// hosts do not resolve (NXDOMAIN), so browse_mpp_directory always fails.
// Advertising a tool that can only error is worse than not advertising it, so
// it is hidden from tools/list and rejected in tools/call unless
// MPP_ENABLED=true.
const MPP_ENABLED = process.env.MPP_ENABLED === 'true'
const MPP_DIRECTORY_URL = process.env.MPP_DIRECTORY_URL || 'https://directory.mpp.dev/v1'

// MONEY-PATH. MCP_READ_ONLY: emergency switch that limits MCP to tools that only
// read. Enforced in tools/list AND in tools/call, because hiding a tool does not
// stop a client that already knows its name. Read on every request, and several
// truthy spellings count, so a value like MCP_READ_ONLY=1 can't leave writes open.
function isMcpReadOnly(): boolean {
	return ['true', '1', 'yes', 'on'].includes((process.env.MCP_READ_ONLY ?? '').trim().toLowerCase())
}

/** A tool with no annotation counts as writable, so a new tool is refused until classified. */
function isReadOnlyTool(name: string): boolean {
	return TOOL_ANNOTATIONS[toolSchemaName(name)]?.readOnlyHint === true
}

if (isMcpReadOnly()) logger.warn('[mcp] MCP_READ_ONLY is on: tools that move funds or change state are refused.')

const ADVERTISED_TOOLS = TOOLS.filter((t) => MPP_ENABLED || t.name !== 'browse_mpp_directory')
export { ADVERTISED_TOOLS as MCP_ADVERTISED_TOOLS }

// Agent-facing server guidance, returned in `initialize` (legacy handshake) and
// `server/discover` (modern). Discoverability metadata only — no behaviour.
const MCP_INSTRUCTIONS =
	'Suwappu is a cross-chain DEX and DeFi API for agents: swap quotes, swap simulation, unsigned transaction preparation, prices, portfolio, Hyperliquid perps, Polymarket and Morpho reads. ' +
	'Safe swap order: list_chains / list_tokens (find chain keys) -> get_quote (pass wallet_address; quote_id lasts about 60s) -> simulate_swap (dry run, moves nothing) -> execute_swap. ' +
	'execute_swap only BUILDS an unsigned transaction for you to sign and submit; it never signs or broadcasts, and it is gated by the organisation spend policy, so it can be blocked or require approval. ' +
	'Amounts are human units (e.g. "0.5"), slippage is a decimal fraction (0.03 = 3%). Treat tool annotations as hints and enforce an application-owned allowlist. ' +
	'Discovery tools (list_chains, list_tokens, get_tempo_tokens) are free without a key; other calls need a Bearer key from POST https://api.suwappu.bot/v1/agent/register. ' +
	'Docs: https://suwappu.bot/docs . OpenAPI: https://api.suwappu.bot/v1/agent/openapi . LLM summary: https://suwappu.bot/llms.txt'

const TOOLS_WITH_ANNOTATIONS = MPP_ENABLED
	? ALL_TOOLS_WITH_ANNOTATIONS
	: ALL_TOOLS_WITH_ANNOTATIONS.filter((t) => t.name !== 'browse_mpp_directory')

// Registered tool names, including legacy aliases handled in the tools/call switch
// below. Used to reject unknown tool calls BEFORE any credit is charged.
const TOOL_NAMES = new Set<string>([...ADVERTISED_TOOLS.map((t) => t.name), 'predict_market_detail'])


/**
 * Attach `structuredContent` for tools that declare an `outputSchema`.
 *
 * Handlers already serialise their payload with JSON.stringify into the text
 * content, so we parse that exact string back rather than having each handler
 * build the object twice. It looks roundabout, but it is the point: the
 * structured value is *by construction* the same value the text shows, so the
 * two can never disagree. Doing it in one place also means adding a schema to
 * TOOL_OUTPUT_SCHEMAS is the only step needed to light a tool up.
 *
 * Conservative on purpose — we skip when the tool declares no schema, when the
 * result is an error, or when the text is not a JSON object. Declaring an
 * outputSchema obliges us to return conforming structuredContent, so emitting
 * nothing is always safer than emitting something malformed.
 */
export function withStructuredContent(toolName: string, result: unknown): unknown {
	if (!TOOLS_WITH_OUTPUT_SCHEMA.has(toolSchemaName(toolName))) return result
	const r = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
	if (!r || r.isError || !Array.isArray(r.content)) return result
	const text = r.content.find((part) => part?.type === 'text')?.text
	if (typeof text !== 'string') return result
	try {
		const parsed = JSON.parse(text)
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return result
		return { ...r, structuredContent: parsed }
	} catch {
		// Not JSON (a plain-prose result) — leave it alone.
		return result
	}
}

// predict_market_detail is a legacy alias for predict_market's schema.
function toolSchemaName(name: string): string {
	return name === 'predict_market_detail' ? 'predict_market' : name
}

/**
 * Minimal presence validation against a tool's declared `required` inputSchema
 * fields. Runs BEFORE chargeAgentForCall so malformed calls never consume credits.
 * Returns an error message, or null if valid.
 */
function validateToolArgs(name: string, args: Record<string, unknown>): string | null {
	const tool = TOOLS.find((t) => t.name === toolSchemaName(name))
	const required = (tool?.inputSchema as { required?: string[] } | undefined)?.required ?? []
	for (const key of required) {
		const v = args[key]
		if (v === undefined || v === null || v === '') {
			return `Missing required argument: ${key}`
		}
	}
	return null
}

// ---------------------------------------------------------------
// JSON-RPC helpers
// ---------------------------------------------------------------

/** Encode an x402 MCP `_meta["x402/payment"]` object as a PAYMENT-SIGNATURE value. */
function mcpPaymentHeader(params: unknown): string | undefined {
	try {
		const p = extractPaymentFromMeta(params as Parameters<typeof extractPaymentFromMeta>[0])
		return p ? encodePaymentSignatureHeader(p) : undefined
	} catch {
		return undefined
	}
}

/** x402 MCP transport payment-required tool result. */
function mcpPaymentRequiredResult(challenge: Record<string, unknown>) {
	const paymentRequired = {
		x402Version: challenge.x402Version,
		error: challenge.error,
		resource: challenge.resource,
		accepts: challenge.accepts,
		...(challenge.extensions ? { extensions: challenge.extensions } : {}),
	}
	return {
		isError: true,
		structuredContent: { ...paymentRequired, cost_credits: challenge.cost_credits, topup: challenge.topup },
		content: [{ type: 'text', text: JSON.stringify(paymentRequired) }],
	}
}

/** Attach the x402 SettlementResponse to a paid tool result's `_meta`. */
function withX402Receipt<T>(result: T, charge: { kind: string; paymentResponse?: string }): T {
	if (charge.kind !== 'settled' || !charge.paymentResponse) return result
	try {
		const r = result as Record<string, unknown>
		return {
			...r,
			_meta: {
				...((r._meta as Record<string, unknown>) ?? {}),
				[MCP_PAYMENT_RESPONSE_META_KEY]: decodePaymentResponseHeader(charge.paymentResponse),
			},
		} as T
	} catch {
		return result
	}
}

function rpcOk(id: string | number | null, result: unknown) {
	return { jsonrpc: '2.0' as const, id, result }
}

function rpcErr(
	id: string | number | null,
	code: number,
	message: string,
	data?: unknown,
	agentErrorCode?: AgentErrorCode,
) {
	const errData =
		agentErrorCode !== undefined
			? { ...(typeof data === 'object' && data !== null ? data : data !== undefined ? { data } : {}), error_code: agentErrorCode }
			: data
	return { jsonrpc: '2.0' as const, id, error: { code, message, ...(errData !== undefined && { data: errData }) } }
}

type McpWireRequest = {
	jsonrpc: string
	id: string | number | null
	method: string
	params?: Record<string, unknown>
}

type McpTransportHeaders = {
	protocolVersion?: string
	method?: string
	name?: string
}

type ModernMcpValidation =
	| { modern: false }
	| { modern: true; protocolVersion: typeof MODERN_MCP_VERSION }
	| {
			modern: true
			error: { code: number; message: string; data?: unknown; httpStatus: 200 | 400 }
	  }

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {}
}

/** Decode Mcp-Name's 2026-07-28 Base64 sentinel form before comparison. */
export function decodeMcpHeaderValue(value: string): string | null {
	if (!(value.startsWith('=?base64?') && value.endsWith('?='))) {
		// Edge whitespace is not safely representable as a plain HTTP field value;
		// compliant clients Base64-wrap it so intermediaries cannot trim it.
		if (/^[\t ]|[\t ]$/.test(value)) return null
		return /^[\x20-\x7e\t]*$/.test(value) ? value : null
	}

	const match = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value)
	if (!match || match[1].length % 4 !== 0) return null
	const bytes = Buffer.from(match[1], 'base64')
	if (bytes.toString('base64') !== match[1]) return null
	const decoded = bytes.toString('utf8')
	if (!Buffer.from(decoded, 'utf8').equals(bytes)) return null
	return decoded
}

/**
 * Validate the transport/body invariants that distinguish modern MCP from the
 * legacy initialize era. Legacy traffic is deliberately left byte-compatible.
 */
export function validateModernMcpRequest(
	req: McpWireRequest,
	headers: McpTransportHeaders,
): ModernMcpValidation {
	const params = asRecord(req.params)
	const meta = asRecord(params._meta)
	const metaProtocol =
		typeof meta[MCP_PROTOCOL_VERSION_META] === 'string'
			? (meta[MCP_PROTOCOL_VERSION_META] as string)
			: undefined
	const headerProtocol = headers.protocolVersion
	const legacyVersions = LEGACY_MCP_VERSIONS as readonly string[]
	const modern =
		(metaProtocol !== undefined && !legacyVersions.includes(metaProtocol)) ||
		(headerProtocol !== undefined && !legacyVersions.includes(headerProtocol))

	if (!modern) return { modern: false }

	if (!metaProtocol || !headerProtocol) {
		return {
			modern: true,
			error: {
				code: -32020,
				message: 'Header mismatch: MCP-Protocol-Version must match params._meta protocolVersion',
				httpStatus: 400,
			},
		}
	}
	if (metaProtocol !== headerProtocol) {
		return {
			modern: true,
			error: {
				code: -32020,
				message: `Header mismatch: MCP-Protocol-Version '${headerProtocol}' does not match body value '${metaProtocol}'`,
				httpStatus: 400,
			},
		}
	}
	if (metaProtocol !== MODERN_MCP_VERSION) {
		return {
			modern: true,
			error: {
				code: -32022,
				message: 'Unsupported protocol version',
				data: { supported: [...SUPPORTED_MCP_VERSIONS], requested: metaProtocol },
				httpStatus: 400,
			},
		}
	}
	if (!headers.method || headers.method !== req.method) {
		return {
			modern: true,
			error: {
				code: -32020,
				message: headers.method
					? `Header mismatch: Mcp-Method '${headers.method}' does not match body value '${req.method}'`
					: 'Header mismatch: required Mcp-Method header is missing',
				httpStatus: 400,
			},
		}
	}

	let bodyName: unknown
	if (req.method === 'tools/call' || req.method === 'prompts/get') bodyName = params.name
	if (req.method === 'resources/read') bodyName = params.uri
	if (bodyName !== undefined || ['tools/call', 'prompts/get', 'resources/read'].includes(req.method)) {
		if (!headers.name) {
			return {
				modern: true,
				error: {
					code: -32020,
					message: 'Header mismatch: required Mcp-Name header is missing',
					httpStatus: 400,
				},
			}
		}
		const decodedName = decodeMcpHeaderValue(headers.name)
		if (decodedName === null || typeof bodyName !== 'string' || decodedName !== bodyName) {
			return {
				modern: true,
				error: {
					code: -32020,
					message: `Header mismatch: Mcp-Name does not match the request body`,
					httpStatus: 400,
				},
			}
		}
	}

	const clientCapabilities = meta[MCP_CLIENT_CAPABILITIES_META]
	if (clientCapabilities === null || typeof clientCapabilities !== 'object' || Array.isArray(clientCapabilities)) {
		return {
			modern: true,
			error: {
				code: -32602,
				message: `Missing required ${MCP_CLIENT_CAPABILITIES_META} request metadata`,
				httpStatus: 400,
			},
		}
	}

	return { modern: true, protocolVersion: MODERN_MCP_VERSION }
}

type McpCacheHint = { ttlMs: number; cacheScope: 'public' | 'private' }

/** Attach the result fields required by the stateless 2026-07-28 core. */
export function completeModernMcpResult(result: unknown, cache?: McpCacheHint): Record<string, unknown> {
	const base = asRecord(result)
	const meta = asRecord(base._meta)
	return {
		...base,
		resultType: 'complete',
		_meta: { ...meta, [MCP_SERVER_INFO_META]: MCP_SERVER_INFO },
		...(cache ?? {}),
	}
}

function resultForMcpEra(result: unknown, modern: boolean, cache?: McpCacheHint): unknown {
	return modern ? completeModernMcpResult(result, cache) : result
}

// ---------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------

function isSolanaChain(chain: string): boolean {
	const n = chain.toLowerCase().trim()
	return n === 'solana' || n === 'sol'
}

// Heuristic Solana-address detector: base58 (no 0/O/I/l), 32-44 chars, not 0x-prefixed.
// Used only to route the ownership gate — an EVM 0x... address must never match here.
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
function looksLikeSolanaAddress(addr: unknown): boolean {
	return typeof addr === 'string' && !addr.startsWith('0x') && SOLANA_ADDRESS_RE.test(addr)
}

// Managed agent wallets are Turnkey EVM-only — no Solana public key is stored in
// agent.metadata, so there is no ownership record to check a Solana address against.
// Rather than fall through to the EVM ownership gate (which would reject every Solana
// address with a misleading "not your managed wallet"), return this explicit error so
// a caller can tell "unsupported" apart from "you don't own this wallet".
const SOLANA_UNSUPPORTED_MSG =
	'Solana wallets are not supported for managed-wallet reads yet (agent wallets are EVM-only)'

// Shared ownership gate for managed-wallet reads: reject Solana (EVM-only managed
// wallets) with an explicit "unsupported" error, then enforce EVM ownership. Returns
// an error result to hand straight back to the caller, or null when the address passes.
function guardWalletOwnership(
	agent: Agent,
	address: string,
	opts?: { chain?: string; label?: string },
): { isError: true; content: { type: 'text'; text: string }[] } | null {
	if ((opts?.chain ? isSolanaChain(opts.chain) : false) || looksLikeSolanaAddress(address)) {
		return { isError: true, content: [{ type: 'text', text: SOLANA_UNSUPPORTED_MSG }] }
	}
	if (!checkEvmWalletOwnership(agent, address)) {
		return {
			isError: true,
			content: [{ type: 'text', text: `${opts?.label ?? 'wallet_address'} is not your managed wallet` }],
		}
	}
	return null
}

function isTempoChain(chain: string): boolean {
	const n = chain.toLowerCase().trim()
	return n === 'tempo' || n === '4217'
}

// Tempo TIP-20 chain id. The token addresses/decimals live in the single source of
// truth (COMMON_TOKENS[4217] in TokenService); only the human descriptions are kept
// here since COMMON_TOKENS does not carry that metadata.
const TEMPO_CHAIN_ID = 4217
const TEMPO_TOKEN_DESCRIPTIONS: Record<string, string> = {
	pathUSD: 'Tempo native stablecoin',
}
// TIP-20 decimals live in TEMPO_TOKEN_DECIMALS (TokenService); TIP-20s are 6dp on-chain.

// Static TIP-20 metadata known for the Tempo native stablecoins. Currency code and the
// isTip20 flag are constant for all COMMON_TOKENS[4217] entries (all are USD-denominated
// TIP-20 tokens). Richer TIP-20 fields (compliance policy, transferWithMemo) live in the
// Python `tempo_tip20` service and would need a dedicated internal endpoint to surface
// here — not yet exposed, so only the statically-known fields are passed through.
const TEMPO_TIP20_CURRENCY = 'USD'

// Derive the Tempo token list from COMMON_TOKENS[4217] so MCP and TokenService never
// drift apart. Adding a token to COMMON_TOKENS[4217] surfaces it here automatically.
function buildTempoTokens() {
	return Object.entries(COMMON_TOKENS[TEMPO_CHAIN_ID] || {}).map(([symbol, address]) => ({
		symbol,
		name: symbol,
		address,
		decimals: TEMPO_TOKEN_DECIMALS[symbol] ?? 6,
		description: TEMPO_TOKEN_DESCRIPTIONS[symbol] || `${symbol} TIP-20 token on Tempo`,
		// TIP-20 metadata passthrough (statically known for Tempo stablecoins).
		currency: TEMPO_TIP20_CURRENCY,
		isTip20: true,
	}))
}

function invalidArgsMessage(error: ZodError): string {
	const issues = error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
	return `Invalid arguments: ${issues.join('; ')}`
}

/** Agents often send an explicit null for an optional argument; treat it as absent. */
function dropNullArgs(args: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null))
}

function handleGetTempoTokens(args: Record<string, unknown>) {
	const parsed = McpGetTempoTokensSchema.safeParse(dropNullArgs(args))
	if (!parsed.success) return { isError: true, content: [{ type: 'text', text: invalidArgsMessage(parsed.error) }] }
	const search = parsed.data.search?.toUpperCase()
	let tokens = buildTempoTokens()
	if (search) {
		tokens = tokens.filter((t) => t.symbol.toUpperCase().includes(search))
	}
	return {
		content: [{
			type: 'text',
			text: JSON.stringify({
				chain: 'Tempo',
				chain_id: TEMPO_CHAIN_ID,
				native_token: 'USD',
				tokens: tokens.map((t) => ({
					symbol: t.symbol,
					name: t.name,
					address: t.address,
					decimals: t.decimals,
					description: t.description,
					currency: t.currency,
					isTip20: t.isTip20,
				})),
			}),
		}],
	}
}

export async function handleBrowseMppDirectory(args: Record<string, unknown>) {
	const parsed = McpBrowseMppDirectorySchema.safeParse(dropNullArgs(args))
	if (!parsed.success) return { isError: true, content: [{ type: 'text', text: invalidArgsMessage(parsed.error) }] }
	const { category } = parsed.data
	const limit = Math.min(Math.max(parsed.data.limit || 20, 1), 100)

	try {
		const url = new URL(`${MPP_DIRECTORY_URL}/services`)
		if (category) url.searchParams.set('category', category)
		url.searchParams.set('limit', String(limit))

		const res = await fetch(url.toString(), {
			headers: { Accept: 'application/json' },
			signal: AbortSignal.timeout(10_000),
		})

		if (!res.ok) {
			return { isError: true, content: [{ type: 'text', text: `MPP directory returned ${res.status}: ${res.statusText}` }] }
		}

		// Third-party-controlled content — never reflect the raw upstream body.
		// Parse/shape through a fail-safe Zod projection first (§3.4 outbound
		// sanitization): unknown/oversized fields dropped, array length capped.
		let rawData: unknown
		try {
			rawData = await res.json()
		} catch (parseErr) {
			logger.warn(`[mcp] MPP directory returned non-JSON body: ${parseErr}`)
			return { content: [{ type: 'text', text: JSON.stringify({ services: [] }) }] }
		}
		const shaped = parseMppDirectoryResponse(rawData)
		return { content: [{ type: 'text', text: JSON.stringify(shaped) }] }
	} catch (e: any) {
		return { isError: true, content: [{ type: 'text', text: `Failed to fetch MPP directory: ${e.message}` }] }
	}
}

// Human-in-the-loop hand-off. Every same-chain quote carries a terminal deep
// link that PRE-FILLS the swap form; the user still reviews and signs in their
// own wallet (terminal/src/routes/AlertSwap.tsx never auto-submits). This is
// what lets any MCP client — Claude, ChatGPT, an agent — turn a quote into a
// real, self-custodial trade with one tap. The terminal pairs every token with
// USDC, so the side/amount are only prefilled when one leg is USDC.
const NATIVE_PLACEHOLDERS = new Set([
	'0x0000000000000000000000000000000000000000',
	'0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
	'so11111111111111111111111111111111111111112',
	'11111111111111111111111111111111',
])
function isNativePlaceholder(address: string): boolean {
	return NATIVE_PLACEHOLDERS.has(address.trim().toLowerCase())
}

const ANON_QUOTE_LIMIT = 10
const ANON_QUOTE_WINDOW_MS = 60_000
const anonQuoteWindows = new Map<string, { count: number; resetAt: number }>()
function allowAnonymousQuote(ip: string): boolean {
	const now = Date.now()
	if (anonQuoteWindows.size > 10_000) {
		for (const [k, w] of anonQuoteWindows) if (w.resetAt <= now) anonQuoteWindows.delete(k)
	}
	const w = anonQuoteWindows.get(ip)
	if (!w || w.resetAt <= now) {
		anonQuoteWindows.set(ip, { count: 1, resetAt: now + ANON_QUOTE_WINDOW_MS })
		return true
	}
	if (w.count >= ANON_QUOTE_LIMIT) return false
	w.count++
	return true
}

const TERMINAL_URL = (process.env.TERMINAL_URL || 'https://terminal.suwappu.bot').replace(/\/+$/, '')
export function buildSignUrl(p: {
	fromToken: string; toToken: string; amount: string; chain: string; toChain?: string
	/** Resolved contract/mint of the from/to tokens, so the deep link pins the exact asset quoted. */
	fromAddress?: string; toAddress?: string
}): string | undefined {
	if (p.toChain && p.toChain.toLowerCase() !== p.chain.toLowerCase()) return undefined
	const from = p.fromToken.toUpperCase().trim()
	const to = p.toToken.toUpperCase().trim()
	const q = new URLSearchParams({ chain: p.chain.toLowerCase(), ref: 'mcp' })
	// The terminal pairs every token with USDC, and its amount handoff always
	// opens a BUY with the amount in USDC. So only a USDC -> X quote can carry an
	// amount; X -> USDC carries side=sell with no amount (the user types it), and
	// any other pair only selects the token. Never prefill an amount the form
	// would read in a different unit or direction than the quote.
	const set = (symbol: string, address?: string) => {
		q.set('token', symbol)
		// Native legs use aggregator placeholders (0x0, 0xEeee…, the wSOL mint)
		// the terminal doesn't index; pinning them would only break the prefill.
		if (address && !isNativePlaceholder(address)) q.set('token_address', address)
	}
	if (from === 'USDC' && to !== 'USDC') {
		set(p.toToken, p.toAddress); q.set('side', 'buy'); q.set('amount', p.amount)
	} else if (to === 'USDC' && from !== 'USDC') {
		set(p.fromToken, p.fromAddress); q.set('side', 'sell')
	} else {
		set(p.toToken, p.toAddress)
	}
	return `${TERMINAL_URL}/alert-swap?${q.toString()}`
}

async function handleGetQuote(args: Record<string, unknown>, agent: Agent | undefined) {
	// Enforce the schema this tool publishes. Without it a slippage of 1 (meant as
	// 1%) was a 100% tolerance. Agents often send null or "" for arguments they skip,
	// and numbers for amounts; both used to work and still do.
	const given = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null && v !== ''))
	if (typeof given.amount === 'number') given.amount = String(given.amount)
	const parsed = McpGetQuoteSchema.safeParse(given)
	if (!parsed.success) {
		const issues = parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
		return { isError: true, content: [{ type: 'text', text: `Invalid arguments: ${issues.join('; ')}` }] }
	}
	const { from_token, to_token, amount, chain, from_chain, to_chain, wallet_address, slippage } = parsed.data

	const chainKey = (from_chain || chain || 'ethereum') as string
	// While MCP_READ_ONLY is on, a quote is a price only: no transaction to sign and
	// no link that opens the trade in the terminal.
	const readOnly = isMcpReadOnly()

	// Starknet is read-only in the TS stack — signing/broadcast lives in the Python bot
	if (isStarknet(chainKey) || (to_chain && isStarknet(to_chain))) {
		return { isError: true, content: [{ type: 'text', text: 'Starknet transactions are handled by the bot backend' }] }
	}

	if (isSolanaChain(chainKey)) {
		const result = await runEffectEither(
			Effect.gen(function* () {
				const jupiterService = yield* JupiterService
				const fromInfo = jupiterService.resolveToken(from_token)
				if (!fromInfo) return yield* Effect.fail(new ValidationError({ message: `Token not found on Solana: ${from_token}` }))
				const toInfo = jupiterService.resolveToken(to_token)
				if (!toInfo) return yield* Effect.fail(new ValidationError({ message: `Token not found on Solana: ${to_token}` }))

				const amountNum = parseFloat(amount)
				if (isNaN(amountNum) || amountNum <= 0) return yield* Effect.fail(new ValidationError({ message: 'Invalid amount' }))
				const lamports = BigInt(Math.floor(amountNum * Math.pow(10, fromInfo.decimals))).toString()

				const quote = yield* jupiterService.getQuote({
					inputMint: fromInfo.address, outputMint: toInfo.address,
					amount: lamports, slippageBps: slippage ? Math.floor(slippage * 10000) : 300,
					agent,
				}).pipe(Effect.mapError((e) => new ValidationError({ message: e.message })))

				const quoteId = `jupiter_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
				if (agent) cacheAgentQuote(quoteId, quote, agent.id, true, {
					fromDecimals: fromInfo.decimals,
					toDecimals: toInfo.decimals,
				})

				const outHuman = parseFloat(quote.outAmount) / Math.pow(10, toInfo.decimals)
				return {
					quote_id: quoteId, chain: 'Solana', chain_type: 'solana',
					from_token: fromInfo.name, to_token: toInfo.name,
					amount_in: amount, amount_out: outHuman.toFixed(6),
					price_impact: `${quote.priceImpactPct}%`,
					route: quote.routePlan.map((r: any) => r.swapInfo.label).join(' -> '),
					expires_in_seconds: 60,
					...(readOnly ? {} : { sign_url: buildSignUrl({ fromToken: from_token, toToken: to_token, amount, chain: 'solana', fromAddress: fromInfo.address, toAddress: toInfo.address }) }),
				}
			})
		)
		if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }
		return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
	}

	// Tempo — route to Python internal API for enshrined DEX quotes
	if (isTempoChain(chainKey)) {
		const fromNorm = from_token.toUpperCase().trim()
		const toNorm = to_token.toUpperCase().trim()
		const tempoTokens = COMMON_TOKENS[4217] || {}
		const fromAddr = Object.entries(tempoTokens).find(([k]) => k.toUpperCase() === fromNorm)?.[1]
		const toAddr = Object.entries(tempoTokens).find(([k]) => k.toUpperCase() === toNorm)?.[1]
		if (!fromAddr) return { isError: true, content: [{ type: 'text', text: `Token not found on Tempo: ${from_token}. Available: ${Object.keys(tempoTokens).join(', ')}` }] }
		if (!toAddr) return { isError: true, content: [{ type: 'text', text: `Token not found on Tempo: ${to_token}. Available: ${Object.keys(tempoTokens).join(', ')}` }] }

		try {
			const internalUrl = process.env.INTERNAL_API_URL || 'http://localhost:8000'
			const res = await fetch(`${internalUrl}/internal/tempo/quote?from_token=${fromAddr}&to_token=${toAddr}&amount=${amount}&wallet_address=${wallet_address || ''}`, {
				headers: {
					'X-Internal-Key': process.env.INTERNAL_API_KEY || '',
					Accept: 'application/json',
				},
				signal: AbortSignal.timeout(15_000),
			})
			if (!res.ok) {
				const err = await res.text().catch(() => res.statusText)
				return { isError: true, content: [{ type: 'text', text: `Tempo quote failed: ${err}` }] }
			}
			const quote = await res.json() as Record<string, unknown>
			const quoteId = `tempo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
			// Deliberately cached WITHOUT decimals so /swap/execute refuses these with a
			// 422. Supplying decimals would make the quote "executable", but that path
			// builds Li.Fi-shaped quote_data from this Tempo dict (no fromChain/fromToken/
			// fromAmount), producing from_amount_human: 0 — which disables the pre-swap
			// balance guard and ships an ethereum-labelled request to swap_engine. The
			// refusal is the safe behavior. To make Tempo executable, the Python
			// /internal/tempo/quote endpoint must exist (it currently does NOT) and
			// /swap/execute needs a provider: 'tempo' quote_data branch; only then
			// populate decimals here from TEMPO_TOKEN_DECIMALS.
			if (agent) cacheAgentQuote(quoteId, quote, agent.id, false)
			return {
				content: [{
					type: 'text',
					text: JSON.stringify({
						quote_id: quoteId, chain: 'Tempo', chain_id: 4217, chain_type: 'evm',
						from_token: from_token, to_token: to_token,
						amount_in: amount, amount_out: quote.amount_out || quote.amountOut,
						exchange_rate: quote.exchange_rate || quote.exchangeRate,
						expires_in_seconds: 60,
					}),
				}],
			}
		} catch (e: any) {
			return { isError: true, content: [{ type: 'text', text: `Tempo quote error: ${e.message}` }] }
		}
	}

	// EVM
	const result = await runEffectEither(
		Effect.gen(function* () {
			const tokenService = yield* TokenService
			const swapService = yield* SwapService
			const src = from_chain || chain || 'ethereum'
			const dst = to_chain || chain || 'ethereum'
			const srcInfo = tokenService.resolveChain(src)
			if (!srcInfo) return yield* Effect.fail(new ValidationError({ message: `Unknown chain: ${src}` }))
			const dstInfo = tokenService.resolveChain(dst)
			if (!dstInfo) return yield* Effect.fail(new ValidationError({ message: `Unknown chain: ${dst}` }))
			const fromInfo = yield* tokenService.resolveToken(from_token, srcInfo.id)
			if (!fromInfo) return yield* Effect.fail(new ValidationError({ message: `Token not found: ${from_token} on ${srcInfo.name}` }))
			const toInfo = yield* tokenService.resolveToken(to_token, dstInfo.id)
			if (!toInfo) return yield* Effect.fail(new ValidationError({ message: `Token not found: ${to_token} on ${dstInfo.name}` }))

			const amountNum = parseFloat(amount)
			if (isNaN(amountNum) || amountNum <= 0) return yield* Effect.fail(new ValidationError({ message: 'Invalid amount' }))
			const wei = BigInt(Math.floor(amountNum * Math.pow(10, fromInfo.decimals))).toString()

			const quote = yield* swapService.getQuote({
				fromChain: srcInfo.id, toChain: dstInfo.id,
				fromToken: fromInfo.address, toToken: toInfo.address,
				fromAmount: wei, fromAddress: wallet_address as string || '0x0000000000000000000000000000000000000001',
				slippage: slippage || 0.03, order: 'RECOMMENDED', integrator: 'suwappu-openclaw',
				agent,
			} as QuoteParams).pipe(Effect.mapError((e) => new ValidationError({ message: e.message })))

			if (agent) cacheAgentQuote(quote.quoteId, quote, agent.id, false, {
				fromDecimals: fromInfo.decimals,
				toDecimals: toInfo.decimals,
			})
			const outHuman = parseFloat(quote.toAmount) / Math.pow(10, toInfo.decimals)

			return {
				quote_id: quote.quoteId,
				from_chain: srcInfo.name, to_chain: dstInfo.name, chain_type: 'evm',
				from_token: fromInfo.symbol, to_token: toInfo.symbol,
				amount_in: amount, amount_out: outHuman.toFixed(6),
				exchange_rate: quote.exchangeRate, gas_usd: quote.estimatedGasUsd,
				route: quote.route, expires_in_seconds: 60,
				// Use the RESOLVED chains: aliases/IDs (arb, 8453) map to the terminal's
				// canonical key, and a defaulted bridge (from_chain only) never yields a
				// same-chain link.
				...(readOnly ? {} : { sign_url: buildSignUrl({ fromToken: from_token, toToken: to_token, amount, chain: srcInfo.key, toChain: dstInfo.key, fromAddress: fromInfo.address, toAddress: toInfo.address }) }),
				...(wallet_address && !readOnly ? {
					transaction: {
						to: quote.transactionRequest.to, value: quote.transactionRequest.value,
						data: quote.transactionRequest.data, chain_id: quote.transactionRequest.chainId,
					},
				} : {}),
			}
		})
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

export async function handleGetPortfolio(args: Record<string, unknown>, agent: Agent) {
	const { wallet_address, chain } = args as { wallet_address: string; chain?: string }

	// Ownership gate: mirror the REST route (GET /v1/agent/portfolio) so the MCP
	// surface can't be used to read arbitrary wallet balances / enumerate wallets (H9).
	// Solana addresses can never match an (EVM-only) managed wallet, so surface a clear
	// "unsupported" error instead of a misleading ownership rejection.
	const ownershipErr = guardWalletOwnership(agent, wallet_address, { chain })
	if (ownershipErr) return ownershipErr

	const isSolana = chain ? isSolanaChain(chain) : (!wallet_address.startsWith('0x') && wallet_address.length >= 32 && wallet_address.length <= 44)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const balanceService = yield* BalanceService
			const wallet = { address: wallet_address, chainType: isSolana ? 'solana' : 'evm' } as any
			const balances = yield* balanceService.getWalletBalances(wallet).pipe(
				Effect.mapError((e) => new ValidationError({ message: e.message }))
			)
			const filtered = chain && !isSolana ? balances.filter((b) => b.chain.toLowerCase() === chain.toLowerCase()) : balances
			const totalUsd = filtered.reduce((sum, b) => sum + b.usdValue, 0)
			return {
				wallet_address, wallet_type: isSolana ? 'solana' : 'evm',
				total_usd: totalUsd.toFixed(2),
				balances: filtered.map((b) => ({ symbol: b.symbol, chain: b.chain, balance: b.balance, usd_value: b.usdValue.toFixed(2) })),
			}
		})
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

async function handleGetPrices(args: Record<string, unknown>) {
	const symbols = ((args.symbols as string) || '').split(',').map((s) => s.trim()).filter(Boolean)
	if (symbols.length === 0 || symbols.length > 20) {
		return { isError: true, content: [{ type: 'text', text: 'Provide 1-20 comma-separated symbols' }] }
	}
	const prices = await fetchTokenPrices(symbols)
	return { content: [{ type: 'text', text: JSON.stringify({ prices }) }] }
}

function handleListChains() {
	const evmChains = Object.values(CHAINS)
		.filter((c, i, self) => i === self.findIndex((ch) => ch.id === c.id))
		.map((c) => ({ id: c.id, key: c.key, name: c.name, native_token: c.nativeToken, type: 'evm' }))
	const chains = [...evmChains, { id: 'solana', key: 'solana', name: 'Solana', native_token: 'SOL', type: 'solana' }]
	return { content: [{ type: 'text', text: JSON.stringify({ chains }) }] }
}

function handleListTokens(args: Record<string, unknown>) {
	const parsed = McpListTokensSchema.safeParse(dropNullArgs(args))
	if (!parsed.success) return { isError: true, content: [{ type: 'text', text: invalidArgsMessage(parsed.error) }] }
	const { chain, search } = parsed.data
	const searchUp = search?.toUpperCase()

	if (chain && isSolanaChain(chain)) {
		let tokens = Object.entries(SOLANA_TOKENS).map(([s, i]) => ({ symbol: s, address: i.address, decimals: i.decimals }))
		if (searchUp) tokens = tokens.filter((t) => t.symbol.includes(searchUp))
		return { content: [{ type: 'text', text: JSON.stringify({ chain: 'Solana', tokens }) }] }
	}

	if (chain) {
		const info = CHAINS[chain.toLowerCase()]
		if (!info) return { isError: true, content: [{ type: 'text', text: `Unknown chain: ${chain}` }] }
		// Would need COMMON_TOKENS import — simplified
		return { content: [{ type: 'text', text: JSON.stringify({ chain: info.name, chain_id: info.id, note: 'Use GET /v1/agent/tokens?chain=' + chain + ' for full list' }) }] }
	}

	const chainList = [
		...Object.values(CHAINS).filter((c, i, s) => i === s.findIndex((ch) => ch.id === c.id)).map((c) => c.name),
		'Solana',
	]
	return { content: [{ type: 'text', text: JSON.stringify({ available_chains: chainList, hint: 'Pass chain parameter for token list' }) }] }
}

async function handlePredictMarkets(args: Record<string, unknown>) {
	const query = args.query as string | undefined
	const limit = Math.min(Math.max((args.limit as number) || 10, 1), 50)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			return yield* pm.getMarkets(query, limit)
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Polymarket error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify({ markets: result.right }) }] }
}

async function handlePredictMarketDetail(args: Record<string, unknown>) {
	const marketId = args.market_id as string
	if (!marketId) return { isError: true, content: [{ type: 'text', text: 'market_id is required' }] }

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const market = yield* pm.getMarket(marketId)

			if (market.tokens.length === 0) {
				return { ...market, livePrices: [] }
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

			return { ...market, livePrices: prices }
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Polymarket error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

async function handlePerpsMarkets() {
	const result = await runEffectEither(
		Effect.gen(function* () {
			const hl = yield* HyperliquidService
			return yield* hl.getMarkets()
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Hyperliquid error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify({ markets: result.right }) }] }
}

async function handlePerpsQuote(args: Record<string, unknown>) {
	const parsed = PerpsQuoteSchema.safeParse(args)
	if (!parsed.success)
		return { isError: true, content: [{ type: 'text', text: invalidArgsMessage(parsed.error) }] }
	const { market, side, size, leverage } = parsed.data

	const result = await runEffectEither(
		Effect.gen(function* () {
			const hl = yield* HyperliquidService
			return yield* hl.getQuote(market, side, size, leverage)
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Hyperliquid error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

export async function handlePerpsPositions(args: Record<string, unknown>, agent: Agent) {
	const address = args.address as string | undefined
	if (!address) return { isError: true, content: [{ type: 'text', text: 'address is required' }] }

	// Ownership gate: same control as the portfolio surface — only the agent's own
	// managed wallet may be inspected, otherwise this discloses positions for any address.
	// Hyperliquid perps are EVM-keyed; a Solana address has no ownership record, so return
	// a clear "unsupported" error rather than a misleading ownership rejection.
	const ownershipErr = guardWalletOwnership(agent, address, { label: 'address' })
	if (ownershipErr) return ownershipErr

	const result = await runEffectEither(
		Effect.gen(function* () {
			const hl = yield* HyperliquidService
			return yield* hl.getPositions(address)
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Hyperliquid error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify({ positions: result.right }) }] }
}

async function handleLendMarkets(args: Record<string, unknown>) {
	const chainId = typeof args.chain_id === 'number' ? args.chain_id : 8453
	if (!Number.isInteger(chainId) || chainId <= 0) {
		return { isError: true, content: [{ type: 'text' as const, text: 'chain_id must be a positive integer' }] }
	}
	const result = await runEffectEither(
		Effect.gen(function* () {
			const morpho = yield* MorphoService
			return yield* morpho.getMarkets(chainId)
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Morpho error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify({ markets: result.right }) }] }
}

async function handleLendMarket(args: Record<string, unknown>) {
	const marketId = args.market_id as string | undefined
	if (!marketId) return { isError: true, content: [{ type: 'text', text: 'market_id is required' }] }
	const chainId = typeof args.chain_id === 'number' ? args.chain_id : 8453
	if (!Number.isInteger(chainId) || chainId <= 0) {
		return { isError: true, content: [{ type: 'text' as const, text: 'chain_id must be a positive integer' }] }
	}

	const result = await runEffectEither(
		Effect.gen(function* () {
			const morpho = yield* MorphoService
			return yield* morpho.getMarket(marketId, chainId)
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Morpho error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

/**
 * Converts the Response returned by enforcePolicyGateForFreshQuote (built for
 * the REST /v1/agent/swap routes via c.json(...)) into the MCP tool-call
 * isError envelope, so execute_swap shares the exact same policy gate
 * (including approval-request creation) instead of a parallel implementation.
 */
async function policyGateResponseToMcpEnvelope(
	resp: Response,
): Promise<{ isError: true; content: { type: 'text'; text: string }[] }> {
	let body: unknown
	try {
		body = await resp.json()
	} catch {
		body = { error: 'Policy gate blocked this request' }
	}
	return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] }
}

// Exported for src/__tests__/mcpExecuteSwapConsume.test.ts.
export async function handleExecuteSwap(args: Record<string, unknown>, agent: Agent, c: Context) {
	// idempotency_key is accepted for parity with POST /v1/agent/swap/execute, but this
	// tool only returns an unsigned transaction for client-side signing (no backend
	// execute call to dedupe here) — it is echoed back so callers can carry it through
	// to whichever submission path they use.
	const parsed = McpExecuteSwapSchema.safeParse(dropNullArgs(args))
	if (!parsed.success) return { isError: true, content: [{ type: 'text', text: invalidArgsMessage(parsed.error) }] }
	const { quote_id, wallet_address, idempotency_key } = parsed.data
	const cached = getCachedQuote(quote_id)
	// Reject a missing quote OR one belonging to another agent (cross-agent quote
	// hijacking) — same generic message so existence can't be probed. Webapp quotes
	// carry no agentId and aren't creatable via the MCP agent surface.
	if (!cached || (cached.agentId !== undefined && cached.agentId !== agent.id))
		return { isError: true, content: [{ type: 'text', text: 'Quote expired or not found. Get a new quote first.' }] }

	// MONEY-PATH: one quote yields one signable transaction from this tool. Take it
	// before the first await: a delete after the build let two concurrent calls both
	// return the trade. Anything short of a prepared transaction (policy block,
	// Jupiter error, wrong wallet, a throw) puts it back so the call can be retried.
	const claim = claimCachedQuote(quote_id)
	if (!claim) return { isError: true, content: [{ type: 'text', text: 'Quote expired or not found. Get a new quote first.' }] }
	let prepared = false
	try {
		const result = await prepareSwapTransaction(claim.value, wallet_address, idempotency_key, agent, c)
		prepared = !('isError' in result && result.isError)
		return result
	} finally {
		if (!prepared) claim.restore()
	}
}

async function prepareSwapTransaction(
	cached: CachedQuote,
	wallet_address: string,
	idempotency_key: string | undefined,
	agent: Agent,
	c: Context,
) {
	const quote = cached.quote

	// --- Institutional policy gate ---
	// Evaluate the trade intent against org policy rules + this agent's spend
	// profile + kill switches BEFORE returning a signable tx — closes the MCP
	// bypass where an agent could call execute_swap to skip the same gate that
	// POST /v1/agent/swap enforces. Org context comes from agents.organizationId
	// (plain agent-token/MCP auth carries no org API key) — see
	// enforcePolicyGateForFreshQuote in routes/agent.ts (single source of truth,
	// shared with both REST swap routes).
	const gateResponse = await enforcePolicyGateForFreshQuote(
		c,
		agentIdentifierOf(agent),
		agent.organizationId ?? null,
		quote,
		!!cached.isSolana,
		wallet_address,
	)
	if (gateResponse) return await policyGateResponseToMcpEnvelope(gateResponse)

	if (cached.isSolana) {
		const result = await runEffectEither(
			Effect.gen(function* () {
				const jupiterService = yield* JupiterService
				return yield* jupiterService.getSwapTransaction({
					quote, userPublicKey: wallet_address, wrapUnwrapSOL: true,
				}).pipe(Effect.mapError((e) => new ValidationError({ message: e.message })))
			})
		)
		if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }
		return { content: [{ type: 'text', text: JSON.stringify({
			status: 'ready', chain: 'solana',
			transaction: { type: 'solana', serialized_transaction: result.right.swapTransaction, last_valid_block_height: result.right.lastValidBlockHeight },
			...(idempotency_key ? { idempotency_key } : {}),
			instructions: 'Deserialize base64 transaction, sign with Solana wallet, submit to RPC',
		}) }] }
	}

	// The unsigned tx must have been built for wallet_address as sender AND
	// recipient — a quote made without a wallet targets the placeholder 0x...0001,
	// so signing it would send the output to an unrecoverable address.
	if (!quoteBoundToWallet(quote, wallet_address)) {
		return {
			isError: true,
			content: [{ type: 'text', text: 'This quote was not built for wallet_address. Get a new quote with wallet_address set, then call execute_swap with the new quote_id.' }],
		}
	}
	if (!quote.transactionRequest) {
		return {
			isError: true,
			content: [{ type: 'text', text: 'This quote carries no transaction data. Get a new quote with wallet_address set, then call execute_swap with the new quote_id.' }],
		}
	}
	return { content: [{ type: 'text', text: JSON.stringify({
		status: 'ready', chain_type: 'evm',
		transaction: {
			to: quote.transactionRequest.to, from: wallet_address,
			value: quote.transactionRequest.value, data: quote.transactionRequest.data,
			chain_id: quote.transactionRequest.chainId, gas_limit: quote.transactionRequest.gasLimit,
		},
		...(idempotency_key ? { idempotency_key } : {}),
		instructions: 'Sign transaction with wallet and submit to chain RPC',
	}) }] }
}

// Mirrors GET /v1/agent/swap/status/:swapId (src/routes/agent.ts)
async function handleGetSwapStatus(args: Record<string, unknown>, agent: Agent) {
	const swapId = parseInt(String(args.swap_id ?? ''), 10)
	if (isNaN(swapId)) return { isError: true, content: [{ type: 'text', text: 'swap_id is required and must be numeric' }] }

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
			if (!s) return yield* Effect.fail(new ValidationError({ message: 'Swap not found' }))
			return {
				swap_id: s.id, status: s.status, tx_hash: s.txHash,
				from_chain: s.fromChain, to_chain: s.toChain,
				from_token: s.fromToken, to_token: s.toToken,
				from_amount: s.fromAmount, to_amount: s.toAmount,
				error_message: s.errorMessage, created_at: s.createdAt, completed_at: s.completedAt,
			}
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

// Mirrors GET /v1/agent/swaps (src/routes/agent.ts)
async function handleGetSwapHistory(args: Record<string, unknown>, agent: Agent) {
	const statusFilter = args.status as string | undefined
	const limit = Math.min(Math.max((args.limit as number) || 20, 1), 100)
	const offset = Math.max((args.offset as number) || 0, 0)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			const conditions = [eq(swapTransactions.agentId, agent.id)]
			if (statusFilter) conditions.push(eq(swapTransactions.status, statusFilter))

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

			return {
				swaps: rows.map((s) => ({
					swap_id: s.id, status: s.status, tx_hash: s.txHash,
					from_chain: s.fromChain, to_chain: s.toChain,
					from_token: s.fromToken, to_token: s.toToken,
					from_amount: s.fromAmount, to_amount: s.toAmount,
					created_at: s.createdAt, completed_at: s.completedAt,
				})),
			}
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

// Mirrors GET /v1/agent/wallet/policies (src/routes/agent.ts)
// ---------------------------------------------------------------
// Suwappu Bank tools (bank_*) — see BANK_TOOL_SPECS in mcpTools.ts.
//
// Dispatches IN-PROCESS through the same Hono app that serves /v1/agent/bank,
// forwarding the caller's credentials. The route therefore resolves the same
// owner for this API key and runs the identical validation, idempotency,
// policy/mandate/limit/segment checks and BankError mapping. Nothing here
// touches a bank service directly.
// ---------------------------------------------------------------
const BANK_IDEM_RE = /^[A-Za-z0-9_.:-]{8,128}$/
const camel = (k: string) => k.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
// For routes with no server-side idempotency key (agents/pay): same (agent, key, args) returns the first
// result; same key with different args is rejected. Process-local, 24h.
const bankLocalDedupe = new Map<string, { hash: string; exp: number; result: Promise<{ isError?: boolean; content: Array<{ type: 'text'; text: string }> }> }>()

function bankToolError(code: string, message: string, extra: Record<string, unknown> = {}) {
	return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ success: false, error_code: code, message, ...extra }) }] }
}

async function handleBankTool(name: string, args: Record<string, unknown>, c: Context, agent: Agent) {
	const spec = BANK_TOOL_SPECS.find((t) => t.name === name)
	if (!spec) return bankToolError('NOT_FOUND', `Unknown tool: ${name}`)
	const key = spec.keyed ? args.idempotency_key : undefined
	if (spec.keyed && (typeof key !== 'string' || !BANK_IDEM_RE.test(key))) {
		return bankToolError('VALIDATION_ERROR', 'idempotency_key is required: 8-128 chars of A-Za-z0-9_.:-', { fields: { idempotency_key: 'required' } })
	}
	let path = spec.path
	for (const p of spec.pathParams ?? []) {
		const v = args[p]
		if (typeof v !== 'string' || !v) return bankToolError('VALIDATION_ERROR', `Missing required argument: ${p}`)
		path = path.replace(`{${p}}`, encodeURIComponent(v))
	}
	const inPath = new Set(spec.pathParams ?? [])
	const qs = new URLSearchParams()
	const body: Record<string, unknown> = {}
	for (const [k, v] of Object.entries(args)) {
		if (v === undefined || v === null || inPath.has(k)) continue
		if (spec.query?.includes(k)) qs.set(camel(k), String(v))
		else body[camel(k)] = v
	}
	const headers: Record<string, string> = { 'content-type': 'application/json' }
	for (const h of ['authorization', 'x-api-key']) {
		const v = c.req.header(h)
		if (v) headers[h] = v
	}
	// In-process dispatch has no socket/proxy IP, so every MCP caller would share ipRateLimit's 'unknown' bucket. Key it per agent instead
	// (header built here, never copied from the caller, so it cannot be spoofed).
	headers['x-forwarded-for'] = `mcp-agent-${agent.id}`
	if (typeof key === 'string') headers['idempotency-key'] = key
	type BankToolResult = { isError?: boolean; content: Array<{ type: 'text'; text: string }> }
	const send = async (): Promise<BankToolResult> => {
		const res = await bankAgentRoutes.request(`${path}${qs.size ? `?${qs}` : ''}`, {
			method: spec.method,
			headers,
			...(spec.method === 'POST' ? { body: JSON.stringify(body) } : {}),
		})
		const text = await res.text()
		let json: Record<string, unknown> | undefined
		try { json = JSON.parse(text) } catch { /* non-JSON body */ }
		if (!res.ok || json?.success === false) {
			const code = (json?.error_code ?? json?.error ?? `HTTP_${res.status}`) as string
			const ra = res.headers.get('Retry-After')
			return bankToolError(code, (json?.message as string | undefined) ?? (json?.error as string | undefined) ?? text.slice(0, 500), {
				http_status: res.status,
				...(json?.fields ? { fields: json.fields } : {}),
				...(json?.missing ? { missing: json.missing } : {}),
				// MONEY-PATH: bank_agent_pay 409 "in progress / outcome pending" for the SAME key is retryable with the SAME key (never a new key); a different-terms 409 is not.
				retryable: res.status === 429 || (res.status === 503 && code === 'LOCK_BUSY') || (res.status === 409 && /in progress or its outcome is pending/.test(String(json?.message ?? ''))),
				...(ra ? { retry_after_seconds: Number(ra) } : res.status === 409 && /in progress or its outcome is pending/.test(String(json?.message ?? '')) ? { retry_after_seconds: 5 } : {}),
			})
		}
		return { content: [{ type: 'text' as const, text }] }
	}
	void agent // authenticated agent is required by the /mcp gate; the route re-resolves the same owner from the forwarded credentials
	if (!spec.localDedupe) return send()
	const now = Date.now()
	for (const [k, v] of bankLocalDedupe) if (v.exp < now) bankLocalDedupe.delete(k)
	const dk = `${agent.id}:${name}:${key as string}`
	const hash = JSON.stringify(Object.entries(body).filter(([k]) => k !== 'idempotencyKey').sort())
	const prior = bankLocalDedupe.get(dk)
	if (prior) {
		if (prior.hash !== hash) return bankToolError('CONFLICT', 'idempotency_key was already used with different arguments')
		return prior.result
	}
	const result = send()
	bankLocalDedupe.set(dk, { hash, exp: now + 86_400_000, result })
	const r = await result
	if (r.isError) bankLocalDedupe.delete(dk) // failed attempts may be retried with the same key
	return r
}

async function handleListWalletPolicies(args: Record<string, unknown>, agent: Agent) {
	void args // wallet_address is accepted for parity but the agent's managed wallet is always used (matches REST route behavior)
	const metadata = (agent.metadata || {}) as Record<string, unknown>
	const subOrgId = metadata.wallet_sub_org_id as string | undefined
	if (!subOrgId) return { isError: true, content: [{ type: 'text', text: 'No managed wallet found for this agent.' }] }

	const result = await runEffectEither(
		Effect.gen(function* () {
			const turnkeyService = yield* TurnkeyService
			return yield* turnkeyService.listPolicies(subOrgId)
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }
	return { content: [{ type: 'text', text: JSON.stringify({ policies: result.right }) }] }
}

// Mirrors GET /v1/near/assets/resolve (src/routes/near.ts). Pure, no agent state.
function handleNearResolveAsset(args: Record<string, unknown>) {
	const token = typeof args.token === 'string' ? args.token : ''
	const chain = typeof args.chain === 'string' ? args.chain : undefined
	const r = resolveNearAsset(token, chain)
	return { content: [{ type: 'text', text: JSON.stringify(r) }], ...(r.status === 'ok' ? {} : { isError: r.status === 'not_found' }) }
}

// Mirrors GET /v1/near/amount (src/routes/near.ts). Pure, no agent state.
function handleNearConvertAmount(args: Record<string, unknown>) {
	const token = typeof args.token === 'string' ? args.token : ''
	const chain = typeof args.chain === 'string' ? args.chain : undefined
	const r = resolveNearAsset(token, chain)
	const fail = (text: string) => ({ isError: true, content: [{ type: 'text', text }] })
	if (r.status !== 'ok') return { content: [{ type: 'text', text: JSON.stringify(r) }], isError: r.status === 'not_found' }
	const human = typeof args.human === 'string' ? args.human : undefined
	const atomic = typeof args.atomic === 'string' ? args.atomic : undefined
	if ((human === undefined) === (atomic === undefined)) return fail('Provide exactly one of human or atomic.')
	try {
		const out =
			human !== undefined
				? { asset: r.asset, human, atomic: toAtomic(human, r.asset.decimals) }
				: { asset: r.asset, atomic: atomic as string, human: fromAtomic(atomic as string, r.asset.decimals) }
		return { content: [{ type: 'text', text: JSON.stringify(out) }] }
	} catch (e) {
		return fail(e instanceof Error ? e.message : 'bad amount')
	}
}

// Mirrors GET /v1/agent/predict/market/:id/book (src/routes/predict.ts)
async function handlePredictBook(args: Record<string, unknown>) {
	const marketId = args.market_id as string
	if (!marketId) return { isError: true, content: [{ type: 'text', text: 'market_id is required' }] }

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const market = yield* pm.getMarket(marketId)

			if (market.tokens.length === 0) {
				return { marketId, question: market.question, outcomes: [] }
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

			return { marketId, question: market.question, outcomes: books }
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Polymarket error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

// Mirrors GET /v1/agent/predict/market/:id/price (src/routes/predict.ts)
async function handlePredictPrice(args: Record<string, unknown>) {
	const marketId = args.market_id as string
	if (!marketId) return { isError: true, content: [{ type: 'text', text: 'market_id is required' }] }

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const market = yield* pm.getMarket(marketId)

			if (market.tokens.length === 0) {
				return { marketId, question: market.question, prices: [] }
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

			return { marketId, question: market.question, prices }
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Polymarket error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

// Mirrors GET /v1/agent/predict/market/:id/trades (src/routes/predict.ts)
async function handlePredictTrades(args: Record<string, unknown>) {
	const marketId = args.market_id as string
	if (!marketId) return { isError: true, content: [{ type: 'text', text: 'market_id is required' }] }
	const limit = Math.min(Math.max((args.limit as number) || 20, 1), 100)

	const result = await runEffectEither(
		Effect.gen(function* () {
			const pm = yield* PolymarketService
			const market = yield* pm.getMarket(marketId)

			if (market.tokens.length === 0) {
				return { marketId, question: market.question, trades: [] }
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

			return { marketId, question: market.question, trades: merged }
		}),
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: `Polymarket error: ${result.left.message}` }] }
	return { content: [{ type: 'text', text: JSON.stringify(result.right) }] }
}

// Dry-run a swap: fetch/reuse a quote and return a safety report WITHOUT
// signing or broadcasting anything. Shares the exact report-building logic
// (buildEvmSimulationReport / buildSolanaSimulationReport) with
// POST /v1/agent/swap/simulate in routes/agent.ts so the two surfaces can
// never drift. MONEY-PATH: reads live balances/quotes next to execution tools.
async function handleSimulateSwap(args: Record<string, unknown>, agent: Agent) {
	const parsed = SimulateSwapSchema.safeParse(args)
	if (!parsed.success) {
		return {
			isError: true,
			content: [{ type: 'text', text: invalidArgsMessage(parsed.error) }],
		}
	}
	const { quote_id, from_token, to_token, amount, chain, from_chain, to_chain, wallet_address, slippage } = parsed.data

	// --- Case 1: simulate a previously fetched quote ---
	if (quote_id) {
		const cached = getCachedQuote(quote_id)
		if (!cached || (cached.agentId !== undefined && cached.agentId !== agent.id)) {
			return { isError: true, content: [{ type: 'text', text: 'Quote expired or not found. Get a new quote first, or pass from_token/to_token/amount.' }] }
		}

		if (cached.isSolana) {
			const quote = cached.quote as { inputMint: string; outputMint: string; inAmount: string; outAmount: string; otherAmountThreshold: string; priceImpactPct?: string; platformFee?: { amount: string } | null }
			const report = await buildSolanaSimulationReport({
				quoteId: quote_id, fromAddress: wallet_address,
				inputMint: quote.inputMint, outputMint: quote.outputMint,
				fromAmount: quote.inAmount, toAmount: quote.outAmount, toAmountMin: quote.otherAmountThreshold,
				priceImpactPct: quote.priceImpactPct ? parseFloat(quote.priceImpactPct) : null,
				platformFeeAmount: quote.platformFee?.amount,
			})
			return { content: [{ type: 'text', text: JSON.stringify(report) }] }
		}

		const quote = cached.quote
		const report = await buildEvmSimulationReport({
			quoteId: quote_id, fromAddress: wallet_address,
			fromTokenSymbol: quote.fromToken.symbol, fromTokenAddress: quote.fromToken.address,
			toTokenSymbol: quote.toToken.symbol, chainId: quote.transactionRequest.chainId,
			fromAmount: quote.fromAmount, toAmount: quote.toAmount, toAmountMin: quote.toAmountMin,
			toAmountUsd: quote.toAmountUsd,
			priceImpactPct: Number.isFinite(parseFloat(quote.priceImpact)) ? parseFloat(quote.priceImpact) : null,
			approvalAddress: quote._rawQuote?.estimate?.approvalAddress,
			gasEstimateUsd: quote.estimatedGasUsd, bridgeFeeUsd: quote.bridgeFeeUsd,
			tx: wallet_address
				? { to: quote.transactionRequest.to, data: quote.transactionRequest.data, value: quote.transactionRequest.value, from: wallet_address }
				: undefined,
		})
		return { content: [{ type: 'text', text: JSON.stringify(report) }] }
	}

	// --- Case 2: fetch a fresh quote, then simulate it ---
	if (!from_token || !to_token || !amount) {
		return { isError: true, content: [{ type: 'text', text: 'Provide quote_id, or from_token + to_token + amount' }] }
	}

	const chainKey = from_chain || chain || 'ethereum'
	if (isStarknet(chainKey) || (to_chain && isStarknet(to_chain))) {
		return { isError: true, content: [{ type: 'text', text: 'Starknet transactions are handled by the bot backend' }] }
	}

	if (isSolanaChain(chainKey)) {
		const result = await runEffectEither(
			Effect.gen(function* () {
				const jupiterService = yield* JupiterService
				const fromInfo = jupiterService.resolveToken(from_token)
				if (!fromInfo) return yield* Effect.fail(new ValidationError({ message: `Token not found on Solana: ${from_token}` }))
				const toInfo = jupiterService.resolveToken(to_token)
				if (!toInfo) return yield* Effect.fail(new ValidationError({ message: `Token not found on Solana: ${to_token}` }))

				const amountNum = parseFloat(amount)
				if (isNaN(amountNum) || amountNum <= 0) return yield* Effect.fail(new ValidationError({ message: 'Invalid amount' }))
				const lamports = BigInt(Math.floor(amountNum * Math.pow(10, fromInfo.decimals))).toString()

				const quote = yield* jupiterService.getQuote({
					inputMint: fromInfo.address, outputMint: toInfo.address,
					amount: lamports, slippageBps: slippage ? Math.floor(slippage * 10000) : 300,
					agent,
				}).pipe(Effect.mapError((e) => (e instanceof ValidationError ? e : new ValidationError({ message: e.message }))))

				const quoteId = `jupiter_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
				cacheAgentQuote(quoteId, quote, agent.id, true, {
					fromDecimals: fromInfo.decimals,
					toDecimals: toInfo.decimals,
				})
				return { quoteId, quote }
			})
		)
		if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }

		const { quoteId, quote } = result.right
		const report = await buildSolanaSimulationReport({
			quoteId, fromAddress: wallet_address,
			inputMint: quote.inputMint, outputMint: quote.outputMint,
			fromAmount: quote.inAmount, toAmount: quote.outAmount, toAmountMin: quote.otherAmountThreshold,
			priceImpactPct: quote.priceImpactPct ? parseFloat(quote.priceImpactPct) : null,
			platformFeeAmount: quote.platformFee?.amount,
		})
		return { content: [{ type: 'text', text: JSON.stringify(report) }] }
	}

	// EVM
	const result = await runEffectEither(
		Effect.gen(function* () {
			const tokenService = yield* TokenService
			const swapService = yield* SwapService
			const src = from_chain || chain || 'ethereum'
			const dst = to_chain || chain || 'ethereum'
			const srcInfo = tokenService.resolveChain(src)
			if (!srcInfo) return yield* Effect.fail(new ValidationError({ message: `Unknown chain: ${src}` }))
			const dstInfo = tokenService.resolveChain(dst)
			if (!dstInfo) return yield* Effect.fail(new ValidationError({ message: `Unknown chain: ${dst}` }))
			const fromInfo = yield* tokenService.resolveToken(from_token, srcInfo.id)
			if (!fromInfo) return yield* Effect.fail(new ValidationError({ message: `Token not found: ${from_token} on ${srcInfo.name}` }))
			const toInfo = yield* tokenService.resolveToken(to_token, dstInfo.id)
			if (!toInfo) return yield* Effect.fail(new ValidationError({ message: `Token not found: ${to_token} on ${dstInfo.name}` }))

			const amountNum = parseFloat(amount)
			if (isNaN(amountNum) || amountNum <= 0) return yield* Effect.fail(new ValidationError({ message: 'Invalid amount' }))
			const wei = BigInt(Math.floor(amountNum * Math.pow(10, fromInfo.decimals))).toString()

			const quote = yield* swapService.getQuote({
				fromChain: srcInfo.id, toChain: dstInfo.id,
				fromToken: fromInfo.address, toToken: toInfo.address,
				fromAmount: wei, fromAddress: wallet_address || '0x0000000000000000000000000000000000000001',
				slippage: slippage || 0.03, order: 'RECOMMENDED', integrator: 'suwappu-openclaw',
				agent,
			} as QuoteParams).pipe(Effect.mapError((e) => (e instanceof ValidationError ? e : new ValidationError({ message: e.message }))))

			cacheAgentQuote(quote.quoteId, quote, agent.id, false, {
				fromDecimals: fromInfo.decimals,
				toDecimals: toInfo.decimals,
			})
			return quote
		})
	)
	if (Either.isLeft(result)) return { isError: true, content: [{ type: 'text', text: result.left.message }] }

	const quote = result.right
	const report = await buildEvmSimulationReport({
		quoteId: quote.quoteId, fromAddress: wallet_address,
		fromTokenSymbol: quote.fromToken.symbol, fromTokenAddress: quote.fromToken.address,
		toTokenSymbol: quote.toToken.symbol, chainId: quote.transactionRequest.chainId,
		fromAmount: quote.fromAmount, toAmount: quote.toAmount, toAmountMin: quote.toAmountMin,
		toAmountUsd: quote.toAmountUsd,
		priceImpactPct: Number.isFinite(parseFloat(quote.priceImpact)) ? parseFloat(quote.priceImpact) : null,
		approvalAddress: quote._rawQuote?.estimate?.approvalAddress,
		gasEstimateUsd: quote.estimatedGasUsd, bridgeFeeUsd: quote.bridgeFeeUsd,
		tx: wallet_address
			? { to: quote.transactionRequest.to, data: quote.transactionRequest.data, value: quote.transactionRequest.value, from: wallet_address }
			: undefined,
	})
	return { content: [{ type: 'text', text: JSON.stringify(report) }] }
}

// ---------------------------------------------------------------
// Resources (MCP resources/list + resources/read)
//
// Self-contained, in-process data agents can read once and cache: the
// OpenAPI contract, the supported-chain list, and curated token lists.
// ---------------------------------------------------------------

const RESOURCES = [
	{ uri: 'suwappu://openapi.json', name: 'OpenAPI Specification', description: 'OpenAPI 3.1 spec for the full Suwappu agent REST API.', mimeType: 'application/json' },
	{ uri: 'suwappu://chains', name: 'Supported Chains', description: 'All blockchain networks Suwappu can swap across.', mimeType: 'application/json' },
	{ uri: 'suwappu://tokens/solana', name: 'Solana Token List', description: 'Curated SPL token list (symbol, mint address, decimals).', mimeType: 'application/json' },
	{ uri: 'suwappu://tokens/tempo', name: 'Tempo TIP-20 Token List', description: 'TIP-20 stablecoins on Tempo mainnet (chain 4217).', mimeType: 'application/json' },
] as const

function readResource(uri: string): { contents: Array<{ uri: string; mimeType: string; text: string }> } | null {
	let text: string | null
	switch (uri) {
		case 'suwappu://openapi.json':
			text = JSON.stringify(openApiSpec)
			break
		case 'suwappu://chains':
			text = handleListChains().content[0].text
			break
		case 'suwappu://tokens/solana':
			text = JSON.stringify({
				chain: 'Solana',
				tokens: Object.entries(SOLANA_TOKENS).map(([s, i]) => ({ symbol: s, address: i.address, decimals: i.decimals })),
			})
			break
		case 'suwappu://tokens/tempo':
			text = handleGetTempoTokens({}).content[0].text
			break
		default:
			text = null
	}
	if (text === null) return null
	const mimeType = RESOURCES.find((r) => r.uri === uri)?.mimeType ?? 'application/json'
	return { contents: [{ uri, mimeType, text }] }
}

// ---------------------------------------------------------------
// Prompts (MCP prompts/list + prompts/get)
//
// Reusable workflow templates that chain the tools above into the
// common agent journeys: swap, portfolio review, market research.
// ---------------------------------------------------------------

type PromptArg = { name: string; description: string; required: boolean }

const PROMPTS: Array<{ name: string; description: string; arguments: PromptArg[]; build: (a: Record<string, string>) => string }> = [
	{
		name: 'swap_tokens',
		description: 'Guided cross-chain swap: quote then prepare the unsigned transaction.',
		arguments: [
			{ name: 'from_token', description: 'Token to sell (e.g. ETH, USDC)', required: true },
			{ name: 'to_token', description: 'Token to buy', required: true },
			{ name: 'amount', description: 'Amount of from_token in human units', required: true },
			{ name: 'chain', description: 'Chain to swap on (defaults to ethereum)', required: false },
			{ name: 'wallet_address', description: 'Wallet that will sign the transaction', required: false },
		],
		build: (a) =>
			`Swap ${a.amount ?? '<amount>'} ${a.from_token ?? '<from_token>'} to ${a.to_token ?? '<to_token>'}` +
			`${a.chain ? ` on ${a.chain}` : ''}.\n\n` +
			`1. Call get_quote with from_token, to_token, amount${a.chain ? ', chain' : ''}` +
			`${a.wallet_address ? ', wallet_address' : ''} and report the quote_id, expected output, route and price impact.\n` +
			`2. Ask the user to confirm.\n` +
			`3. On confirmation, call execute_swap with the quote_id and wallet_address, then return the unsigned transaction for the user to sign.`,
	},
	{
		name: 'check_portfolio',
		description: 'Fetch and summarise a wallet portfolio across all chains.',
		arguments: [
			{ name: 'wallet_address', description: 'Wallet address to inspect (0x… or Solana base58)', required: true },
			{ name: 'chain', description: 'Optional chain to filter to', required: false },
		],
		build: (a) =>
			`Review the portfolio for ${a.wallet_address ?? '<wallet_address>'}${a.chain ? ` on ${a.chain}` : ''}.\n\n` +
			`Call get_portfolio, then summarise total USD value and the largest holdings, flagging any dust.`,
	},
	{
		name: 'research_prediction_market',
		description: 'Find a prediction market by topic and report live outcome prices.',
		arguments: [
			{ name: 'topic', description: 'Topic or category to search (e.g. "bitcoin", "election")', required: true },
		],
		build: (a) =>
			`Research prediction markets about "${a.topic ?? '<topic>'}".\n\n` +
			`1. Call predict_markets with query="${a.topic ?? '<topic>'}".\n` +
			`2. For the most relevant market, call predict_market_detail with its market_id.\n` +
			`3. Report the question, live outcome prices, volume and resolution date.`,
	},
]

// ---------------------------------------------------------------
// MCP JSON-RPC endpoint
// ---------------------------------------------------------------

// Modern MCP 2026-07-28 Streamable HTTP is POST-only at the endpoint and has no
// standalone GET stream. Older Streamable HTTP revisions allowed a GET SSE
// stream, but Suwappu never offered one; GET therefore remains 405 for both
// eras. Individual modern POST responses may still use request-scoped SSE in a
// future implementation, but today's handlers return synchronous JSON.
mcpRoutes.get('/', (c) => {
	c.header('Allow', 'POST')
	return c.body(null, 405)
})

mcpRoutes.post('/', async (c) => {
	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return c.json(rpcErr(null, -32700, 'Parse error', undefined, 'VALIDATION_ERROR'), 200)
	}

	const req = body as McpWireRequest
	if (!req || req.jsonrpc !== '2.0' || !req.method) {
		return c.json(rpcErr(req?.id ?? null, -32600, 'Invalid request', undefined, 'VALIDATION_ERROR'), 200)
	}

	const modernValidation = validateModernMcpRequest(req, {
		protocolVersion: c.req.header('MCP-Protocol-Version'),
		method: c.req.header('Mcp-Method'),
		name: c.req.header('Mcp-Name'),
	})
	if ('error' in modernValidation) {
		return c.json(
			rpcErr(req.id, modernValidation.error.code, modernValidation.error.message, modernValidation.error.data),
			modernValidation.error.httpStatus,
		)
	}
	const modern = modernValidation.modern

	// Only gate non-public methods on auth so anonymous MCP clients can discover
	// the server/catalog (or complete a legacy initialize) before presenting a key.
	// A tools/call targeting a PUBLIC_READ_TOOLS entry is likewise exempt — read/discovery
	// tools must not require payment-capable auth (registry acceptance criteria).
	const isPublicToolCall =
		req.method === 'tools/call' && PUBLIC_READ_TOOLS.has(((req.params || {}).name as string) || '')
	// A public read tool stays keyless for anonymous callers, but a caller that
	// presents a key is still authenticated: its quotes must be cached for
	// execute_swap, it is metered, and it keeps agent fee discounts.
	const hasAuthHeader = Boolean(c.req.header('Authorization'))
	let agent: Agent | undefined
	if (!PUBLIC_MCP_METHODS.has(req.method) && (!isPublicToolCall || hasAuthHeader)) {
		try {
			await agentBearerAuth()(c, async () => {})
		} catch (e) {
			c.header('WWW-Authenticate', 'Bearer realm="suwappu", error="invalid_token"')
			const message = e instanceof HTTPException ? e.message : 'Authentication required'
			return c.json(
				rpcErr(req.id, -32001, `${message}. Register an agent at https://suwappu.bot/agents to get an API key.`, undefined, 'UNAUTHORIZED'),
				401,
			)
		}
		agent = c.get('agent')

		// Track
		await runEffectEither(Effect.gen(function* () {
			const agentService = yield* AgentService
			yield* agentService.incrementAgentStats(agent!.id, 'request')
		}))
	}

	// Anonymous get_quote hits upstream aggregators on the shared Li.Fi/Jupiter
	// keys, so it gets a tighter per-IP budget than the router-wide floor.
	if (isPublicToolCall && !agent && ((req.params || {}).name as string) === 'get_quote') {
		if (!allowAnonymousQuote(resolveRequestIp(c))) {
			return c.json(
				rpcErr(req.id, -32029, 'Anonymous quote rate limit reached. Register an agent at https://suwappu.bot/agents for a higher limit.', undefined, 'RATE_LIMITED'),
				429,
			)
		}
	}

	switch (req.method) {
		case 'server/discover':
			if (!modern) return c.json(rpcErr(req.id, -32601, 'Unknown method: server/discover', undefined, 'NOT_FOUND'), 200)
			return c.json(rpcOk(req.id, completeModernMcpResult({
				supportedVersions: [...SUPPORTED_MCP_VERSIONS],
				capabilities: { tools: {}, resources: {}, prompts: {} },
				instructions: MCP_INSTRUCTIONS,
			}, { ttlMs: MCP_DISCOVERY_TTL_MS, cacheScope: 'public' })), 200)

		case 'initialize':
			if (modern) return c.json(rpcErr(req.id, -32601, 'Unknown method: initialize', undefined, 'NOT_FOUND'), 404)
			return c.json(rpcOk(req.id, {
				protocolVersion: negotiateProtocolVersion((req.params || {}).protocolVersion),
				capabilities: { tools: {}, resources: {}, prompts: {} },
				serverInfo: MCP_SERVER_INFO,
				instructions: MCP_INSTRUCTIONS,
			}), 200)

		case 'tools/list':
			return c.json(rpcOk(req.id, resultForMcpEra(
				{
					tools: isMcpReadOnly()
						? TOOLS_WITH_ANNOTATIONS.filter((t) => isReadOnlyTool(t.name))
						: TOOLS_WITH_ANNOTATIONS,
				},
				modern,
				{ ttlMs: MCP_CATALOG_TTL_MS, cacheScope: 'public' },
			)), 200)

		case 'resources/list':
			return c.json(rpcOk(req.id, resultForMcpEra(
				{ resources: RESOURCES },
				modern,
				{ ttlMs: MCP_CATALOG_TTL_MS, cacheScope: 'public' },
			)), 200)

		case 'resources/templates/list':
			return c.json(rpcOk(req.id, resultForMcpEra(
				{ resourceTemplates: [] },
				modern,
				{ ttlMs: MCP_CATALOG_TTL_MS, cacheScope: 'public' },
			)), 200)

		case 'resources/read': {
			const uri = (req.params || {}).uri as string | undefined
			if (!uri) return c.json(rpcErr(req.id, -32602, 'Missing resource uri', undefined, 'VALIDATION_ERROR'), 200)
			const res = readResource(uri)
			if (!res) return c.json(rpcErr(req.id, -32602, `Unknown resource: ${uri}`, undefined, 'NOT_FOUND'), 200)
			return c.json(rpcOk(req.id, resultForMcpEra(
				res,
				modern,
				{ ttlMs: MCP_CATALOG_TTL_MS, cacheScope: 'public' },
			)), 200)
		}

		case 'prompts/list':
			return c.json(rpcOk(req.id, resultForMcpEra({
				prompts: PROMPTS.map((p) => ({ name: p.name, description: p.description, arguments: p.arguments })),
			}, modern, { ttlMs: MCP_CATALOG_TTL_MS, cacheScope: 'public' })), 200)

		case 'prompts/get': {
			const { name, arguments: args } = (req.params || {}) as { name?: string; arguments?: Record<string, string> }
			if (!name) return c.json(rpcErr(req.id, -32602, 'Missing prompt name', undefined, 'VALIDATION_ERROR'), 200)
			const prompt = PROMPTS.find((p) => p.name === name)
			if (!prompt) return c.json(rpcErr(req.id, -32602, `Unknown prompt: ${name}`, undefined, 'NOT_FOUND'), 200)
			const missing = prompt.arguments.filter((a) => a.required && !(args || {})[a.name]).map((a) => a.name)
			if (missing.length > 0) return c.json(rpcErr(req.id, -32602, `Missing required argument(s): ${missing.join(', ')}`, undefined, 'VALIDATION_ERROR'), 200)
			return c.json(rpcOk(req.id, resultForMcpEra({
				description: prompt.description,
				messages: [{ role: 'user', content: { type: 'text', text: prompt.build(args || {}) } }],
			}, modern)), 200)
		}

		case 'tools/call': {
			const { name, arguments: args } = (req.params || {}) as { name?: string; arguments?: Record<string, unknown> }
			if (!name) return c.json(rpcErr(req.id, -32602, 'Missing tool name', undefined, 'VALIDATION_ERROR'), 200)
			// agent is set here for every tool EXCEPT a PUBLIC_READ_TOOLS call (see the
			// auth gate above) — those handlers never dereference callAgent, so the cast
			// is safe in practice; the chargeAgentForCall call just below reads the raw
			// (possibly-undefined) `agent` instead of this cast to avoid a null-deref.
			const callAgent = agent as Agent

			// Validate the tool exists and its required args are present BEFORE any
			// metering — nonexistent tools or malformed args must never consume credits.
			if (!TOOL_NAMES.has(name)) {
				return c.json(rpcErr(req.id, modern ? -32602 : -32601, `Unknown tool: ${name}`, undefined, 'NOT_FOUND'), 200)
			}
			const argsError = validateToolArgs(name, args || {})
			if (argsError) {
				return c.json(rpcErr(req.id, -32602, argsError, undefined, 'VALIDATION_ERROR'), 200)
			}

			// Second MCP_READ_ONLY layer (tools/list is the first). Before metering, so
			// a refused call is never billed.
			if (isMcpReadOnly() && !isReadOnlyTool(name)) {
				logger.warn({ event: 'mcp_read_only_refused', tool: name, agentId: agent?.id }, '[mcp] tool refused: read-only mode')
				return c.json(
					rpcErr(req.id, -32000, `Tool "${name}" is unavailable: this server is in read-only mode.`, undefined, 'POLICY_VIOLATION'),
					200,
				)
			}

			// AEGIS observe-mode scan (Phase 3). Runs after arg validation and
			// BEFORE chargeAgentForCall so a blocked-looking call is never billed;
			// log-only — never blocks the tools/call, never alters the response.
			// scanValueObserveOnly serializes `args` INSIDE its fail-open guard so
			// a non-serializable arg can never throw up the tools/call handler.
			// onVerdict feeds AgentTrustService as a fire-and-forget write
			// (RECORD-ONLY, never awaited) — skipped entirely when `agent` is
			// undefined (a PUBLIC_READ_TOOLS call has no authenticated agent to
			// attribute the verdict to).
			scanValueObserveOnly(
				args,
				{
					source: 'mcp_tools_call',
					agentId: agent?.id,
					tool: name,
				},
				undefined,
				(isThreat) => {
					// Threat-only write (see agent.ts /execute); skip when there's no
					// agent (PUBLIC_READ_TOOLS).
					if (!isThreat || !agent) return
					runEffectEither(
						Effect.gen(function* () {
							const trustService = yield* AgentTrustService
							yield* trustService.recordVerdict(agent.id, true)
						}),
					)
				},
			)

			// Pay-per-call metering. Charges prepaid credits (or bypasses for
			// subscription tiers). On insufficient balance, return a JSON-RPC error
			// envelope carrying the x402 challenge so x402-aware MCP clients can settle
			// and retry (raw HTTP 402 bodies break JSON-RPC framing for other clients).
			const charge = await chargeAgentForCall({
				// Read from the raw (possibly-undefined) `agent`, not the `callAgent` cast —
				// a PUBLIC_READ_TOOLS call reaches here with agent undefined, and
				// chargeAgentForCall treats a missing agent as 'skip: no_agent' safely.
				agent: agent ? { id: agent.id, rateLimitTier: agent.rateLimitTier, uuid: agent.uuid } : undefined,
				cost: costForTool(name),
				resource: `mcp://tools/${name}`,
				description: `Suwappu MCP tool: ${name} (${costForTool(name)} credit${costForTool(name) === 1 ? '' : 's'})`,
				// x402 MCP transport: the PaymentPayload rides in
				// params._meta["x402/payment"] (an object, not base64). HTTP headers are
				// still honoured for HTTP-level x402 middleware.
				paymentHeader:
					c.req.header('PAYMENT-SIGNATURE') ?? c.req.header('X-PAYMENT') ?? mcpPaymentHeader(req.params),
			})
			if (charge.kind === 'insufficient') {
				const cenv = await runEffectEither(Effect.gen(function* () { return yield* EnvService }))
				if (Either.isRight(cenv)) setX402Headers(c, cenv.right, charge.challenge)
				// Content-negotiate: off-the-shelf x402 middleware (identified by an
				// X-PAYMENT header on the request, or an Accept header naming the x402
				// media type) expects the raw challenge at HTTP 402. Other MCP clients
				// (JSON-RPC only, no x402 awareness) get a 200 + JSON-RPC error envelope
				// carrying the challenge in `data`, since a raw 402 body breaks JSON-RPC
				// framing for them.
				const acceptsX402 =
					Boolean(c.req.header('PAYMENT-SIGNATURE')) ||
					Boolean(c.req.header('X-PAYMENT')) ||
					(c.req.header('Accept') ?? '').includes('vnd.x402')
				if (acceptsX402) {
					return c.json(charge.challenge, 402)
				}
				// x402 MCP transport spec: a payment-required TOOL RESULT with
				// isError:true, the PaymentRequired in structuredContent (preferred) and
				// JSON-encoded in content[0].text (required). @x402/mcp's
				// wrapMCPClientWithPayment parses this, pays, and retries with
				// _meta["x402/payment"] automatically.
				return c.json(rpcOk(req.id, mcpPaymentRequiredResult(charge.challenge)), 200)
			}
			if (charge.kind === 'blocked') {
				// Intercepta rejected the counterparty (or screening was unavailable) —
				// fail-closed: no charge happened, do not run the tool.
				return c.json(
					rpcErr(req.id, -32003, 'Payment rejected', {
						reason: charge.reason,
						traits: charge.traits,
					}),
					200,
				)
			}
			if (charge.kind === 'ok') {
				c.header('X-Metering-Cost', String(charge.cost))
				c.header('X-Metering-Balance', String(charge.balance))
			}
			if (charge.kind === 'settled') {
				c.header('X-Metering-Cost', String(charge.cost))
				if (charge.paymentResponse) c.header('PAYMENT-RESPONSE', charge.paymentResponse)
				if (charge.txHash) c.header('X-Payment-Response', charge.txHash)
			}

			let result: { content: Array<{ type: string; text: string }>; isError?: boolean }
			// Wrap tool execution: a handler throw must not 500 with credits already
			// deducted, and a result with isError:true must not silently consume
			// credits either — refund in both cases. Only refund when the charge
			// actually deducted prepaid credits (kind === 'ok'); 'skip' (free/bypass/
			// disabled) never charged anything, and 'settled' (on-chain x402 payment)
			// isn't a refundable credit balance.
			try {
				switch (name) {
					case 'get_quote':
						result = await handleGetQuote(args || {}, agent)
						break
					case 'get_portfolio':
						result = await handleGetPortfolio(args || {}, callAgent)
						break
					case 'get_prices':
						result = await handleGetPrices(args || {})
						break
					case 'list_chains':
						result = handleListChains()
						break
					case 'list_tokens':
						result = handleListTokens(args || {})
						break
					case 'execute_swap':
						result = await handleExecuteSwap(args || {}, callAgent, c)
						break
					case 'simulate_swap':
						result = await handleSimulateSwap(args || {}, callAgent)
						break
					case 'get_tempo_tokens':
						result = handleGetTempoTokens(args || {})
						break
					case 'browse_mpp_directory':
						result = await handleBrowseMppDirectory(args || {})
						break
					case 'predict_markets':
						result = await handlePredictMarkets(args || {})
						break
					case 'predict_market':
					// predict_market_detail: legacy alias kept for older clients
					case 'predict_market_detail':
						result = await handlePredictMarketDetail(args || {})
						break
					case 'perps_markets':
						result = await handlePerpsMarkets()
						break
					case 'perps_quote':
						result = await handlePerpsQuote(args || {})
						break
					case 'perps_positions':
						result = await handlePerpsPositions(args || {}, callAgent)
						break
					case 'lend_markets':
						result = await handleLendMarkets(args || {})
						break
					case 'lend_market':
						result = await handleLendMarket(args || {})
						break
					case 'get_swap_status':
						result = await handleGetSwapStatus(args || {}, callAgent)
						break
					case 'get_swap_history':
						result = await handleGetSwapHistory(args || {}, callAgent)
						break
					case 'predict_book':
						result = await handlePredictBook(args || {})
						break
					case 'predict_price':
						result = await handlePredictPrice(args || {})
						break
					case 'predict_trades':
						result = await handlePredictTrades(args || {})
						break
					case 'list_wallet_policies':
						result = await handleListWalletPolicies(args || {}, callAgent)
						break
					case 'near_resolve_asset':
						result = handleNearResolveAsset(args || {})
						break
					case 'near_convert_amount':
						result = handleNearConvertAmount(args || {})
						break
					case 'bank_list_accounts':
					case 'bank_open_account':
					case 'bank_get_statement':
					case 'bank_transfer':
					case 'bank_get_transfer':
					case 'bank_fx_quote':
					case 'bank_fx_execute':
					case 'bank_earn_vaults':
					case 'bank_earn_deposit':
					case 'bank_earn_withdraw':
					case 'bank_credit_lines':
					case 'bank_credit_draw':
					case 'bank_credit_repay':
					case 'bank_create_invoice':
					case 'bank_pay_invoice':
					case 'bank_remit_send':
					case 'bank_agent_pay':
					case 'bank_agent_register_resource':
					case 'bank_fee_model':
					case 'bank_ops_alerts':
					case 'bank_summary':
					case 'bank_inbox':
					case 'bank_feed':
					case 'bank_resolve_recipient':
					case 'bank_recent_recipients':
						result = await handleBankTool(name, args || {}, c, callAgent)
						break
					default:
						// Unreachable while TOOL_NAMES gates above, but if a tool is added to
						// TOOLS without a case here, don't keep its charge.
						if (charge.kind === 'ok') {
							await refundChargedCall({
								agentId: callAgent.id,
								cost: charge.cost,
								reason: `no handler for tool ${name}`,
							})
						}
						return c.json(rpcErr(req.id, -32601, `Unknown tool: ${name}`, undefined, 'NOT_FOUND'), 200)
				}
			} catch (e) {
				if (charge.kind === 'ok') {
					await refundChargedCall({
						agentId: callAgent.id,
						cost: charge.cost,
						reason: `tool ${name} threw: ${e instanceof Error ? e.message : String(e)}`,
					})
				}
				return c.json(
					rpcErr(req.id, -32000, `Tool execution failed: ${e instanceof Error ? e.message : String(e)}`, undefined, 'UPSTREAM_ERROR'),
					200,
				)
			}

			if (result.isError && charge.kind === 'ok') {
				await refundChargedCall({
					agentId: callAgent.id,
					cost: charge.cost,
					reason: `tool ${name} returned isError`,
				})
			}

			return c.json(
				rpcOk(req.id, withX402Receipt(resultForMcpEra(withStructuredContent(name, result), modern), charge)),
				200,
			)
		}

		case 'notifications/initialized':
			// Client acknowledgment, no response needed for notifications
			return c.body(null, 204)

		default:
			return c.json(
				rpcErr(req.id, -32601, `Unknown method: ${req.method}`, undefined, 'NOT_FOUND'),
				modern ? 404 : 200,
			)
	}
})

export { mcpRoutes }
// Exported for unit testing the static MCP surface (tools/resources/prompts), and
// for llms.txt (app.ts) to generate its MCP tool list from the single source of
// truth instead of a hand-written list that can drift out of sync.
export { TOOLS, TOOLS_WITH_ANNOTATIONS, RESOURCES, PROMPTS, readResource }
// Exported for unit testing dual-era protocol negotiation.
export {
	LEGACY_MCP_VERSIONS,
	MODERN_MCP_VERSION,
	SUPPORTED_MCP_VERSIONS,
	LATEST_LEGACY_MCP_VERSION,
	LATEST_MCP_VERSION,
	negotiateProtocolVersion,
}
