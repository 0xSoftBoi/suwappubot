/**
 * Bank web sessions (security round): one row per signed-in browser, id = the token's jti. Mirrors
 * database/bank_ddl/web_sessions.py and drizzle/0054_bank_web_sessions.sql. A web request is authenticated only while its row is live.
 */
import { index, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core'

export const bankWebSessions = pgTable(
	'bank_web_sessions',
	{
		id: text('id').primaryKey(),
		ownerId: varchar('owner_id', { length: 64 }).notNull(),
		createdAt: timestamp('created_at').defaultNow().notNull(),
		expiresAt: timestamp('expires_at').notNull(),
		lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
		revokedAt: timestamp('revoked_at'),
		ua: varchar('ua', { length: 400 }),
		ipMasked: varchar('ip_masked', { length: 64 }),
		loginApprovalId: text('login_approval_id'),
	},
	(t) => ({ ownerIdx: index('ix_bank_web_sessions_owner').on(t.ownerId, t.revokedAt, t.expiresAt) }),
)

export type BankWebSession = typeof bankWebSessions.$inferSelect
