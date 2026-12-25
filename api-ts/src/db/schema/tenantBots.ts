/**
 * Tenant bots: Telegram bots that an organisation creates and Suwappu hosts.
 *
 * One row in `tenant_bots` is one bot: its BotFather token, webhook secret,
 * branding and enabled skills. A new bot is an INSERT plus a `setWebhook` call.
 *
 * The token is stored only as AES-256-GCM ciphertext (key from
 * TENANT_BOT_ENC_KEY). `bot_token_hash` exists so the same token cannot be
 * registered twice; it is never an auth check.
 *
 * Status and kind are VARCHARs, not Postgres enums, because database/db.py
 * creates these tables too and whichever service boots first wins.
 */
import {
	bigint,
	boolean,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	unique,
	uuid,
	varchar,
} from 'drizzle-orm/pg-core'
import { organizations } from './organizations'
import { users } from './users'

/** draft: no token yet. paused: webhook removed on purpose, config intact. */
export type TenantBotStatus = 'draft' | 'live' | 'paused'

export interface TenantBotBranding {
	displayName: string
	tagline?: string | undefined
	/** Emoji or short mark in front of the bot's replies. */
	mark?: string | undefined
	/** Last line of every message this bot sends. */
	footer?: string | undefined
	/** Community links shown by /start. */
	links?: { label: string; url: string }[] | undefined
}

export interface TenantBotSkill {
	key: string
	enabled: boolean
}

export const tenantBots = pgTable(
	'tenant_bots',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		organizationId: uuid('organization_id')
			.references(() => organizations.id, { onDelete: 'cascade' })
			.notNull(),
		createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
		name: varchar('name', { length: 120 }).notNull(),
		/** What the operator typed when they described the bot. */
		brief: text('brief'),

		// Telegram identity, read from getMe when the token is attached.
		telegramBotId: bigint('telegram_bot_id', { mode: 'number' }),
		telegramUsername: varchar('telegram_username', { length: 64 }),

		botTokenCiphertext: text('bot_token_ciphertext'),
		botTokenNonce: varchar('bot_token_nonce', { length: 64 }),
		botTokenHash: varchar('bot_token_hash', { length: 64 }),
		/** Telegram sends this back in X-Telegram-Bot-Api-Secret-Token. */
		webhookSecret: varchar('webhook_secret', { length: 64 }),

		status: varchar('status', { length: 20 }).$type<TenantBotStatus>().default('draft').notNull(),
		branding: jsonb('branding').$type<TenantBotBranding>().notNull(),
		skills: jsonb('skills').$type<TenantBotSkill[]>().notNull().default([]),

		tokenChain: varchar('token_chain', { length: 32 }),
		tokenAddress: varchar('token_address', { length: 100 }),
		tokenSymbol: varchar('token_symbol', { length: 32 }),

		messagesHandled: integer('messages_handled').default(0).notNull(),
		lastUpdateAt: timestamp('last_update_at'),
		provisionedAt: timestamp('provisioned_at'),
		createdAt: timestamp('created_at').defaultNow().notNull(),
		updatedAt: timestamp('updated_at').defaultNow().notNull(),
	},
	(t) => ({
		tokenHashUniq: unique('tenant_bots_token_hash_uniq').on(t.botTokenHash),
		orgIdx: index('tenant_bots_org_idx').on(t.organizationId),
	}),
)

/** A scheduled post. `price_post` is the only kind today; nothing here can spend. */
export const tenantBotAutomations = pgTable(
	'tenant_bot_automations',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		botId: uuid('bot_id')
			.references(() => tenantBots.id, { onDelete: 'cascade' })
			.notNull(),
		kind: varchar('kind', { length: 32 }).$type<'price_post'>().notNull(),
		name: varchar('name', { length: 120 }).notNull(),
		enabled: boolean('enabled').default(false).notNull(),
		/** 5-field cron, UTC. */
		cron: varchar('cron', { length: 64 }).notNull(),
		/** Telegram chat id or @channel the post goes to. */
		chatId: varchar('chat_id', { length: 64 }),
		lastRunAt: timestamp('last_run_at'),
		nextRunAt: timestamp('next_run_at'),
		consecutiveFailures: integer('consecutive_failures').default(0).notNull(),
		createdAt: timestamp('created_at').defaultNow().notNull(),
		updatedAt: timestamp('updated_at').defaultNow().notNull(),
	},
	(t) => ({
		botIdx: index('tenant_bot_automations_bot_idx').on(t.botId),
		dueIdx: index('tenant_bot_automations_due_idx').on(t.enabled, t.nextRunAt),
	}),
)

/** One attempt at a scheduled post, including the ones that did not go out. */
export const tenantBotRuns = pgTable(
	'tenant_bot_runs',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		automationId: uuid('automation_id')
			.references(() => tenantBotAutomations.id, { onDelete: 'cascade' })
			.notNull(),
		botId: uuid('bot_id')
			.references(() => tenantBots.id, { onDelete: 'cascade' })
			.notNull(),
		status: varchar('status', { length: 16 }).$type<'posted' | 'failed'>().notNull(),
		reason: text('reason'),
		startedAt: timestamp('started_at').defaultNow().notNull(),
	},
	(t) => ({
		botIdx: index('tenant_bot_runs_bot_idx').on(t.botId, t.startedAt),
	}),
)

export type TenantBot = typeof tenantBots.$inferSelect
export type TenantBotAutomation = typeof tenantBotAutomations.$inferSelect
