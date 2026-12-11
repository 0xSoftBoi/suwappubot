/**
 * Bank truth-check tables (read-only observers; never part of the money path).
 * Mirrors database/bank_ddl/integrity.py and drizzle/0049_bank_integrity.sql (idempotent, ADR 0003).
 */
import { sql } from 'drizzle-orm'
import { index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core'

const num = (name: string) => numeric(name, { precision: 78, scale: 0 })

export type ReconcileStatus = 'in_sync' | 'settling' | 'settling_overdue' | 'drift' | 'unknown'

/** One row per (wallet address lowercased, chain, asset): latest on-chain vs ledger comparison. */
export const bankReconcileState = pgTable(
	'bank_reconcile_state',
	{
		address: varchar('address', { length: 128 }).notNull(),
		chain: varchar('chain', { length: 32 }).notNull(),
		asset: varchar('asset', { length: 16 }).notNull(),
		ledgerSumMinor: num('ledger_sum_minor').notNull().default('0'),
		onchainMinor: num('onchain_minor'),
		inFlightOutMinor: num('in_flight_out_minor').notNull().default('0'),
		inFlightInMinor: num('in_flight_in_minor').notNull().default('0'),
		deltaMinor: num('delta_minor'),
		unrealizedYieldMinor: num('unrealized_yield_minor').notNull().default('0'),
		status: varchar('status', { length: 24 }).$type<ReconcileStatus>().notNull().default('unknown'),
		/** Σ of per-transfer explained effects at the pinned block; unexplained = delta - explained. Null before first run of the exact-explanation reconciler. */
		explainedMinor: num('explained_minor'),
		unexplainedMinor: num('unexplained_minor'),
		explainedTransferIds: jsonb('explained_transfer_ids').$type<string[]>(),
		blockNumber: num('block_number'),
		checkedAt: timestamp('checked_at'),
		firstDriftAt: timestamp('first_drift_at'),
		consecutiveDriftCount: integer('consecutive_drift_count').notNull().default(0),
		lastError: text('last_error'),
	},
	(t) => ({ uniq: uniqueIndex('ux_bank_reconcile_state').on(t.address, t.chain, t.asset), statusIdx: index('ix_bank_reconcile_state_status').on(t.status) }),
)

/** Bounded run history for both truth-check jobs (pruned to the newest rows). */
export const bankReconcileRuns = pgTable(
	'bank_reconcile_runs',
	{
		id: text('id').primaryKey(),
		job: varchar('job', { length: 32 }).notNull(),
		startedAt: timestamp('started_at').notNull(),
		finishedAt: timestamp('finished_at'),
		outcome: varchar('outcome', { length: 12 }).notNull().default('running'),
		summary: jsonb('summary').$type<Record<string, unknown>>().notNull().default({}),
		error: text('error'),
	},
	(t) => ({ jobIdx: index('ix_bank_reconcile_runs_job').on(t.job, t.startedAt) }),
)

/** Latest result per invariant check. */
export const bankInvariantResults = pgTable('bank_invariant_results', {
	check: varchar('check_name', { length: 48 }).primaryKey(),
	violations: integer('violations').notNull().default(0),
	sampleIds: jsonb('sample_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
	checkedAt: timestamp('checked_at').notNull(),
	error: text('error'),
})

/** Deduplicated ops alerts raised by the truth checks; resolved_at set when the condition clears. */
export const bankIntegrityAlerts = pgTable('bank_integrity_alerts', {
	key: varchar('alert_key', { length: 200 }).primaryKey(),
	severity: varchar('severity', { length: 12 }).notNull(),
	title: text('title').notNull(),
	detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
	firstRaisedAt: timestamp('first_raised_at').notNull(),
	lastSeenAt: timestamp('last_seen_at').notNull(),
	resolvedAt: timestamp('resolved_at'),
})
