import { and, desc, eq, gte, isNull, or, sql } from 'drizzle-orm'
import { Context, Effect, Layer } from 'effect'
import { CHAIN_ID_TO_KEY } from '../config/chains'
import { type DrizzleService, requireDb } from '../db'
import type { DbClient } from '../db/client'
import { approvalRequests } from '../db/schema/approvals'
import { DatabaseError } from '../errors'
import { logger } from '../lib/logger'
import {
	type Policy,
	policies,
	policyDecisions,
	policyKillSwitches,
} from '../db/schema/policies'

/**
 * PolicyService — the unified policy decision engine.
 *
 * Evaluates a transaction intent against the org's policy rules + agent spend
 * profile + multi-scope kill switches, returns a verdict, and writes an
 * append-only decision record. This is the institutional control plane's gate;
 * wire `evaluate()` into the swap /build step.
 *
 * Enforcement strength is honest-by-design (see schema/policies.ts): a server
 * gate is hard enforcement for custodial + Suwappu-issued-key flows, advisory
 * for self-signing EOAs.
 */

export type PolicyVerdict = 'allow' | 'block' | 'require_approval'

export interface PolicyIntent {
	/**
	 * Org context. When BOTH organizationId and agentId are absent, the request
	 * is fully un-orged (retail) and is allowed with no evaluation. A bare
	 * agentId with no organizationId (plain agent-token/MCP auth) IS gated —
	 * org-less per-agent policy rows (organizationId null, agentId set) apply.
	 */
	organizationId?: string | null
	agentId?: string | null
	/** Source chain key or numeric EVM id ('base', '8453', 'solana'); compared as a key. */
	chain: string
	/** Destination chain when it differs from `chain` (bridge / cross-chain swap). */
	toChain?: string | null
	/** Source + destination token contract addresses (lowercased). */
	fromToken?: string | null
	toToken?: string | null
	/** Destination/counterparty address, if the route sends to a third party. */
	destinationAddress?: string | null
	/** Contract/router address the tx calls into, if known (allowedContracts gate). */
	contractAddress?: string | null
	/** USD value of the trade. */
	valueUsd: number
	/**
	 * True when the caller could not price the trade (valueUsd is then a
	 * placeholder 0). Any USD limit fails CLOSED: counting the trade as $0 would
	 * let it slip under every cap.
	 */
	valueUnpriced?: boolean
	slippageBps?: number | null
	gasUsd?: number | null
}

export interface PolicyDecisionResult {
	decision: PolicyVerdict
	reason?: string
	matchedPolicyId?: string
	/** id of the append-only policy_decisions row this evaluation wrote — lets
	 * callers (e.g. ApprovalService) link an approval request back to the
	 * decision that triggered it. */
	id?: number
}

/** Result of reserveApprovalAllowance: either the reserved decision row id
 * (with `created` telling the caller whether THIS call inserted it — false
 * means a prior call already reserved it, e.g. a retried resubmit; only the
 * call that actually created the row may ever release/delete it), or a fresh
 * block (a concurrent reservation used up the cap first). */
export type ReserveResult = { id: number; created: boolean } | { blocked: true; reason: string }

export interface PolicyServiceInterface {
	/**
	 * An `allow` is written to policy_decisions, and those rows ARE the daily,
	 * session and velocity usage. Pass `countAllow: false` only where the trade
	 * cannot execute without a later evaluate() that does count it: the verdict is
	 * the same, but an `allow` leaves no row. Blocks and approvals are always logged.
	 */
	readonly evaluate: (
		intent: PolicyIntent,
		options?: { countAllow?: boolean },
	) => Effect.Effect<PolicyDecisionResult, DatabaseError, DrizzleService>

	/**
	 * Atomically re-checks daily/session/velocity caps AND inserts the
	 * cap-accounting 'allow' row for an approved human-in-the-loop trade, all
	 * inside one DB transaction serialized by advisory locks (see lockCapScope). This
	 * MUST run BEFORE the transaction is built (see agent.ts's approval-resubmit
	 * path) — it is the reservation that closes the TOCTOU where two concurrent
	 * approved resubmits both read the pre-insert cap sum and jointly exceed it.
	 * Callers MUST call releaseApprovalAllowance(id) if the build subsequently
	 * fails, and rely on the partial unique index on
	 * policy_decisions(approval_id) for at-most-once insertion either way.
	 */
	readonly reserveApprovalAllowance: (
		intent: PolicyIntent,
		approvalId: string,
	) => Effect.Effect<ReserveResult, DatabaseError, DrizzleService>

	/**
	 * Compensating rollback for reserveApprovalAllowance when the build that
	 * followed it failed — deletes the reserved row so it never counts toward
	 * caps for a trade that never executed. Callers MUST only call this when
	 * `created === true` from the matching reserveApprovalAllowance() result —
	 * releasing a row this call didn't create could delete a concurrent
	 * winner's reservation for an executed trade. As a second safety net, this
	 * refuses to delete when the approval itself is already 'consumed' (i.e.
	 * the trade did in fact execute), even if the caller mistakenly asks.
	 */
	readonly releaseApprovalAllowance: (
		id: number,
		approvalId: string,
	) => Effect.Effect<void, DatabaseError, DrizzleService>
}

export class PolicyService extends Context.Tag('PolicyService')<
	PolicyService,
	PolicyServiceInterface
>() {}

const lc = (s: string | null | undefined): string | null =>
	s == null ? null : s.toLowerCase()

/** Li.Fi's numeric id for Solana, as it appears on EVM <-> Solana quotes. */
const SOLANA_LIFI_CHAIN_ID = '1151111081099710'

/**
 * Chains arrive in two spellings: the swap gate passes the quote's numeric EVM
 * id ("8453"), policy authors and the bank write keys ("base"). Compare on the
 * key, so a list binds whichever way it was written.
 */
export function canonicalChain(v: string): string {
	const s = v.trim().toLowerCase()
	if (s === SOLANA_LIFI_CHAIN_ID) return 'solana'
	return /^\d+$/.test(s) ? (CHAIN_ID_TO_KEY[Number(s)] ?? s) : s
}

/** True when the policy sets any limit that needs a USD value to evaluate. */
const hasUsdLimit = (p: Policy): boolean =>
	p.maxTxUsd != null ||
	p.dailyCapUsd != null ||
	p.sessionCapUsd != null ||
	(p.approvalMode !== 'autonomous' && p.requireApprovalAboveUsd != null)

/**
 * Policy rows that govern an intent: the org's rows (org-wide or narrowed to
 * this agent) when there is org context, plus ALWAYS the agent's own org-less
 * rows. A row can only restrict, so adding the agent's rows to an org request
 * never loosens the org's; leaving them out would let the same agent step
 * around its own caps on whichever path carries org context (MCP, bank).
 * Org-less rows are pinned to this agentId, so no other tenant's row matches.
 */
const governingRows = (orgId: string | null, agentId: string | null | undefined) =>
	or(
		orgId
			? and(
					eq(policies.organizationId, orgId),
					agentId ? or(isNull(policies.agentId), eq(policies.agentId, agentId)) : isNull(policies.agentId),
				)
			: undefined,
		agentId ? and(isNull(policies.organizationId), eq(policies.agentId, agentId)) : undefined,
	)

/**
 * Serialize cap reads per org AND per agent. Both are needed because an agent's
 * own caps count its spend across org and org-less requests. Always org first,
 * then agent, so two transactions can never wait on each other.
 */
async function lockCapScope(
	tx: CapTx,
	orgId: string | null,
	agentId: string | null | undefined,
): Promise<void> {
	for (const key of [orgId, agentId ? `agent:${agentId}` : null]) {
		if (key) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key})::bigint)`)
	}
}

/**
 * Evaluate the per-transaction (stateless) rules of a single policy.
 * Returns a block reason, an approval reason, or null (passes).
 */
function evalStateless(
	p: Policy,
	intent: PolicyIntent,
): { block?: string; approval?: string } {
	const chains = [intent.chain, intent.toChain]
		.filter((v): v is string => !!v)
		.map(canonicalChain)
	const fromTok = lc(intent.fromToken)
	const toTok = lc(intent.toToken)
	const dest = lc(intent.destinationAddress)

	if (intent.valueUnpriced && hasUsdLimit(p)) {
		return { block: 'trade has no USD price, so USD limits cannot be checked' }
	}
	if (p.maxTxUsd != null && intent.valueUsd > p.maxTxUsd) {
		return { block: `tx $${intent.valueUsd.toFixed(2)} exceeds per-tx limit $${p.maxTxUsd}` }
	}
	if (
		p.maxSlippageBps != null &&
		intent.slippageBps != null &&
		intent.slippageBps > p.maxSlippageBps
	) {
		return { block: `slippage ${intent.slippageBps}bps exceeds limit ${p.maxSlippageBps}bps` }
	}
	if (p.maxGasUsd != null && intent.gasUsd != null && intent.gasUsd > p.maxGasUsd) {
		return { block: `gas $${intent.gasUsd} exceeds limit $${p.maxGasUsd}` }
	}
	if (p.blockedChains && p.blockedChains.length > 0) {
		const blocked = p.blockedChains.map(canonicalChain)
		const hit = chains.find((c) => blocked.includes(c))
		if (hit) return { block: `chain ${hit} is blocked` }
	}
	if (p.allowedChains && p.allowedChains.length > 0) {
		const allowed = p.allowedChains.map(canonicalChain)
		const bad = chains.find((c) => !allowed.includes(c))
		if (bad) return { block: `chain ${bad} is not in the allowlist` }
	}
	const tokens = [fromTok, toTok].filter((t): t is string => t != null)
	if (p.blockedTokens && p.blockedTokens.length > 0) {
		const blocked = p.blockedTokens.map((t) => t.toLowerCase())
		const hit = tokens.find((t) => blocked.includes(t))
		if (hit) return { block: `token ${hit} is blocked` }
	}
	if (p.allowedTokens && p.allowedTokens.length > 0) {
		const allowed = p.allowedTokens.map((t) => t.toLowerCase())
		const bad = tokens.find((t) => !allowed.includes(t))
		if (bad) return { block: `token ${bad} is not in the allowlist` }
	}
	if (p.destinationAllowlist && p.destinationAllowlist.length > 0 && dest) {
		const allowed = p.destinationAllowlist.map((d) => d.toLowerCase())
		if (!allowed.includes(dest)) {
			return { block: `destination ${dest} is not whitelisted` }
		}
	}
	if (p.allowedContracts && p.allowedContracts.length > 0) {
		// `contractAddress === undefined` means "not applicable on this chain"
		// (e.g. Solana/Jupiter trades have no EVM router to check) — allowedContracts
		// is an EVM-router allowlist concept, so those intents are simply not
		// subject to it. `contractAddress === null` means "expected but unresolved"
		// (an EVM quote whose transactionRequest.to is missing) — that DOES fail
		// closed below, since we configured a control we can't verify.
		if (intent.contractAddress !== undefined) {
			const allowedContracts = p.allowedContracts.map((c) => c.toLowerCase())
			const contract = lc(intent.contractAddress)
			if (!contract) {
				// Fail CLOSED: an allowlist is configured but this intent carries no
				// resolvable contract address (e.g. transactionRequest.to missing) —
				// we cannot verify it against the allowlist, so block rather than
				// silently letting it through.
				return { block: 'contract address unknown — cannot verify allowlist' }
			}
			if (!allowedContracts.includes(contract)) {
				return { block: `contract ${contract} is not in the allowlist` }
			}
		}
	}

	// Approval escalation. 'autonomous' never escalates (caps/blocks above still
	// apply); 'always_ask' escalates unconditionally; default 'above_limit' keeps
	// the existing threshold behavior.
	if (p.approvalMode === 'autonomous') {
		return {}
	}
	if (p.approvalMode === 'always_ask') {
		return { approval: 'policy requires approval for every transaction (always_ask)' }
	}
	if (p.requireApprovalAboveUsd != null && intent.valueUsd > p.requireApprovalAboveUsd) {
		return { approval: `tx $${intent.valueUsd.toFixed(2)} exceeds approval threshold $${p.requireApprovalAboveUsd}` }
	}
	return {}
}

interface CapUsage {
	daySum: number
	hourSum: number
	hourCount: number
}

type CapTx = Parameters<Parameters<DbClient['transaction']>[0]>[0]

/**
 * MONEY-PATH. Reads prior ALLOWED decisions in the trailing 24h and returns
 * usage at two scopes in ONE query:
 *   - `org`:   every agent in the org (policy_decisions.organization_id = orgId;
 *              rows are stamped with the agent's org at decision time).
 *   - `agent`: only the calling agent.
 * An org-wide policy (policies.agent_id IS NULL) is evaluated against `org`; a
 * policy narrowed to one agent against `agent`. With no org (bare agent-token
 * grants) `org` falls back to the agent's own usage.
 *
 * Window bounds go in as ISO text + `::timestamp` — a raw Date inside a sql``
 * fragment is not type-mapped by postgres-js and throws. Values are cast to
 * double precision so the SUM is never float4 (value_usd was `real`).
 */
async function loadCapUsage(
	tx: CapTx,
	orgId: string | null,
	agentId: string | null | undefined,
	now: number,
): Promise<{ org: CapUsage; agent: CapUsage }> {
	const dayAgo = new Date(now - 24 * 60 * 60 * 1000)
	const hourIso = new Date(now - 60 * 60 * 1000).toISOString()
	const inHour = sql`${policyDecisions.createdAt} >= ${hourIso}::timestamp`
	const isOrg = orgId ? sql`${policyDecisions.organizationId} = ${orgId}` : sql`false`
	const isAgent = agentId ? sql`${policyDecisions.agentId} = ${agentId}` : sql`false`
	const val = sql`${policyDecisions.valueUsd}::double precision`

	const scopeFilter =
		orgId && agentId
			? or(eq(policyDecisions.organizationId, orgId), eq(policyDecisions.agentId, agentId))
			: orgId
				? eq(policyDecisions.organizationId, orgId)
				: agentId
					? eq(policyDecisions.agentId, agentId)
					: sql`false`

	const [agg] = await tx
		.select({
			orgDay: sql<number>`coalesce(sum(case when ${isOrg} then ${val} else 0 end), 0)`,
			orgHour: sql<number>`coalesce(sum(case when ${isOrg} and ${inHour} then ${val} else 0 end), 0)`,
			orgCount: sql<number>`coalesce(sum(case when ${isOrg} and ${inHour} then 1 else 0 end), 0)`,
			agentDay: sql<number>`coalesce(sum(case when ${isAgent} then ${val} else 0 end), 0)`,
			agentHour: sql<number>`coalesce(sum(case when ${isAgent} and ${inHour} then ${val} else 0 end), 0)`,
			agentCount: sql<number>`coalesce(sum(case when ${isAgent} and ${inHour} then 1 else 0 end), 0)`,
		})
		.from(policyDecisions)
		.where(
			and(
				scopeFilter,
				eq(policyDecisions.decision, 'allow'),
				gte(policyDecisions.createdAt, dayAgo),
			),
		)
	const agent: CapUsage = {
		daySum: Number(agg?.agentDay ?? 0),
		hourSum: Number(agg?.agentHour ?? 0),
		hourCount: Number(agg?.agentCount ?? 0),
	}
	const org: CapUsage = orgId
		? {
				daySum: Number(agg?.orgDay ?? 0),
				hourSum: Number(agg?.orgHour ?? 0),
				hourCount: Number(agg?.orgCount ?? 0),
			}
		: agent
	return { org, agent }
}

/** Org-wide policies (no agentId) count org-wide usage; agent-narrowed ones count the agent's. */
const usageFor = (p: Policy, u: { org: CapUsage; agent: CapUsage }): CapUsage =>
	p.agentId == null ? u.org : u.agent

export const PolicyServiceLive = Layer.succeed(
	PolicyService,
	PolicyService.of({
		evaluate: (intent, { countAllow = true } = {}) =>
			Effect.gen(function* () {
				const db = yield* requireDb

				// Fully un-orged, un-agented requests (retail) are not gated by the
				// institutional engine. A bare agentId (plain agent-token/MCP auth, no
				// org) IS gated below — an org-less per-agent policy row
				// (organizationId null, agentId set) applies to it.
				if (!intent.organizationId && !intent.agentId) {
					return { decision: 'allow' as PolicyVerdict }
				}
				const orgId = intent.organizationId ?? null

				const log = (
					result: PolicyDecisionResult,
				): Effect.Effect<PolicyDecisionResult, never, DrizzleService> =>
					Effect.gen(function* () {
						const inserted = yield* Effect.tryPromise({
							try: () =>
								db
									.insert(policyDecisions)
									.values({
										organizationId: orgId,
										agentId: intent.agentId ?? null,
										decision: result.decision,
										reason: result.reason?.slice(0, 300) ?? null,
										matchedPolicyId: result.matchedPolicyId ?? null,
										intent: intent as unknown as Record<string, unknown>,
										valueUsd: intent.valueUsd,
									})
									.returning({ id: policyDecisions.id }),
							catch: (e) => (e instanceof Error ? e : new Error(String(e))),
						}).pipe(
							Effect.catchAll((e) => {
								logger.warn(`[policy] decision log failed: ${e}`)
								return Effect.succeed([] as Array<{ id: number }>)
							}),
						)
						return { ...result, id: inserted[0]?.id }
					})

				// 1. Kill switches (global / org / agent) — any active match blocks.
				const killScopes: Array<ReturnType<typeof and>> = [
					and(eq(policyKillSwitches.scope, 'global'), eq(policyKillSwitches.active, true)),
				]
				if (orgId) {
					killScopes.push(
						and(
							eq(policyKillSwitches.scope, 'org'),
							eq(policyKillSwitches.scopeId, orgId),
							eq(policyKillSwitches.active, true),
						),
					)
				}
				if (intent.agentId) {
					killScopes.push(
						and(
							eq(policyKillSwitches.scope, 'agent'),
							eq(policyKillSwitches.scopeId, intent.agentId),
							eq(policyKillSwitches.active, true),
						),
					)
				}
				const kills = yield* Effect.tryPromise({
					try: () =>
						db
							.select()
							.from(policyKillSwitches)
							.where(or(...killScopes))
							.limit(1),
					catch: (e) =>
						new DatabaseError({ message: `kill-switch query failed: ${e}`, cause: e }),
				})
				if (kills.length > 0) {
					return yield* log({
						decision: 'block',
						reason: `kill switch active (${kills[0].scope})`,
					})
				}

				// 2. Load the enabled policies that govern this intent (see
				//    governingRows). Lowest priority first.
				const rows = yield* Effect.tryPromise({
					try: () =>
						db
							.select()
							.from(policies)
							.where(and(eq(policies.enabled, true), governingRows(orgId, intent.agentId)))
							.orderBy(policies.priority),
					catch: (e) => new DatabaseError({ message: `policy query failed: ${e}`, cause: e }),
				})

				// Expired grants are skipped entirely (treated as if not configured).
				const activeRows = rows.filter((p) => !p.expiresAt || p.expiresAt.getTime() > Date.now())

				if (activeRows.length === 0) {
					const verdict: PolicyDecisionResult = { decision: 'allow', reason: 'no active policies configured' }
					return countAllow ? yield* log(verdict) : verdict
				}

				// 3. Stateless evaluation — first BLOCK wins; remember any approval.
				let pendingApproval: PolicyDecisionResult | null = null
				for (const p of activeRows) {
					const r = evalStateless(p, intent)
					if (r.block) {
						return yield* log({ decision: 'block', reason: r.block, matchedPolicyId: p.id })
					}
					if (r.approval && !pendingApproval) {
						pendingApproval = {
							decision: 'require_approval',
							reason: r.approval,
							matchedPolicyId: p.id,
						}
					}
				}

				// 4. Stateful caps (daily / session / velocity) from the decision log of
				//    prior ALLOWED decisions. NOTE: build-gate proxy — counts allowed
				//    /build decisions, not confirmed on-chain executions. Reconcile with
				//    swapTransactions in a later pass for exact spend.
				//
				// The cap read + the decision-log insert below run inside ONE DB
				// transaction, serialized by the SAME advisory locks (lockCapScope)
				// reserveApprovalAllowance() takes. Without this, a plain execute
				// hitting this cap-check-then-insert path concurrently with an
				// approval resubmit's reservation could each read a cap sum that
				// doesn't yet include the other's pending insert, and jointly exceed
				// the cap (the same TOCTOU class as the approval-resubmit fix, just
				// via a different caller).
				const now = Date.now()

				const needsDaily = activeRows.some((p) => p.dailyCapUsd != null)
				const needsSession = activeRows.some((p) => p.sessionCapUsd != null)
				const needsVelocity = activeRows.some((p) => p.maxTxPerHour != null)

				// Captured from inside the transaction so a write failure AFTER the
				// verdict is computed can fail closed (return the computed block with
				// only the decision-log row lost) instead of surfacing Left, which
				// every caller treats as fail-open (PR #617 review, round 3 M2).
				let computedVerdict: PolicyDecisionResult | null = null
				const capChecked = yield* Effect.tryPromise({
					try: () =>
						db.transaction(async (tx) => {
							await lockCapScope(tx, orgId, intent.agentId)

							let verdict: PolicyDecisionResult = pendingApproval ?? { decision: 'allow' }

							if (needsDaily || needsSession || needsVelocity) {
									// MONEY-PATH. See loadCapUsage: org-wide policies sum the whole org,
									// agent-narrowed ones the calling agent; Date bounds are ISO text.
									const usage = await loadCapUsage(tx, orgId, intent.agentId, now)

								for (const p of activeRows) {
										const { daySum, hourSum, hourCount } = usageFor(p, usage)
									if (p.dailyCapUsd != null && daySum + intent.valueUsd > p.dailyCapUsd) {
										verdict = {
											decision: 'block',
											reason: `daily cap $${p.dailyCapUsd} would be exceeded ($${daySum.toFixed(2)} used)`,
											matchedPolicyId: p.id,
										}
										break
									}
									if (p.sessionCapUsd != null && hourSum + intent.valueUsd > p.sessionCapUsd) {
										verdict = {
											decision: 'block',
											reason: `session cap $${p.sessionCapUsd} would be exceeded ($${hourSum.toFixed(2)} used)`,
											matchedPolicyId: p.id,
										}
										break
									}
									if (p.maxTxPerHour != null && hourCount + 1 > p.maxTxPerHour) {
										verdict = {
											decision: 'block',
											reason: `velocity limit ${p.maxTxPerHour}/hr exceeded`,
											matchedPolicyId: p.id,
										}
										break
									}
								}
							}

							computedVerdict = verdict
							if (verdict.decision === 'allow' && !countAllow) return verdict

							const inserted = await tx
								.insert(policyDecisions)
								.values({
									organizationId: orgId,
									agentId: intent.agentId ?? null,
									decision: verdict.decision,
									reason: verdict.reason?.slice(0, 300) ?? null,
									matchedPolicyId: verdict.matchedPolicyId ?? null,
									intent: intent as unknown as Record<string, unknown>,
									valueUsd: intent.valueUsd,
								})
								.returning({ id: policyDecisions.id })

							return { ...verdict, id: inserted[0]?.id }
						}),
					catch: (e) => new DatabaseError({ message: `cap check + decision log failed: ${e}`, cause: e }),
				}).pipe(
					// A verdict was computed but the transaction (cap read + decision
					// insert) failed. A 'block' / 'require_approval' is still safe to
					// return — it only restricts. An 'allow' is NOT: its row was never
					// written, so the spend would escape every later cap sum. Fail so
					// the caller rejects (callers fail closed on a policy error).
					Effect.catchAll((e) =>
						computedVerdict !== null && computedVerdict.decision !== 'allow'
							? Effect.succeed(computedVerdict)
							: Effect.fail(e),
					),
				)

				return capChecked
			}),

		reserveApprovalAllowance: (intent, approvalId) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				const orgId = intent.organizationId ?? null
				if (!orgId && !intent.agentId) {
					return yield* Effect.fail(
						new DatabaseError({ message: 'reserveApprovalAllowance requires an organizationId or agentId' }),
					)
				}

				return yield* Effect.tryPromise({
					try: () =>
						db.transaction(async (tx) => {
							// Serialize concurrent reservations for the same scope so the cap
							// read below can never race another reservation's read — the tx
							// that loses the lock blocks until the winner commits (or rolls
							// back), then re-reads sums that already include it.
							await lockCapScope(tx, orgId, intent.agentId)

							const rows = await tx
								.select()
								.from(policies)
								.where(and(eq(policies.enabled, true), governingRows(orgId, intent.agentId)))
								.orderBy(policies.priority)

							const now = Date.now()
							// Expired grants are skipped entirely here too, for consistency
							// with evaluate()'s activeRows filtering.
							const activeRows = rows.filter(
								(p) => !p.expiresAt || p.expiresAt.getTime() > now,
							)
							const usage = await loadCapUsage(tx, orgId, intent.agentId, now)

							for (const p of activeRows) {
								const { daySum, hourSum, hourCount } = usageFor(p, usage)
								if (p.dailyCapUsd != null && daySum + intent.valueUsd > p.dailyCapUsd) {
									return {
										blocked: true as const,
										reason: `daily cap $${p.dailyCapUsd} would be exceeded ($${daySum.toFixed(2)} used)`,
									}
								}
								if (p.sessionCapUsd != null && hourSum + intent.valueUsd > p.sessionCapUsd) {
									return {
										blocked: true as const,
										reason: `session cap $${p.sessionCapUsd} would be exceeded ($${hourSum.toFixed(2)} used)`,
									}
								}
								if (p.maxTxPerHour != null && hourCount + 1 > p.maxTxPerHour) {
									return {
										blocked: true as const,
										reason: `velocity limit ${p.maxTxPerHour}/hr exceeded`,
									}
								}
							}

							const inserted = await tx
								.insert(policyDecisions)
								.values({
									organizationId: orgId,
									agentId: intent.agentId ?? null,
									decision: 'allow',
									reason: 'human-in-the-loop approval override',
									intent: intent as unknown as Record<string, unknown>,
									valueUsd: intent.valueUsd,
									approvalId,
								})
								.onConflictDoNothing()
								.returning({ id: policyDecisions.id })

							// onConflictDoNothing means a re-entrant reservation for the same
							// approvalId (partial unique index) returns no row rather than a
							// duplicate — treat that as an already-reserved success rather
							// than a fresh insert, so a retried resubmit doesn't spuriously
							// block. created=false here so the caller knows this call did NOT
							// mint the row and must never delete it — otherwise two concurrent
							// resubmits could share one reserved id and the loser's cleanup
							// would delete the winner's already-executed trade's cap row.
							if (!inserted[0]) {
								const existing = await tx
									.select({ id: policyDecisions.id })
									.from(policyDecisions)
									.where(eq(policyDecisions.approvalId, approvalId))
									.limit(1)
								return { id: existing[0]?.id ?? -1, created: false }
							}
							return { id: inserted[0].id, created: true }
						}),
					catch: (e) =>
						new DatabaseError({ message: `reserveApprovalAllowance failed: ${e}`, cause: e }),
				})
			}),

		releaseApprovalAllowance: (id, approvalId) =>
			Effect.gen(function* () {
				if (id < 0) return
				const db = yield* requireDb
				// Audit-trail note (PR #617 review): this hard-deletes an append-only
				// decision row. A softer alternative — insert a compensating
				// decision='released' row and exclude released/reserved pairs from the
				// cap sums in evaluate() — would preserve the full history, but ripples
				// into every cap aggregate query. Keeping the DELETE for now; revisit
				// if the decision log needs to be provably append-only for compliance.
				yield* Effect.tryPromise({
					try: async () => {
						// Provenance is the gate: callers only release reservations they
						// minted (created === true). /swap/execute consumes BEFORE the
						// internal broadcast, so a status check here would silently skip
						// every legitimate post-consume release on that route and leak
						// cap budget (PR #617 review, round 3 M1). approvalId is kept in
						// the signature for auditability/logging.
						void approvalId
						await db.delete(policyDecisions).where(eq(policyDecisions.id, id))
					},
					catch: (e) => new DatabaseError({ message: `releaseApprovalAllowance failed: ${e}`, cause: e }),
				})
			}),
	}),
)
