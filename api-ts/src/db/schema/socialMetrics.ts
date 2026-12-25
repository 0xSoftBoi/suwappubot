import { boolean, index, integer, pgTable, timestamp, varchar } from 'drizzle-orm/pg-core'

// Usage events for the social feed. Mirror of bot/models/social_metrics.py, which
// creates and writes both tables. There is no user id here on purpose, and
// nothing in api-ts should try to find one.
export const socialMetricEvents = pgTable(
	'social_metric_events',
	{
		dedupeKey: varchar('dedupe_key', { length: 32 }).primaryKey(),
		name: varchar('name', { length: 24 }).notNull(),
		hour: timestamp('hour').notNull(),
		viewerKey: varchar('viewer_key', { length: 32 }).notNull(),
		viewerCohort: varchar('viewer_cohort', { length: 10 }).notNull(),
		copyMode: varchar('copy_mode', { length: 8 }).notNull(),
		feed: varchar('feed', { length: 16 }).notNull(),
		position: integer('position'),
		rootId: varchar('root_id', { length: 36 }),
		chain: varchar('chain', { length: 50 }),
		reason: varchar('reason', { length: 20 }),
		impact: varchar('impact', { length: 12 }),
		variant: varchar('variant', { length: 64 }),
		weight: integer('weight').notNull(),
	},
	(table) => [
		index('ix_social_metric_events_hour_name').on(table.hour, table.name),
		index('ix_social_metric_events_viewer_hour').on(table.viewerKey, table.hour),
	],
)

// Alert, experiment and job state shared by the workers.
export const socialMetricStates = pgTable('social_metric_states', {
	key: varchar('key', { length: 80 }).primaryKey(),
	active: boolean('active').notNull(),
	since: timestamp('since').notNull(),
	checkedAt: timestamp('checked_at'),
	notifiedActive: boolean('notified_active').notNull(),
	notifiedAt: timestamp('notified_at'),
})
