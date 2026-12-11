/**
 * WP-W3 non-custodial wallet routes (/bank/app/wallet/*). Wallet sessions only; every route is scoped to the SESSION wallet
 * (bankAuth.walletAddress), never an address from the request. Nothing here signs, broadcasts or moves money.
 */
import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'
import type { Context } from 'hono'
import { getAddress } from 'viem'
import { z } from 'zod'
import { bankAccounts } from '../../db/schema/bank'
import { findAsset } from '../../services/bank/assets'
import { BankPaymentsService } from '../../services/bank/BankPaymentsService'
import { bankDb } from '../../services/bank/db'
import { bankErr } from '../../services/bank/errors'
import { ownerRateLimit } from '../../services/bank/ownerRateLimit'
import { assetForChain, buildUnsignedTransfer, parseAmount, recordWalletTx, walletActivity, walletBalances } from '../../services/bank/walletBank'
import { formatZodErrors } from '../validators'
import { readJson } from './core'
import type { BankRouteApp, BankRouteDeps } from './index'

const Addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/)
const Minor = z.string().regex(/^[1-9]\d{0,37}$/)
const TransferSchema = z.strictObject({ chainId: z.number().int().positive(), asset: z.string().min(1).max(16), to: Addr, amountMinor: Minor })
const RecordSchema = z.strictObject({ chainId: z.number().int().positive(), txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) })
const InvoicePaySchema = z.strictObject({ slug: z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/) })
const DepositSchema = z.strictObject({ accountId: z.string().min(1).max(64), amountMinor: Minor })

export function register(app: BankRouteApp, deps: BankRouteDeps): void {
	if (deps.audience !== 'webapp') return // agents never use the wallet-session surface
	const { resolveOwner, run } = deps

	/** Session wallet or 403. Telegram web sessions and the Mini App never reach the handlers' logic. */
	const walletCtx = async (c: Context) => {
		const ba = c.get('bankAuth')
		if (ba?.source !== 'web' || ba.authMethod !== 'wallet' || !ba.walletAddress || !ba.walletChainId)
			throw bankErr('WALLET_SESSION_REQUIRED', 'Wallet routes are available to wallet sign-ins only')
		const owner = await resolveOwner(c)
		ownerRateLimit('wallet', owner, 60)
		return { owner, wallet: getAddress(ba.walletAddress), chainId: ba.walletChainId }
	}
	const guarded = <A>(c: Context, f: () => Promise<Effect.Effect<A, any, any>>) =>
		run(c, Effect.flatMap(Effect.tryPromise({ try: f, catch: (e) => (e as { _tag?: string })._tag === 'BankError' ? e : bankErr('VALIDATION', 'Bad request') }), (e) => e) as Effect.Effect<A, any, any>)
	const bad = (c: Context, fields: Record<string, string>) => c.json({ error: 'Validation Error', error_code: 'VALIDATION_ERROR', fields }, 400)

	app.get('/wallet/me', (c) => guarded(c, async () => {
		const w = await walletCtx(c)
		return Effect.succeed({ walletAddress: w.wallet, chainId: w.chainId, label: 'your connected wallet' as const, suggestedRecipient: { kind: 'address' as const, address: w.wallet, label: 'your connected wallet' as const } })
	}))

	app.get('/wallet/balances', (c) => guarded(c, async () => walletBalances((await walletCtx(c)).wallet)))

	app.get('/wallet/activity', (c) => guarded(c, async () => {
		const w = await walletCtx(c)
		const lim = Number(c.req.query('limit') ?? 20)
		if (!Number.isInteger(lim) || lim < 1 || lim > 50) throw bankErr('VALIDATION', 'limit must be 1..50')
		return walletActivity({ owner: w.owner, cursor: c.req.query('cursor') || undefined, limit: lim })
	}))

	app.post('/wallet/tx/transfer', async (c) => {
		const p = TransferSchema.safeParse(await readJson(c))
		return guarded(c, async () => {
			const w = await walletCtx(c)
			if (!p.success) throw bankErr('VALIDATION', Object.values(formatZodErrors(p.error)).join('; '))
			return buildUnsignedTransfer({ wallet: w.wallet, owner: w.owner, asset: assetForChain(p.data.chainId, p.data.asset), to: p.data.to, amountMinor: parseAmount(p.data.amountMinor) })
		})
	})

	app.post('/wallet/tx/record', async (c) => {
		const p = RecordSchema.safeParse(await readJson(c))
		return guarded(c, async () => {
			const w = await walletCtx(c)
			if (!p.success) throw bankErr('VALIDATION', Object.values(formatZodErrors(p.error)).join('; '))
			return Effect.map(recordWalletTx({ owner: w.owner, wallet: w.wallet, chainId: p.data.chainId, txHash: p.data.txHash }), (r) => ({ success: true as const, ...r }))
		})
	})

	// Invoice: EXACT tagged amount + pay-to from getPublicInvoice. The on-chain matcher keys on (pay-to, token, amount incl. tag): see status doc.
	app.post('/wallet/tx/invoice-pay', async (c) => {
		const p = InvoicePaySchema.safeParse(await readJson(c))
		return guarded(c, async () => {
			const w = await walletCtx(c)
			if (!p.success) throw bankErr('VALIDATION', 'slug required')
			const { slug } = p.data
			return Effect.gen(function* () {
				const inv = yield* (yield* BankPaymentsService).getPublicInvoice(slug)
				const pr = inv.paymentRequest
				if (inv.walletCheckout !== 'available' || !pr || pr.family !== 'evm') return yield* Effect.fail(bankErr('CONFLICT', 'This invoice cannot be paid from a wallet right now'))
				const asset = findAsset(pr.asset, pr.chain)
				if (!asset || asset.family !== 'evm') return yield* Effect.fail(bankErr('ASSET_UNSUPPORTED', 'Invoice asset is not supported for wallet payment'))
				return yield* buildUnsignedTransfer({ wallet: w.wallet, owner: w.owner, asset, to: pr.payTo, amountMinor: BigInt(pr.payAmountMinor), extra: { invoice: { slug, payTo: getAddress(pr.payTo) } } })
			}) as Effect.Effect<unknown, any, any>
		})
	})

	// Deposit to the user's OWN Suwappu account. Asset/chain/address come from the ACCOUNT row, never the request.
	app.post('/wallet/tx/deposit', async (c) => {
		const p = DepositSchema.safeParse(await readJson(c))
		return guarded(c, async () => {
			const w = await walletCtx(c)
			if (!p.success) throw bankErr('VALIDATION', Object.values(formatZodErrors(p.error)).join('; '))
			return Effect.gen(function* () {
				const acct = yield* bankDb(async (db) => (await db.select().from(bankAccounts).where(and(eq(bankAccounts.id, p.data.accountId), eq(bankAccounts.ownerType, w.owner.ownerType), eq(bankAccounts.ownerId, w.owner.ownerId))).limit(1))[0])
				if (!acct || acct.status !== 'active' || !acct.address) return yield* Effect.fail(bankErr('NOT_FOUND', 'Account not found'))
				const asset = findAsset(acct.asset, acct.chain)
				if (!asset || asset.family !== 'evm') return yield* Effect.fail(bankErr('ASSET_UNSUPPORTED', 'Account is not an EVM account'))
				return yield* buildUnsignedTransfer({ wallet: w.wallet, owner: w.owner, asset, to: acct.address, amountMinor: parseAmount(p.data.amountMinor), extra: { account: { id: acct.id, label: acct.label ?? null } } })
			}) as Effect.Effect<unknown, any, any>
		})
	})
	void bad
}
