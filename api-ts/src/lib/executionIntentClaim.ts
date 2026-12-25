import { randomUUID } from 'crypto'
import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { requireDb } from '../db'
import { executionIntents } from '../db/schema/execution'

/**
 * MONEY-PATH. Client-keyed order requests: claim the key in `execution_intents`
 * before anything is sent. UNIQUE(principal_key, idempotency_key) lets one request
 * win across processes. Same rows and metadata shape as the Python side
 * (bot/services/execution_store.py: claim_intent / complete_intent / release_intent).
 */
type ClaimMetadata = { fingerprint?: string; response?: unknown }

const run = <A>(f: (db: Effect.Effect.Success<typeof requireDb>) => Promise<A>) =>
	Effect.gen(function* () {
		const db = yield* requireDb
		return yield* Effect.tryPromise({
			try: () => f(db),
			catch: (e) => new Error(`[executionIntentClaim] ${e instanceof Error ? e.message : String(e)}`),
		})
	})

/**
 * `id` is set for the winner. Otherwise `prior` is the earlier request; without a
 * `response` it is still running or its outcome is unknown, so never send it again.
 */
export const claimIntent = (args: {
	principalKey: string
	idempotencyKey: string
	intentType: string
	fingerprint: string
}) =>
	run(async (db): Promise<{ id: string } | { id: null; prior: ClaimMetadata }> => {
		const { fingerprint, ...row } = args
		const inserted = await db
			.insert(executionIntents)
			.values({ id: randomUUID(), ...row, metadataJson: { fingerprint } })
			.onConflictDoNothing({ target: [executionIntents.principalKey, executionIntents.idempotencyKey] })
			.returning({ id: executionIntents.id })
		if (inserted[0]) return { id: inserted[0].id }
		const rows = await db
			.select({ metadata: executionIntents.metadataJson })
			.from(executionIntents)
			.where(and(eq(executionIntents.principalKey, args.principalKey), eq(executionIntents.idempotencyKey, args.idempotencyKey)))
			.limit(1)
		// No row: the other request was refused and released its claim just now. Report it as in progress.
		return { id: null, prior: (rows[0]?.metadata as ClaimMetadata | null | undefined) ?? { fingerprint } }
	})

/** Store the result that later requests with the same key get back. */
export const completeIntent = (id: string, fingerprint: string, response: unknown) =>
	run((db) =>
		db
			.update(executionIntents)
			.set({ metadataJson: { fingerprint, response }, updatedAt: new Date() })
			.where(eq(executionIntents.id, id)),
	)

/** Free the key. Only for a request that certainly placed nothing. */
export const releaseIntent = (id: string) => run((db) => db.delete(executionIntents).where(eq(executionIntents.id, id)))
