import {
	bigint,
	bigserial,
	boolean,
	doublePrecision,
	index,
	integer,
	pgTable,
	primaryKey,
	timestamp,
	unique,
	varchar,
} from 'drizzle-orm/pg-core'
import { users } from './users'

// Follow preferences and the outbox for social-trade notifications.
//
// Mirror of bot/models/social_notifications.py. Python creates and writes these
// tables; keep the two definitions in sync.
export const socialFollowPreferences = pgTable(
	'social_follow_preferences',
	{
		followerId: integer('follower_id')
			.notNull()
			.references(() => users.id),
		traderUserId: integer('trader_user_id')
			.notNull()
			.references(() => users.id),
		// The social_follows row this choice belongs to. Following again starts over.
		followId: bigint('follow_id', { mode: 'number' }).notNull(),
		// notify | off | paper. None of them executes a trade.
		mode: varchar('mode', { length: 16 }).notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.followerId, table.traderUserId] }),
		index('ix_social_follow_preferences_follow_id').on(table.followId),
	],
)

export const socialTokenFollows = pgTable(
	'social_token_follows',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		chain: varchar('chain', { length: 50 }).notNull(),
		token: varchar('token', { length: 64 }).notNull(),
		tokenKey: varchar('token_key', { length: 128 }).notNull(),
		mode: varchar('mode', { length: 16 }).notNull(),
		minTraders: integer('min_traders'),
		// NULL means no alerts for single trades.
		minUsd: doublePrecision('min_usd'),
		createdAt: timestamp('created_at').notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(table) => [
		unique('uq_social_token_follows').on(table.userId, table.tokenKey),
		index('ix_social_token_follows_token_key').on(table.tokenKey),
	],
)

// No row means in-app alerts only.
export const socialNotificationSettings = pgTable('social_notification_settings', {
	userId: integer('user_id')
		.primaryKey()
		.references(() => users.id),
	channels: varchar('channels', { length: 64 }).notNull(),
	quietStart: integer('quiet_start'),
	quietEnd: integer('quiet_end'),
	timeZone: varchar('time_zone', { length: 64 }).notNull(),
	hourlyCap: integer('hourly_cap').notNull(),
	overCap: varchar('over_cap', { length: 8 }).notNull(),
	updatedAt: timestamp('updated_at').notNull(),
})

export const socialNotifications = pgTable(
	'social_notifications',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		notificationId: varchar('notification_id', { length: 36 }).notNull().unique(),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		kind: varchar('kind', { length: 16 }).notNull(),
		rootId: varchar('root_id', { length: 36 }).notNull(),
		reason: varchar('reason', { length: 16 }).notNull(),
		state: varchar('state', { length: 16 }).notNull(),
		suppressedReason: varchar('suppressed_reason', { length: 32 }),
		leaseToken: varchar('lease_token', { length: 36 }),
		leaseUntil: timestamp('lease_until'),
		nextAttemptAt: timestamp('next_attempt_at').notNull(),
		digestId: varchar('digest_id', { length: 36 }),
		channel: varchar('channel', { length: 16 }),
		publishedAt: timestamp('published_at').notNull(),
		sentAt: timestamp('sent_at'),
		latencyMs: integer('latency_ms'),
		createdAt: timestamp('created_at').notNull(),
		readAt: timestamp('read_at'),
	},
	(table) => [
		// One notification per person and trade, whatever matched it.
		unique('uq_social_notifications_root').on(table.userId, table.rootId),
		index('ix_social_notifications_inbox').on(table.userId, table.id),
		index('ix_social_notifications_queue').on(table.state, table.nextAttemptAt),
		index('ix_social_notifications_created_at').on(table.createdAt),
		index('ix_social_notifications_digest_id').on(table.digestId),
	],
)

export const socialNotificationAttempts = pgTable(
	'social_notification_attempts',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		notificationId: bigint('notification_id', { mode: 'number' })
			.notNull()
			.references(() => socialNotifications.id),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		channel: varchar('channel', { length: 16 }).notNull(),
		state: varchar('state', { length: 16 }).notNull(),
		retryable: boolean('retryable').notNull(),
		errorCode: varchar('error_code', { length: 40 }),
		startedAt: timestamp('started_at').notNull(),
		finishedAt: timestamp('finished_at'),
	},
	(table) => [
		index('ix_social_notification_attempts_notification_id').on(table.notificationId),
		index('ix_social_notification_attempts_user').on(table.userId, table.startedAt),
		index('ix_social_notification_attempts_started_at').on(table.startedAt),
	],
)

export const socialNotificationCursors = pgTable('social_notification_cursors', {
	name: varchar('name', { length: 32 }).primaryKey(),
	lastEventId: bigint('last_event_id', { mode: 'number' }).notNull(),
	updatedAt: timestamp('updated_at').notNull(),
})
