import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema'

const DEFAULT_POOL_SIZE = 20

// Budget across services: docs/deployment/railway.md, "Postgres connection budget".
function poolSize(): number {
	const size = Number(process.env.DB_POOL_SIZE)
	return Number.isInteger(size) && size > 0 ? size : DEFAULT_POOL_SIZE
}

export function createDbClient(databaseUrl: string) {
	const queryClient = postgres(databaseUrl, {
		max: poolSize(),
		idle_timeout: 60,
		connect_timeout: 10,
		ssl: 'require',
		// Naive `timestamp` columns are filled by now() and compared against
		// JS-computed UTC bounds (spend caps, usage windows, reports). That is
		// only correct with a UTC session, so pin it rather than rely on the
		// server default.
		connection: { statement_timeout: 30000, TimeZone: 'UTC' },
	})

	return drizzle(queryClient, { schema })
}

export type DbClient = ReturnType<typeof createDbClient>

// The `tx` handle passed into `db.transaction(async (tx) => {...})`. Supports
// the same query-builder surface as DbClient but not `.transaction()` itself
// (nested transactions use savepoints, not this type). Used by helpers that
// must run their writes inside a caller-provided transaction rather than
// opening their own connection.
export type DbTransaction = Parameters<DbClient['transaction']>[0] extends (
	tx: infer T,
) => unknown
	? T
	: never
