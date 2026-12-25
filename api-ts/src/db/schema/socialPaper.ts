import { sql } from 'drizzle-orm'
import {
	bigint,
	bigserial,
	boolean,
	index,
	integer,
	json,
	numeric,
	pgTable,
	timestamp,
	unique,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/pg-core'
import { swapTransactions } from './swaps'
import { users } from './users'

// Paper trading from the social feed, and who acted on which card.
//
// Mirror of bot/models/social_paper.py. Python creates and writes these tables;
// keep the two definitions in sync. All of it is private to its owner, and none
// of it authorizes a trade: no quote, build or execute route may read it.
const usd = (name: string) => numeric(name, { precision: 20, scale: 6 })
const units = (name: string) => numeric(name, { precision: 48, scale: 18 })
const price = (name: string) => numeric(name, { precision: 38, scale: 18 })

export const socialPaperAccounts = pgTable(
	'social_paper_accounts',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		number: integer('number').notNull(),
		startingUsd: usd('starting_usd').notNull(),
		cashUsd: usd('cash_usd').notNull(),
		realizedPnlUsd: usd('realized_pnl_usd').notNull(),
		openedAt: timestamp('opened_at').notNull(),
		closedAt: timestamp('closed_at'),
	},
	(table) => [
		unique('uq_social_paper_accounts_number').on(table.userId, table.number),
		uniqueIndex('uq_social_paper_accounts_open').on(table.userId).where(sql`closed_at IS NULL`),
	],
)

export const socialPaperPositions = pgTable(
	'social_paper_positions',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		accountId: bigint('account_id', { mode: 'number' })
			.notNull()
			.references(() => socialPaperAccounts.id),
		chain: varchar('chain', { length: 50 }).notNull(),
		token: varchar('token', { length: 64 }).notNull(),
		tokenKey: varchar('token_key', { length: 128 }).notNull(),
		units: units('units').notNull(),
		costUsd: usd('cost_usd').notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(table) => [unique('uq_social_paper_positions_token').on(table.accountId, table.tokenKey)],
)

const pricedTrade = {
	eventRootId: varchar('event_root_id', { length: 36 }),
	side: varchar('side', { length: 8 }).notNull(),
	chain: varchar('chain', { length: 50 }).notNull(),
	token: varchar('token', { length: 64 }).notNull(),
	tokenKey: varchar('token_key', { length: 128 }).notNull(),
	units: units('units').notNull(),
	cashUsd: usd('cash_usd').notNull(),
	fillPriceUsd: price('fill_price_usd').notNull(),
	marketPriceUsd: price('market_price_usd').notNull(),
	liquidityUsd: usd('liquidity_usd').notNull(),
	priceSource: varchar('price_source', { length: 32 }).notNull(),
	pricedAt: timestamp('priced_at').notNull(),
	feeUsd: usd('fee_usd').notNull(),
	impactUsd: usd('impact_usd').notNull(),
	// NULL means "not known, so not charged", never zero.
	networkFeeUsd: usd('network_fee_usd'),
	costBasis: varchar('cost_basis', { length: 8 }).notNull(),
	quoteSource: varchar('quote_source', { length: 32 }),
	risk: json('risk').notNull(),
}

export const socialPaperPreviews = pgTable(
	'social_paper_previews',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		previewId: varchar('preview_id', { length: 36 }).notNull().unique(),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		accountId: bigint('account_id', { mode: 'number' })
			.notNull()
			.references(() => socialPaperAccounts.id),
		...pricedTrade,
		createdAt: timestamp('created_at').notNull(),
		expiresAt: timestamp('expires_at').notNull(),
	},
	(table) => [index('ix_social_paper_previews_user_created').on(table.userId, table.createdAt)],
)

// Append-only.
export const socialPaperFills = pgTable(
	'social_paper_fills',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		fillId: varchar('fill_id', { length: 36 }).notNull().unique(),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		accountId: bigint('account_id', { mode: 'number' })
			.notNull()
			.references(() => socialPaperAccounts.id),
		idempotencyKey: varchar('idempotency_key', { length: 80 }).notNull(),
		previewId: varchar('preview_id', { length: 36 }).unique(),
		source: varchar('source', { length: 8 }).notNull(),
		...pricedTrade,
		riskAcknowledged: boolean('risk_acknowledged').notNull(),
		realizedPnlUsd: usd('realized_pnl_usd'),
		cashAfterUsd: usd('cash_after_usd').notNull(),
		createdAt: timestamp('created_at').notNull(),
	},
	(table) => [
		unique('uq_social_paper_fills_key').on(table.userId, table.idempotencyKey),
		index('ix_social_paper_fills_account_id').on(table.accountId, table.id),
		index('ix_social_paper_fills_event_root').on(table.eventRootId),
	],
)

// A tap on a card. "matched" means a likely link to a later swap, not proof.
export const socialTradeIntents = pgTable(
	'social_trade_intents',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		intentId: varchar('intent_id', { length: 36 }).notNull().unique(),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		kind: varchar('kind', { length: 8 }).notNull(),
		eventRootId: varchar('event_root_id', { length: 36 }).notNull(),
		chain: varchar('chain', { length: 50 }).notNull(),
		token: varchar('token', { length: 64 }).notNull(),
		tokenAddress: varchar('token_address', { length: 64 }),
		risk: json('risk').notNull(),
		eligible: boolean('eligible').notNull(),
		reasonCode: varchar('reason_code', { length: 32 }),
		status: varchar('status', { length: 8 }).notNull(),
		matchedSwapId: integer('matched_swap_id')
			.unique()
			.references(() => swapTransactions.id),
		paperFillId: varchar('paper_fill_id', { length: 36 }),
		matchedAt: timestamp('matched_at'),
		createdAt: timestamp('created_at').notNull(),
	},
	(table) => [
		index('ix_social_trade_intents_event_root_id').on(table.eventRootId),
		index('ix_social_trade_intents_status_created').on(table.status, table.createdAt),
		index('ix_social_trade_intents_user_created').on(table.userId, table.createdAt),
	],
)
