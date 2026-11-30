import { sql } from 'drizzle-orm'
import {
	index,
	integer,
	pgTable,
	serial,
	text,
	timestamp,
	uniqueIndex,
	varchar,
} from 'drizzle-orm/pg-core'

// On-chain session-key delegation for an agent wallet. Mirrors
// bot/models/agent_session_delegation.py (shared DB, ADR 0003). No cross-ORM FKs.
export const agentSessionDelegations = pgTable('agent_session_delegations', {
	id: serial('id').primaryKey(),
	agentId: integer('agent_id').notNull(),
	chainId: integer('chain_id').notNull(),
	ownerAddress: varchar('owner_address', { length: 64 }).notNull(),
	sessionWalletId: integer('session_wallet_id').notNull(),
	sessionAddress: varchar('session_address', { length: 64 }).notNull(),
	delegatorImpl: varchar('delegator_impl', { length: 64 }).notNull(),
	swapDelegation: text('swap_delegation').notNull(),
	gasDelegation: text('gas_delegation'),
	perTxCapWei: varchar('per_tx_cap_wei', { length: 78 }).notNull(),
	dailyCapWei: varchar('daily_cap_wei', { length: 78 }).notNull(),
	periodStart: timestamp('period_start').notNull(),
	// pending | active | revoked | failed
	status: varchar('status', { length: 20 }).notNull().default('pending'),
	setupTxHash: varchar('setup_tx_hash', { length: 255 }),
	revokeTxHash: varchar('revoke_tx_hash', { length: 255 }),
	createdAt: timestamp('created_at').notNull().defaultNow(),
	updatedAt: timestamp('updated_at').notNull().defaultNow(),
	revokedAt: timestamp('revoked_at'),
}, (table) => ({
	agentChainIdx: index('ix_agent_session_delegations_agent_chain').on(table.agentId, table.chainId),
	activeUniq: uniqueIndex('uq_agent_session_delegations_active')
		.on(table.agentId, table.chainId)
		.where(sql`status IN ('active', 'pending')`),
}))

export type AgentSessionDelegation = typeof agentSessionDelegations.$inferSelect
export type NewAgentSessionDelegation = typeof agentSessionDelegations.$inferInsert
