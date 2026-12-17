import { sql } from 'drizzle-orm'
import { boolean, index, integer, numeric, pgTable, real, serial, text, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core'
import { users } from './users'

export const swapTransactions = pgTable('swap_transactions', {
	id: serial('id').primaryKey(),
	// Originating surface (additive/nullable; column added by Python runtime migration).
	surface: varchar('surface', { length: 20 }),
	userId: integer('user_id')
		.notNull()
		.references(() => users.id),

	// Source details
	fromChain: varchar('from_chain', { length: 50 }).notNull(),
	fromToken: varchar('from_token', { length: 64 }).notNull(),
	fromAmount: varchar('from_amount', { length: 78 }).notNull(),
	fromAmountUsd: real('from_amount_usd'),

	// Destination details
	toChain: varchar('to_chain', { length: 50 }).notNull(),
	toToken: varchar('to_token', { length: 64 }).notNull(),
	toAmount: varchar('to_amount', { length: 78 }),
	toAmountUsd: real('to_amount_usd'),
	// Realized (post-fill) output. Every other amount here is the quote's
	// projection, written before broadcast; these record what actually settled.
	// NULL means "not observed" — never "received nothing". Do not coalesce.
	realizedToAmount: varchar('realized_to_amount', { length: 78 }),
	realizedToAmountUsd: real('realized_to_amount_usd'),

	// Transaction details
	status: varchar('status', { length: 30 }).default('pending'),
	// tx_hash / bridge_tx_hash / destination_tx_hash hold a MIX of 0x-prefixed and BARE
	// 64-hex spellings (legacy Python writes used HexBytes.hex(), which drops 0x; existing
	// rows are not rewritten). Readers MUST match via txHashVariants() (lib/txHash.ts),
	// never ===/eq(). TRON txids are legitimately bare; Solana sigs are base58.
	txHash: varchar('tx_hash', { length: 255 }),

	// Pre-broadcast EVM identity: the sender and the nonce the swap was about
	// to spend. Written BEFORE send_raw_transaction, so they survive the one
	// failure that loses txHash (RPC timeout / process death between the send
	// and the hash write). (senderAddress, nonce) is what lets tx_poller
	// resolve a hashless row against the chain instead of leaving it for a
	// human. EVM only — NULL on Solana/Tron rows and on every row predating
	// the column, so NULL means "no nonce identity recorded", never nonce 0.
	senderAddress: varchar('sender_address', { length: 64 }),
	nonce: integer('nonce'),

	// The exact transaction the swap was about to broadcast. An EVM hash is
	// keccak256 of the signed payload, so it is settled at SIGNING time — one
	// step before the send that loses it. Recording it there removes what the
	// nonce pair above cannot resolve: a nonce names a slot, so a success at
	// that nonce may be an ERC20 approval whose swap never followed, or a
	// later send that reused the nonce after a lost broadcast. A hash names
	// one transaction, so this is what lets tx_poller conclude COMPLETED —
	// which the nonce path deliberately never does. The nonce columns stay
	// because they prove the opposite half (nonce never consumed => nothing
	// can land) with no explorer. 66 chars = 0x + 64 hex; NULL on non-EVM
	// rows, on rows predating the column, and when recording failed.
	intendedTxHash: varchar('intended_tx_hash', { length: 66 }),

	// WHICH leg intendedTxHash names: 'swap' for the transaction that moves
	// the funds, 'prep' for an allowance reset, approval or permit sent first.
	// Load-bearing, not decoration: a hash says which transaction, not which
	// leg, and executors record on every send — so a process killed during an
	// approval's receipt wait leaves the approval's mined, successful hash
	// here with no swap ever built. Only a 'swap' leg may settle an outcome;
	// 'prep' (and NULL) fall through to the conservative nonce path.
	intendedTxLeg: varchar('intended_tx_leg', { length: 16 }),

	bridgeTxHash: varchar('bridge_tx_hash', { length: 255 }),
	destinationTxHash: varchar('destination_tx_hash', { length: 255 }),

	// Idempotency
	idempotencyKey: varchar('idempotency_key', { length: 128 }),

	// Route info
	routeProvider: varchar('route_provider', { length: 50 }),
	routeData: text('route_data'),

	// Cost-basis / PnL columns (nullable — populated at execution time)
	entryPriceUsd: numeric('entry_price_usd', { precision: 20, scale: 8 }),
	toEntryPriceUsd: numeric('to_entry_price_usd', { precision: 20, scale: 8 }),
	gasCostUsd: numeric('gas_cost_usd', { precision: 20, scale: 8 }),
	feeCostUsd: numeric('fee_cost_usd', { precision: 20, scale: 8 }),

	// Fees
	gasFee: real('gas_fee'),
	bridgeFee: real('bridge_fee'),

	// Execution-savings receipt (written by the Python engine at swap-record
	// time): USD edge of the winning route over the race's runner-up, and
	// which provider that runner-up was. NULL = not measured. Declared here
	// so `bun run db:push` never proposes dropping the live columns.
	priceImprovementUsd: real('price_improvement_usd'),
	runnerUpProvider: varchar('runner_up_provider', { length: 50 }),
	slippage: integer('slippage').default(50),

	// Timing
	createdAt: timestamp('created_at').defaultNow(),
	updatedAt: timestamp('updated_at').defaultNow(),
	completedAt: timestamp('completed_at'),

	// Error handling
	errorMessage: text('error_message'),

	// Agent linkage (nullable -- only set for agent-initiated swaps)
	agentId: integer('agent_id'),
	agentUuid: varchar('agent_uuid', { length: 36 }),
}, (table) => ({
	userIdIdx: index('ix_swap_transactions_user_id').on(table.userId),
	userIdCreatedAtIdx: index('ix_swap_transactions_user_id_created_at').on(table.userId, table.createdAt),
	idempotencyKeyIdx: uniqueIndex('ux_swap_transactions_idempotency_key')
		.on(table.idempotencyKey)
		.where(sql`idempotency_key IS NOT NULL`),
}))

export type SwapTransaction = typeof swapTransactions.$inferSelect
export type NewSwapTransaction = typeof swapTransactions.$inferInsert

/**
 * Every route the aggregator offered for a quote — taken or not.
 *
 * EXECUTION INTELLIGENCE (the counterfactual): the quote path previously kept
 * only the executed route (`swapTransactions.routeData`), discarding the
 * alternatives that were in memory at quote time. Without them there is
 * nothing to evaluate a routing decision against — realized cost has no
 * comparison point.
 *
 * Table is created by python-api `_ensure_schema()`
 * (`_create_swap_route_candidates_table`), which is authoritative for tables
 * both stacks write. Drizzle mirrors it for querying and inserts.
 *
 * CAVEAT: any score computed for a route that was NOT taken is a *modeled*
 * counterfactual — the slippage it would really have realized is unknowable.
 * Fine for ranking providers; never surface it as an observed outcome.
 */
export const swapRouteCandidates = pgTable(
	'swap_route_candidates',
	{
		id: serial('id').primaryKey(),

		// Correlates candidates recorded before any swap row exists.
		quoteId: varchar('quote_id', { length: 128 }).notNull(),
		// Backfilled on execution. NULL = quote was never executed.
		swapId: integer('swap_id'),

		userId: integer('user_id'),
		// Set only for agent-originated quotes — the agent-vs-human split.
		agentId: integer('agent_id'),

		// Trade shape, denormalized so cohort queries need no join.
		fromChain: varchar('from_chain', { length: 50 }).notNull(),
		toChain: varchar('to_chain', { length: 50 }).notNull(),
		fromToken: varchar('from_token', { length: 40 }).notNull(),
		toToken: varchar('to_token', { length: 40 }).notNull(),
		fromAmountUsd: real('from_amount_usd'),

		provider: varchar('provider', { length: 50 }),
		tool: varchar('tool', { length: 80 }),
		quotedToAmount: varchar('quoted_to_amount', { length: 78 }),
		quotedToAmountUsd: real('quoted_to_amount_usd'),
		quotedGasUsd: real('quoted_gas_usd'),
		quotedFeeUsd: real('quoted_fee_usd'),
		quotedDurationS: integer('quoted_duration_s'),

		// Rank as the aggregator returned it (0 = its own best).
		rank: integer('rank'),
		wasSelected: boolean('was_selected').default(false).notNull(),
		routeHash: varchar('route_hash', { length: 64 }),

		createdAt: timestamp('created_at').defaultNow().notNull(),
	},
	(table) => ({
		quoteIdx: index('ix_swap_route_candidates_quote_id').on(table.quoteId),
		swapIdx: index('ix_swap_route_candidates_swap_id').on(table.swapId),
		createdIdx: index('ix_swap_route_candidates_created_at').on(table.createdAt),
	}),
)

export type SwapRouteCandidate = typeof swapRouteCandidates.$inferSelect
export type NewSwapRouteCandidate = typeof swapRouteCandidates.$inferInsert
