/**
 * Total wallet value over time, behind the terminal's portfolio chart
 * (GET /webapp/portfolio/history).
 *
 * Table owned by the Python service: created by its startup migration and
 * written only by bot/services/portfolio_snapshotter.py. Mirrored here for
 * type-safe reads. Do NOT run `db:generate` / `db:push` from this def.
 */

import { doublePrecision, index, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core'
import { users } from './users'

export const portfolioValueSnapshots = pgTable(
	'portfolio_value_snapshots',
	{
		id: serial('id').primaryKey(),
		userId: integer('user_id')
			.notNull()
			.references(() => users.id),
		totalUsd: doublePrecision('total_usd').notNull(),
		// Comma-separated chains that held value at capturedAt.
		chains: text('chains').notNull(),
		capturedAt: timestamp('captured_at').notNull(),
	},
	(table) => [index('ix_portfolio_value_snapshots_user_captured').on(table.userId, table.capturedAt)],
)

export type PortfolioValueSnapshot = typeof portfolioValueSnapshots.$inferSelect
