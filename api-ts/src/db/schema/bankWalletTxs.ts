/** ERC-20 transfers sent from a wallet session's own wallet (WP-W3). Mirrors database/bank_ddl/wallet_txs.py + drizzle/0057. Non-custodial: the server only records and verifies. */
import { index, integer, pgTable, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core'

export const bankWalletTxs = pgTable(
	'bank_wallet_txs',
	{
		id: varchar('id', { length: 40 }).primaryKey(),
		ownerId: varchar('owner_id', { length: 64 }).notNull(),
		wallet: varchar('wallet', { length: 42 }).notNull(),
		chainId: integer('chain_id').notNull(),
		txHash: varchar('tx_hash', { length: 66 }).notNull(),
		asset: varchar('asset', { length: 16 }).notNull(),
		toAddress: varchar('to_address', { length: 42 }).notNull(),
		amountMinor: varchar('amount_minor', { length: 80 }).notNull(),
		status: varchar('status', { length: 12 }).$type<'pending' | 'confirmed' | 'failed'>().notNull().default('pending'),
		blockNumber: varchar('block_number', { length: 24 }),
		checkedAt: timestamp('checked_at'),
		createdAt: timestamp('created_at').defaultNow().notNull(),
	},
	(t) => ({
		hashIdx: uniqueIndex('ux_bank_wallet_txs_hash').on(t.chainId, t.txHash),
		ownerIdx: index('ix_bank_wallet_txs_owner').on(t.ownerId, t.createdAt),
	}),
)
export type BankWalletTx = typeof bankWalletTxs.$inferSelect
