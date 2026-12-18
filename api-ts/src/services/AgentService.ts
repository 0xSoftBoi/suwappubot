import crypto from 'crypto'
import { and, eq, sql } from 'drizzle-orm'
import { Context, Effect, Layer, Option } from 'effect'
import {
	type Agent,
	agentCreditTopups,
	agentCredits,
	agentRegistrationGrants,
	agents,
	type DrizzleService,
	requireDb,
	requireRow,
	webhookEvents,
} from '../db'
import { DatabaseError } from '../errors'
import type { ClientIdentity, FirstTouch } from '../lib/attribution'
import { logger } from '../lib/logger'
import { auditLog } from './audit'

/**
 * One-time starter credit grant for newly registered agents. Lets a fresh
 * agent complete its first documented call (POST /v1/agent/quote, etc.)
 * without hitting a 402 before it has ever topped up. 100 credits ≈ $0.10
 * at CREDIT_USD_VALUE = $0.001/credit (see middleware/x402Payment.ts) — enough
 * for the onboarding quick-start flow, not a meaningful giveaway.
 * MONEY-PATH: grants free credits; tune STARTER_CREDITS if abused.
 */
const STARTER_CREDITS = 100

/**
 * Anti-farm cap: at most this many starter-credit grants per source IP per
 * UTC day (see agent_registration_grants in db/schema/payments.ts). Registering
 * beyond the cap still succeeds (agent + API key are created) — only the free
 * credit grant is withheld, so the guard can't be used to lock out legitimate
 * multi-agent operators.
 */
const MAX_STARTER_GRANTS_PER_IP_PER_DAY = 3

export interface RegisterAgentParams {
	name: string
	description?: string | undefined
	callbackUrl?: string | undefined
	metadata?: Record<string, unknown> | undefined
	/** Client IP, used only to rate-limit the starter-credit grant (anti-farm). */
	ip?: string | undefined
	/** First-touch attribution (see lib/attribution.ts). */
	firstTouch?: FirstTouch | undefined
	/** Client identity from X-Suwappu-Client / User-Agent (no raw UA stored). */
	client?: ClientIdentity | null | undefined
}

export interface UpdateAgentParams {
	description?: string | undefined
	callbackUrl?: string | null | undefined
	/** Replaces the whole metadata column. */
	metadata?: Record<string, unknown> | undefined
	/**
	 * Replaces metadata with `data`, but keeps the stored values of `preserveKeys`.
	 * Evaluated inside the UPDATE, so it can't clobber a concurrent write to those keys.
	 */
	replaceMetadataPreserving?: { data: Record<string, unknown>; preserveKeys: readonly string[] } | undefined
	/** Shallow-merges into the stored metadata atomically (`metadata || patch`). */
	mergeMetadata?: Record<string, unknown> | undefined
}

export interface AgentServiceInterface {
	readonly registerAgent: (
		params: RegisterAgentParams,
	) => Effect.Effect<
		{ agent: Agent; apiKey: string; grantedCredits: number },
		DatabaseError,
		DrizzleService
	>

	readonly getAgentByApiKey: (
		apiKey: string,
	) => Effect.Effect<Option.Option<Agent>, DatabaseError, DrizzleService>

	readonly getAgentByName: (
		name: string,
	) => Effect.Effect<Option.Option<Agent>, DatabaseError, DrizzleService>

	readonly getAgentById: (
		id: number,
	) => Effect.Effect<Option.Option<Agent>, DatabaseError, DrizzleService>

	readonly updateAgent: (
		agentId: number,
		params: UpdateAgentParams,
	) => Effect.Effect<Agent, DatabaseError, DrizzleService>

	/**
	 * Atomically merge `patch` into metadata only if `key` is currently unset
	 * (missing or JSON null). Returns false (nothing written) otherwise.
	 */
	readonly mergeMetadataIfAbsent: (
		agentId: number,
		key: string,
		patch: Record<string, unknown>,
	) => Effect.Effect<boolean, DatabaseError, DrizzleService>

	readonly updateAgentActivity: (
		agentId: number,
	) => Effect.Effect<void, DatabaseError, DrizzleService>

	readonly incrementAgentStats: (
		agentId: number,
		type: 'request' | 'swap',
	) => Effect.Effect<void, DatabaseError, DrizzleService>

	/** Write-once: sets client_name/version only while client_name IS NULL. */
	readonly setClientIfUnset: (
		agentId: number,
		client: ClientIdentity,
	) => Effect.Effect<void, DatabaseError, DrizzleService>

	readonly rotateApiKey: (
		agentId: number,
	) => Effect.Effect<{ agent: Agent; apiKey: string }, DatabaseError, DrizzleService>

	readonly deactivateAgent: (agentId: number) => Effect.Effect<Agent, DatabaseError, DrizzleService>

	readonly reactivateAgent: (agentId: number) => Effect.Effect<Agent, DatabaseError, DrizzleService>

	readonly deleteAgent: (agentId: number) => Effect.Effect<void, DatabaseError, DrizzleService>

	readonly getAgentByApiKeyIncludingInactive: (
		apiKey: string,
	) => Effect.Effect<Option.Option<Agent>, DatabaseError, DrizzleService>
}

/**
 * Generate a secure API key
 */
function generateApiKey(): string {
	const prefix = 'suwappu_sk_'
	const randomPart = crypto.randomBytes(32).toString('base64url')
	return `${prefix}${randomPart}`
}

/**
 * Hash an API key for storage
 */
function hashApiKey(apiKey: string): string {
	return crypto.createHash('sha256').update(apiKey).digest('hex')
}

export class AgentService extends Context.Tag('AgentService')<
	AgentService,
	AgentServiceInterface
>() {}

export const AgentServiceLive = Layer.succeed(AgentService, {
	registerAgent: (params: RegisterAgentParams) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			// Generate API key
			const apiKey = generateApiKey()
			const apiKeyHash = hashApiKey(apiKey)

			// Store only last 8 chars for display (like sk_...xxx)
			const apiKeyDisplay = `suwappu_sk_...${apiKey.slice(-8)}`

			const result = yield* Effect.tryPromise({
				try: () =>
					db
						.insert(agents)
						.values({
							name: params.name,
							description: params.description || null,
							apiKey: apiKeyDisplay,
							apiKeyHash,
							callbackUrl: params.callbackUrl || null,
							metadata: params.metadata || null,
							...(params.firstTouch ?? {}),
							clientName: params.client?.name ?? null,
							clientVersion: params.client?.version ?? null,
						})
						.returning(),
				catch: (e) => {
					const errorMsg = String(e)
					if (errorMsg.includes('unique constraint') && errorMsg.includes('name')) {
						return new DatabaseError({ message: `Agent name "${params.name}" is already taken` })
					}
					return new DatabaseError({ message: `Failed to register agent: ${e}`, cause: e })
				},
			})

			// Return agent with full API key (only time it's shown)
			const agent = yield* requireRow(result, 'Failed to register agent: no row returned')

			// Audit the key issuance (agent id reused as userId — see audit.ts).
			yield* auditLog({
				userId: agent.id,
				eventType: 'agent.key_issued',
				details: { agentId: agent.id, name: agent.name },
			})

			// Anti-farm guard: count starter-credit grants per source IP per UTC day
			// before minting free credits. Registration itself always succeeds — this
			// only gates the free grant, never blocks agent/key creation. Best-effort:
			// a failure here means "don't grant" (fail closed on the free money),
			// never "fail registration".
			const ip = params.ip?.trim() || 'unknown'
			const day = new Date().toISOString().slice(0, 10)

			const grantCount = yield* Effect.tryPromise({
				try: async () => {
					const rows = await db
						.insert(agentRegistrationGrants)
						.values({ ip, day, count: 1 })
						.onConflictDoUpdate({
							target: [agentRegistrationGrants.ip, agentRegistrationGrants.day],
							set: {
								count: sql`${agentRegistrationGrants.count} + 1`,
								updatedAt: new Date(),
							},
						})
						.returning()
					return rows[0]?.count ?? Number.POSITIVE_INFINITY
				},
				catch: (e) => new DatabaseError({ message: `Failed to check registration grant guard: ${e}`, cause: e }),
			}).pipe(
				Effect.catchAll((e) => {
					logger.warn(
						{ err: e, agentId: agent.id, ip },
						'Registration grant guard failed; withholding starter credits',
					)
					// Fail closed: treat as over-cap so no credits are granted.
					return Effect.succeed(Number.POSITIVE_INFINITY)
				}),
			)

			const eligible = grantCount <= MAX_STARTER_GRANTS_PER_IP_PER_DAY

			// Grant starter credits so the agent's first metered call (quote/swap)
			// doesn't immediately 402 — but only if the IP is within its daily cap.
			// Best-effort on the DB writes: never fails registration, but on any
			// failure the actual granted amount reported back is 0 (never assumed).
			let grantedCredits = 0
			if (eligible) {
				const granted = yield* Effect.tryPromise({
					try: () =>
						db.transaction(async (tx) => {
							const inserted = await tx
								.insert(agentCredits)
								.values({
									agentId: agent.id,
									balance: STARTER_CREDITS,
									lifetimePurchased: STARTER_CREDITS,
								})
								.onConflictDoNothing()
								.returning()
							// onConflictDoNothing returns [] if a row already existed for this
							// agent (shouldn't happen for a brand-new agent, but be honest).
							if (inserted.length === 0) return 0

							await tx.insert(agentCreditTopups).values({
								agentId: agent.id,
								txHash: `starter_grant:${agent.id}`,
								chain: 'starter_grant',
								amountUsd: 0,
								creditsAdded: STARTER_CREDITS,
							})

							return STARTER_CREDITS
						}),
					catch: (e) => new DatabaseError({ message: `Failed to grant starter credits: ${e}`, cause: e }),
				}).pipe(
					Effect.catchAll((e) => {
						logger.warn({ err: e, agentId: agent.id, ip }, 'Failed to grant starter credits')
						return Effect.succeed(0)
					}),
				)
				grantedCredits = granted
			} else {
				logger.warn(
					{ agentId: agent.id, ip, grantCount },
					'Starter credit grant withheld: IP over daily registration cap',
				)
			}

			return { agent, apiKey, grantedCredits }
		}),

	getAgentByApiKey: (apiKey: string) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const apiKeyHash = hashApiKey(apiKey)

			const result = yield* Effect.tryPromise({
				try: () => db.select().from(agents).where(eq(agents.apiKeyHash, apiKeyHash)),
				catch: (e) =>
					new DatabaseError({
						message: `Failed to get agent by API key: ${e}`,
						cause: e,
					}),
			})

			const agent = result[0]
			// Skip missing or inactive agents
			if (!agent || !agent.isActive) {
				return Option.none()
			}

			return Option.some(agent)
		}),

	getAgentByName: (name: string) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const result = yield* Effect.tryPromise({
				try: () => db.select().from(agents).where(eq(agents.name, name)),
				catch: (e) =>
					new DatabaseError({
						message: `Failed to get agent by name: ${e}`,
						cause: e,
					}),
			})

			return Option.fromNullable(result[0])
		}),

	getAgentById: (id: number) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const result = yield* Effect.tryPromise({
				try: () => db.select().from(agents).where(eq(agents.id, id)),
				catch: (e) => new DatabaseError({ message: `Failed to get agent: ${e}`, cause: e }),
			})

			return Option.fromNullable(result[0])
		}),

	updateAgent: (agentId: number, params: UpdateAgentParams) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const updates: Record<string, unknown> = { updatedAt: new Date() }
			if (params.description !== undefined) updates.description = params.description
			if (params.callbackUrl !== undefined) updates.callbackUrl = params.callbackUrl
			// Merge, don't replace: server-owned keys (worldId, ensName,
			// wallet_address, etc. — see RESERVED_METADATA_KEYS in
			// routes/validators.ts, which already rejects caller-supplied
			// metadata containing those keys) live in this same jsonb column.
			// A plain column replace here would silently delete them on any
			// caller PATCH. Same coalesce-merge convention used elsewhere for
			// agents.metadata (see the World ID / ENS metadata stamps in
			// routes/agent.ts).
			// Metadata writes below are single-statement jsonb expressions: the row lock
			// taken by UPDATE serializes them, and each reads the latest committed row,
			// so PATCH /me and POST /wallets can't lose each other's keys.
			// Reads cast ::jsonb: the shared DB's agents.metadata may be TEXT (created by
			// python's _ensure_schema) or json/jsonb (drizzle); a jsonb value assigns to all three.
			if (params.metadata !== undefined) {
				updates.metadata = sql`coalesce(${agents.metadata}, '{}'::jsonb) || ${JSON.stringify(params.metadata)}::jsonb`
			}
			if (params.replaceMetadataPreserving !== undefined) {
				const { data, preserveKeys } = params.replaceMetadataPreserving
				const keys = JSON.stringify(preserveKeys)
				// Preserved keys come only from the stored row, never from `data`.
				updates.metadata = sql`(${JSON.stringify(data)}::jsonb - array(select jsonb_array_elements_text(${keys}::jsonb))) || coalesce((
					select jsonb_object_agg(e.key, e.value)
					from jsonb_each(coalesce(${agents.metadata}::jsonb, '{}'::jsonb)) e
					where e.key in (select jsonb_array_elements_text(${keys}::jsonb))
				), '{}'::jsonb)`
			}
			if (params.mergeMetadata !== undefined) {
				updates.metadata = sql`coalesce(${agents.metadata}::jsonb, '{}'::jsonb) || ${JSON.stringify(params.mergeMetadata)}::jsonb`
			}

			const result = yield* Effect.tryPromise({
				try: () => db.update(agents).set(updates).where(eq(agents.id, agentId)).returning(),
				catch: (e) => new DatabaseError({ message: `Failed to update agent: ${e}`, cause: e }),
			})

			return yield* requireRow(result, 'Agent not found')
		}),

	mergeMetadataIfAbsent: (agentId: number, key: string, patch: Record<string, unknown>) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const result = yield* Effect.tryPromise({
				try: () =>
					db
						.update(agents)
						.set({
							metadata: sql`coalesce(${agents.metadata}::jsonb, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
							updatedAt: new Date(),
						})
						.where(and(eq(agents.id, agentId), sql`(${agents.metadata}::jsonb ->> ${key}) is null`))
						.returning({ id: agents.id }),
				catch: (e) => new DatabaseError({ message: `Failed to update agent: ${e}`, cause: e }),
			})

			return result.length > 0
		}),

	updateAgentActivity: (agentId: number) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			yield* Effect.tryPromise({
				try: () =>
					db
						.update(agents)
						.set({ lastActiveAt: new Date(), updatedAt: new Date() })
						.where(eq(agents.id, agentId)),
				catch: (e) =>
					new DatabaseError({ message: `Failed to update agent activity: ${e}`, cause: e }),
			})
		}),

	incrementAgentStats: (agentId: number, type: 'request' | 'swap') =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			// Atomic increment using SQL
			const updates: Record<string, unknown> = { updatedAt: new Date() }
			if (type === 'request') {
				updates.totalRequests = sql`COALESCE(${agents.totalRequests}, 0) + 1`
			} else if (type === 'swap') {
				updates.totalSwaps = sql`COALESCE(${agents.totalSwaps}, 0) + 1`
			}

			yield* Effect.tryPromise({
				try: () => db.update(agents).set(updates).where(eq(agents.id, agentId)),
				catch: (e) =>
					new DatabaseError({ message: `Failed to increment agent stats: ${e}`, cause: e }),
			})
		}),

	setClientIfUnset: (agentId: number, client: ClientIdentity) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)
			yield* Effect.tryPromise({
				try: () =>
					db
						.update(agents)
						.set({ clientName: client.name, clientVersion: client.version })
						.where(and(eq(agents.id, agentId), sql`${agents.clientName} IS NULL`)),
				catch: (e) => new DatabaseError({ message: `Failed to set agent client: ${e}`, cause: e }),
			})
		}),

	rotateApiKey: (agentId: number) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const apiKey = generateApiKey()
			const apiKeyHash = hashApiKey(apiKey)
			const apiKeyDisplay = `suwappu_sk_...${apiKey.slice(-8)}`

			const result = yield* Effect.tryPromise({
				try: () =>
					db
						.update(agents)
						.set({ apiKey: apiKeyDisplay, apiKeyHash, updatedAt: new Date() })
						.where(eq(agents.id, agentId))
						.returning(),
				catch: (e) => new DatabaseError({ message: `Failed to rotate API key: ${e}`, cause: e }),
			})

			const agent = yield* requireRow(result, 'Agent not found')
			return { agent, apiKey }
		}),

	deactivateAgent: (agentId: number) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const result = yield* Effect.tryPromise({
				try: () =>
					db
						.update(agents)
						.set({ isActive: false, updatedAt: new Date() })
						.where(eq(agents.id, agentId))
						.returning(),
				catch: (e) => new DatabaseError({ message: `Failed to deactivate agent: ${e}`, cause: e }),
			})

			return yield* requireRow(result, 'Agent not found')
		}),

	reactivateAgent: (agentId: number) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const result = yield* Effect.tryPromise({
				try: () =>
					db
						.update(agents)
						.set({ isActive: true, updatedAt: new Date() })
						.where(eq(agents.id, agentId))
						.returning(),
				catch: (e) => new DatabaseError({ message: `Failed to reactivate agent: ${e}`, cause: e }),
			})

			return yield* requireRow(result, 'Agent not found')
		}),

	deleteAgent: (agentId: number) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			// Delete webhook events first
			yield* Effect.tryPromise({
				try: () => db.delete(webhookEvents).where(eq(webhookEvents.agentId, agentId)),
				catch: (e) =>
					new DatabaseError({ message: `Failed to delete webhook events: ${e}`, cause: e }),
			})

			// Delete agent
			yield* Effect.tryPromise({
				try: () => db.delete(agents).where(eq(agents.id, agentId)),
				catch: (e) => new DatabaseError({ message: `Failed to delete agent: ${e}`, cause: e }),
			})
		}),

	getAgentByApiKeyIncludingInactive: (apiKey: string) =>
		Effect.gen(function* () {
			const db = yield* requireDb.pipe(
				Effect.mapError((e) => new DatabaseError({ message: e.message })),
			)

			const apiKeyHash = hashApiKey(apiKey)

			const result = yield* Effect.tryPromise({
				try: () => db.select().from(agents).where(eq(agents.apiKeyHash, apiKeyHash)),
				catch: (e) =>
					new DatabaseError({
						message: `Failed to get agent by API key: ${e}`,
						cause: e,
					}),
			})

			return Option.fromNullable(result[0])
		}),
})
