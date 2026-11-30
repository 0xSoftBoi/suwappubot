import { and, desc, eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { requireDb } from '../db'
import { agentSessionDelegations, type AgentSessionDelegation } from '../db/schema/agentSessionDelegations'
import { runEffectEither } from '../runtime'
import { Either } from 'effect'
import { parseSignedDelegation, SignedDelegationParseError } from './agentSessionSetup'

// Validated parser lives in agentSessionSetup (shared with the status/revoke paths); re-exported for existing importers.
export { parseSignedDelegation, SignedDelegationParseError }

/** DB/lookup failure — distinct from "no active row" (which is `null`). */
export class AgentSessionLookupError extends Error {
	readonly _tag = 'AgentSessionLookupError' as const
	constructor(message: string) {
		super(message)
		this.name = 'AgentSessionLookupError'
	}
}

/**
 * Active session delegation for (agent, chain), or null when none exists.
 * Throws AgentSessionLookupError when the lookup itself fails.
 */
export async function findActiveSessionDelegation(
	agentId: number,
	chainId: number,
): Promise<AgentSessionDelegation | null> {
	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () =>
					db
						.select()
						.from(agentSessionDelegations)
						.where(
							and(
								eq(agentSessionDelegations.agentId, agentId),
								eq(agentSessionDelegations.chainId, chainId),
								eq(agentSessionDelegations.status, 'active'),
							),
						)
						.orderBy(desc(agentSessionDelegations.id))
						.limit(1),
				catch: (e) => new AgentSessionLookupError(`Database error: ${e instanceof Error ? e.message : String(e)}`),
			})
		}),
	)
	if (Either.isLeft(result)) {
		const left = result.left as unknown
		throw left instanceof AgentSessionLookupError
			? left
			: new AgentSessionLookupError(left instanceof Error ? left.message : String(left))
	}
	return result.right[0] ?? null
}
