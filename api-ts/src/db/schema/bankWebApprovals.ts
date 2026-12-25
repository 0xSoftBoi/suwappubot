/**
 * Bank web approvals (WP-B): a browser session's money action (kind 'action') or browser sign-in (kind 'login') that must be
 * approved in Telegram. Mirrors database/bank_ddl/web_approvals.py and drizzle/0053_bank_web_approvals.sql + 0054_bank_web_sessions.sql + 0055_bank_web_approvals_r2.sql (idempotent).
 * `body` is ALWAYS null since the security round (hash + summary only); the column remains for old rows.
 */
import { sql } from 'drizzle-orm'
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core'

export type WebApprovalStatus = 'pending' | 'approved' | 'declined' | 'consumed' | 'expired' | 'cancelled'
export type WebApprovalKind = 'action' | 'login'

export const bankWebApprovals = pgTable(
	'bank_web_approvals',
	{
		id: text('id').primaryKey(),
		/** Null for a login until a Mini App user approves it. */
		ownerType: varchar('owner_type', { length: 24 }),
		ownerId: varchar('owner_id', { length: 64 }),
		kind: varchar('kind', { length: 12 }).$type<WebApprovalKind>().notNull(),
		method: varchar('method', { length: 8 }).notNull(),
		/** Normalised route (mount-relative, e.g. /transfers) and the concrete mount-relative path. */
		route: varchar('route', { length: 200 }).notNull(),
		path: varchar('path', { length: 400 }).notNull(),
		bodyHash: varchar('body_hash', { length: 64 }).notNull(),
		body: jsonb('body').$type<unknown>(),
		idempotencyKey: varchar('idempotency_key', { length: 160 }),
		summary: jsonb('summary').$type<Record<string, unknown>>().notNull().default({}),
		status: varchar('status', { length: 12 }).$type<WebApprovalStatus>().notNull().default('pending'),
		/** LEGACY, no longer written (login stores only `codeHash`). Next column: sha256 of the browser-binding cookie secret. */
		code: varchar('code', { length: 8 }),
		bindingHash: varchar('binding_hash', { length: 64 }),
		/** Login only (round 2): HMAC-SHA256(server key, normalised code). The plaintext `code` column is no longer written. */
		codeHash: varchar('code_hash', { length: 64 }),
		/** Login only (round 2): the Mini App user who opened this sign-in first; any other user gets 404. */
		viewerId: varchar('viewer_id', { length: 64 }),
		/** Login: wrong-code attempts (5 -> dead). */
		codeAttempts: integer('code_attempts').notNull().default(0),
		/** sha256 of the Telegram init data that decided this approval (unique: one init data decides one approval). */
		initDataHash: varchar('init_data_hash', { length: 64 }),
		expiresAt: timestamp('expires_at').notNull(),
		decidedAt: timestamp('decided_at'),
		consumedAt: timestamp('consumed_at'),
		requesterIp: varchar('requester_ip', { length: 64 }),
		requesterUa: varchar('requester_ua', { length: 400 }),
		/** 'telegram' | 'wallet': the kind of web session that CREATED this approval; a wallet-created one is bound to requesterWallet (lower-case). */
		requesterAuthMethod: varchar('requester_auth_method', { length: 12 }),
		requesterWallet: varchar('requester_wallet', { length: 42 }),
		/** Session chain of the creating wallet session (drizzle 0058); contract-proof sessions may only decide on the same chain. */
		requesterWalletChainId: integer('requester_wallet_chain_id'),
		createdAt: timestamp('created_at').defaultNow().notNull(),
	},
	(t) => ({
		ownerIdx: index('ix_bank_web_approvals_owner').on(t.ownerType, t.ownerId, t.status),
		expiresIdx: index('ix_bank_web_approvals_expires').on(t.status, t.expiresAt),
		createdIdx: index('ix_bank_web_approvals_created').on(t.ownerType, t.ownerId, t.createdAt),
		initDataIdx: uniqueIndex('ux_bank_web_approvals_init_data').on(t.initDataHash).where(sql`${t.initDataHash} is not null`),
	}),
)

export type BankWebApproval = typeof bankWebApprovals.$inferSelect
