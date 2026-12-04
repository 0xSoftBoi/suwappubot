/**
 * Bank web sessions (security round): one row per signed-in browser, id = the token's jti. Mirrors
 * database/bank_ddl/web_sessions.py and drizzle/0054_bank_web_sessions.sql. A web request is authenticated only while its row is live.
 */
import { index, integer, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core'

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
		/** 'telegram' (approved in the Mini App) | 'wallet' (EIP-4361 sign-in; the wallet is fixed for the session). */
		authMethod: varchar('auth_method', { length: 12 }).$type<'telegram' | 'wallet'>().notNull().default('telegram'),
		walletAddress: varchar('wallet_address', { length: 42 }),
		walletChainId: integer('wallet_chain_id'),
	},
	(t) => ({ ownerIdx: index('ix_bank_web_sessions_owner').on(t.ownerId, t.revokedAt, t.expiresAt) }),
)

export type BankWebSession = typeof bankWebSessions.$inferSelect

/** Single-use EIP-4361 sign-in nonces (mirrors database/bank_ddl/wallet_login.py, drizzle/0056). Only a hash of the issued message is stored. */
export const bankWalletLoginNonces = pgTable(
	'bank_wallet_login_nonces',
	{
		nonce: varchar('nonce', { length: 64 }).primaryKey(),
		/** lower-case 0x address */
		address: varchar('address', { length: 42 }).notNull(),
		chainId: integer('chain_id').notNull(),
		messageHash: varchar('message_hash', { length: 64 }).notNull(),
		expiresAt: timestamp('expires_at').notNull(),
		consumedAt: timestamp('consumed_at'),
		ipMasked: varchar('ip_masked', { length: 64 }),
		/** sha256 of the browser-binding secret set as an HttpOnly cookie at /challenge (drizzle 0058). */
		bindingHash: varchar('binding_hash', { length: 64 }),
		createdAt: timestamp('created_at').defaultNow().notNull(),
	},
	(t) => ({ addrIdx: index('ix_bank_wallet_login_nonces_address').on(t.address, t.consumedAt, t.expiresAt) }),
)
