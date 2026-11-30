/**
 * Bank web approvals (WP-B): a browser session's money action (kind 'action') or browser sign-in (kind 'login') that must be
 * approved in Telegram. Mirrors database/bank_ddl/web_approvals.py and drizzle/0052_bank_web_approvals.sql (idempotent).
 * `body` is stored as plain jsonb (no secrets beyond what the user typed; there is no general bank encryption-at-rest helper).
 */
import { index, jsonb, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core'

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
		/** Login only: 6-char human code shown in the browser and the Mini App; sha256 of the browser-binding cookie secret. */
		code: varchar('code', { length: 8 }),
		bindingHash: varchar('binding_hash', { length: 64 }),
		expiresAt: timestamp('expires_at').notNull(),
		decidedAt: timestamp('decided_at'),
		consumedAt: timestamp('consumed_at'),
		requesterIp: varchar('requester_ip', { length: 64 }),
		requesterUa: varchar('requester_ua', { length: 400 }),
		createdAt: timestamp('created_at').defaultNow().notNull(),
	},
	(t) => ({
		ownerIdx: index('ix_bank_web_approvals_owner').on(t.ownerType, t.ownerId, t.status),
		expiresIdx: index('ix_bank_web_approvals_expires').on(t.status, t.expiresAt),
	}),
)

export type BankWebApproval = typeof bankWebApprovals.$inferSelect
