import {
	bigserial,
	boolean,
	index,
	integer,
	pgTable,
	doublePrecision,
	timestamp,
	unique,
	varchar,
} from 'drizzle-orm/pg-core'
import { swapTransactions } from './swaps'
import { users } from './users'

// Social trading feed: sharing consent and the append-only event stream.
//
// Mirror of bot/models/social_feed.py. Python creates and writes these tables;
// keep the two definitions in sync. api-ts must not write to them: event ids are
// commit-ordered only because every writer takes the publisher's advisory lock.
export const socialPreferences = pgTable('social_preferences', {
	userId: integer('user_id')
		.primaryKey()
		.references(() => users.id),
	shareTrades: boolean('share_trades').notNull(),
	showAmounts: boolean('show_amounts').notNull(),
	publicName: varchar('public_name', { length: 30 }),
	shareEpoch: integer('share_epoch').notNull(),
	shareTradesSince: timestamp('share_trades_since'),
	shareWebTradesSince: timestamp('share_web_trades_since'),
	updatedAt: timestamp('updated_at').notNull(),
})

export const socialTradeEvents = pgTable(
	'social_trade_events',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		eventId: varchar('event_id', { length: 36 }).notNull().unique(),
		idempotencyKey: varchar('idempotency_key', { length: 160 }).notNull().unique(),
		eventType: varchar('event_type', { length: 32 }).notNull(),
		rootId: varchar('root_id', { length: 36 }).notNull(),
		revision: integer('revision').notNull(),
		actorUserId: integer('actor_user_id').references(() => users.id),
		relatedUserId: integer('related_user_id').references(() => users.id),
		shareEpoch: integer('share_epoch'),
		relatedEpoch: integer('related_epoch'),
		sourceSwapId: integer('source_swap_id').references(() => swapTransactions.id),
		side: varchar('side', { length: 8 }),
		token: varchar('token', { length: 64 }),
		chain: varchar('chain', { length: 50 }),
		fromToken: varchar('from_token', { length: 64 }),
		toToken: varchar('to_token', { length: 64 }),
		fromChain: varchar('from_chain', { length: 50 }),
		toChain: varchar('to_chain', { length: 50 }),
		// NULL means "not shared or not known", never zero.
		amountUsd: doublePrecision('amount_usd'),
		receivedUsd: doublePrecision('received_usd'),
		traderCount: integer('trader_count'),
		occurredAt: timestamp('occurred_at').notNull(),
		publishedAt: timestamp('published_at').notNull(),
	},
	(table) => [
		index('ix_social_trade_events_root_id').on(table.rootId),
		index('ix_social_trade_events_source_swap_id').on(table.sourceSwapId),
		index('ix_social_trade_events_published_at').on(table.publishedAt),
		index('ix_social_trade_events_actor_id').on(table.actorUserId, table.id),
		index('ix_social_trade_events_type_occurred').on(table.eventType, table.occurredAt),
		index('ix_social_trade_events_token_occurred').on(table.chain, table.token, table.occurredAt),
	],
)

// Following on the feed. Separate from copy_follows: it never permits a trade.
export const socialFollows = pgTable(
	'social_follows',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		followerId: integer('follower_id')
			.notNull()
			.references(() => users.id),
		traderUserId: integer('trader_user_id')
			.notNull()
			.references(() => users.id),
		createdAt: timestamp('created_at').notNull(),
	},
	(table) => [
		unique('uq_social_follows').on(table.followerId, table.traderUserId),
		index('ix_social_follows_trader_user_id').on(table.traderUserId),
	],
)

// One viewer's mutes and "not interested" marks. Private to that viewer.
export const socialSignals = pgTable(
	'social_signals',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		viewerId: integer('viewer_id')
			.notNull()
			.references(() => users.id),
		kind: varchar('kind', { length: 16 }).notNull(),
		target: varchar('target', { length: 128 }).notNull(),
		label: varchar('label', { length: 80 }),
		createdAt: timestamp('created_at').notNull(),
	},
	(table) => [unique('uq_social_signals_target').on(table.viewerId, table.kind, table.target)],
)
