import { sql } from 'drizzle-orm'
import {
	bigserial,
	boolean,
	index,
	integer,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/pg-core'
import { users } from './users'

// Social feed safety: blocks, reports, moderation, kill switch and launch gates.
//
// Mirror of bot/models/social_safety.py. Python creates and writes these tables,
// including the triggers that make reports, moderation actions and gate records
// append-only. api-ts must not write to them: every change needs its audit row.
export const socialBlocks = pgTable(
	'social_blocks',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		blockerId: integer('blocker_id')
			.notNull()
			.references(() => users.id),
		blockedId: integer('blocked_id')
			.notNull()
			.references(() => users.id),
		label: varchar('label', { length: 80 }).notNull(),
		notifyBlocker: boolean('notify_blocker').notNull(),
		notifyBlocked: boolean('notify_blocked').notNull(),
		createdAt: timestamp('created_at').notNull(),
	},
	(table) => [
		unique('uq_social_blocks_pair').on(table.blockerId, table.blockedId),
		index('ix_social_blocks_blocked_id').on(table.blockedId),
	],
)

export const socialPublicNames = pgTable('social_public_names', {
	nameKey: varchar('name_key', { length: 120 }).primaryKey(),
	// NULL means a moderator took the name away and nobody may use it.
	userId: integer('user_id')
		.unique()
		.references(() => users.id),
	createdAt: timestamp('created_at').notNull(),
})

export const socialReports = pgTable(
	'social_reports',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		reportId: varchar('report_id', { length: 36 }).notNull().unique(),
		reporterId: integer('reporter_id')
			.notNull()
			.references(() => users.id),
		targetType: varchar('target_type', { length: 8 }).notNull(),
		targetUserId: integer('target_user_id').references(() => users.id),
		targetRootId: varchar('target_root_id', { length: 36 }),
		reason: varchar('reason', { length: 32 }).notNull(),
		details: varchar('details', { length: 1000 }),
		evidence: text('evidence').notNull(),
		evidenceSha256: varchar('evidence_sha256', { length: 64 }).notNull(),
		affectsReach: boolean('affects_reach').notNull(),
		createdAt: timestamp('created_at').notNull(),
	},
	(table) => [
		index('ix_social_reports_target_user_id').on(table.targetUserId),
		index('ix_social_reports_target_root_id').on(table.targetRootId),
		index('ix_social_reports_reporter_created').on(table.reporterId, table.createdAt),
	],
)

export const socialReportStates = pgTable(
	'social_report_states',
	{
		reportId: varchar('report_id', { length: 36 })
			.primaryKey()
			.references(() => socialReports.reportId),
		status: varchar('status', { length: 16 }).notNull(),
		severity: integer('severity').notNull(),
		owner: varchar('owner', { length: 60 }),
		resolution: varchar('resolution', { length: 32 }),
		openKey: varchar('open_key', { length: 120 }).unique(),
		createdAt: timestamp('created_at').notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(table) => [
		index('ix_social_report_states_queue').on(table.status, table.severity, table.createdAt),
	],
)

export const socialModerationActions = pgTable(
	'social_moderation_actions',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		actor: varchar('actor', { length: 60 }).notNull(),
		action: varchar('action', { length: 32 }).notNull(),
		targetType: varchar('target_type', { length: 16 }).notNull(),
		targetKey: varchar('target_key', { length: 80 }).notNull(),
		reportId: varchar('report_id', { length: 36 }),
		reason: varchar('reason', { length: 1000 }).notNull(),
		before: text('before'),
		after: text('after'),
		createdAt: timestamp('created_at').notNull(),
	},
	(table) => [
		index('ix_social_moderation_actions_report_id').on(table.reportId),
		index('ix_social_moderation_actions_target').on(table.targetType, table.targetKey, table.id),
	],
)

export const socialSuspensions = pgTable(
	'social_suspensions',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		startedAt: timestamp('started_at').notNull(),
		expiresAt: timestamp('expires_at'),
		endedAt: timestamp('ended_at'),
	},
	(table) => [
		index('ix_social_suspensions_user_id').on(table.userId),
		uniqueIndex('uq_social_suspensions_current')
			.on(table.userId)
			.where(sql`${table.endedAt} IS NULL`),
	],
)

export const socialHiddenEvents = pgTable(
	'social_hidden_events',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		rootId: varchar('root_id', { length: 36 }).notNull(),
		hiddenAt: timestamp('hidden_at').notNull(),
		liftedAt: timestamp('lifted_at'),
	},
	(table) => [
		index('ix_social_hidden_events_root_id').on(table.rootId),
		uniqueIndex('uq_social_hidden_events_current')
			.on(table.rootId)
			.where(sql`${table.liftedAt} IS NULL`),
	],
)

export const socialSwitches = pgTable('social_switches', {
	key: varchar('key', { length: 16 }).primaryKey(),
	mode: varchar('mode', { length: 16 }).notNull(),
	publishingPaused: boolean('publishing_paused').notNull(),
	updatedAt: timestamp('updated_at').notNull(),
})

export const socialGateRecords = pgTable(
	'social_gate_records',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		feature: varchar('feature', { length: 16 }).notNull(),
		gate: varchar('gate', { length: 40 }).notNull(),
		passed: boolean('passed').notNull(),
		actor: varchar('actor', { length: 60 }).notNull(),
		evidenceUrl: varchar('evidence_url', { length: 500 }),
		note: varchar('note', { length: 1000 }).notNull(),
		createdAt: timestamp('created_at').notNull(),
	},
	(table) => [index('ix_social_gate_records_latest').on(table.feature, table.gate, table.id)],
)
