/**
 * BankRemittanceService (M4) — send to a user / address / claim link / local payout.
 *
 * MONEY-PATH. Rules:
 * - Funds are always moved through BankTransferService (never signed here).
 * - Claim links reserve funds in a sender-owned `escrow` account (ledger-only move: same custody wallet).
 *   Token = 24 random bytes (base64url); only its SHA-256 is stored. Single-use is enforced by an atomic
 *   status compare-and-swap (awaiting_claim -> pending) so concurrent claims cannot both win.
 * - Expiry / cancel refund escrow -> the sender's source account (CAS awaiting_claim -> pending first).
 * - Every remittance row is the recipient's financial-identity record read by M3 (credit score).
 * - Cash-out ("sandwich") = claim into the recipient's own account, then BankRampService.offramp from it.
 */
import { createHash, randomBytes } from 'node:crypto'
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import { Context, Effect, Layer } from 'effect'
import { getAddress, isAddress } from 'viem'
import { EnvService } from '../../config/EnvService'
import { type BankRemittance, bankAccounts, hotWallets, bankRemittances, bankTransfers, bankRampTransfers, users, wallets } from '../../db'
import type { DrizzleService } from '../../db'
import { logger } from '../../lib/logger'
import { BankEarnService } from './BankEarnService'
import { BankLedgerService } from './BankLedgerService'
import { BankRampService, type QuoteInput } from './BankRampService'
import { type BankDeps, BankTransferService } from './BankTransferService'
import { findAsset } from './assets'
import { type BankOwner, bankDb, newId } from './db'
import { type BankError, bankErr } from './errors'
import { chainOkForProof, isBankEvmChain } from './walletAuth'

/** Wallet-bound claim links default to Base when the creator does not name the recipient wallet's network. */
const DEFAULT_CLAIM_CHAIN_ID = 8453
import { assertSpendable, systemDebit } from './systemDebit'
import { nextAttemptKey } from './paymentsCommon'
import { RAIL_INFO, type Rail } from './ramps/rails'

type Deps = BankDeps | BankTransferService | BankRampService | EnvService | BankEarnService
type Fx<A> = Effect.Effect<A, BankError, Deps>

export type Recipient =
	/** boundUserId: SERVER-SET only (web approval binding), never read from a client body. The send pays exactly this user id; a recipient that now resolves elsewhere fails APPROVAL_CHANGED. */
	| { kind: 'user'; telegramId?: number | undefined; username?: string | undefined; boundUserId?: number | undefined }
	| { kind: 'address'; address: string }
	/** telegramId/username (optional): bind the claim link to that identity; omitted = open bearer link. */
	| { kind: 'claim'; label?: string | undefined; telegramId?: number | undefined; username?: string | undefined }
	/** Claim link bound to an EVM wallet address (checksum or lowercase; normalised + stored lowercase). Redeemable ONLY by a bank session signed in with that wallet. */
	/** chainId: the network the recipient wallet is on (default Base 8453). Contract-proof (ERC-1271/6492) sessions may only claim on this chain; EOA proofs claim on any chain. */
	| { kind: 'wallet'; address: string; chainId?: number | undefined }
	| { kind: 'payout'; rail: Rail; externalAccountId: string }

export interface SendInput {
	idempotencyKey: string
	fromAccountId: string
	amountMinor: string
	recipient: Recipient
	memo?: string | undefined
	/** Recipient's new account gets autoEarn=true metadata (M2 sweeps read it). */
	autoEarn?: boolean | undefined
}

export interface ClaimInput {
	token: string
	/** Existing account of the claimer to credit; default: their checking account for the asset/chain (opened if absent). */
	accountId?: string | undefined
	choice: 'keep' | 'cashout'
	externalAccountId?: string | undefined
	/** Identity proven by THIS request's Telegram-signed init data (webapp) or `{ via: 'agent' }` (API key). Username-bound links are checked against it, never the cache. */
	live: ClaimViewer
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const KEY_OK = /^[A-Za-z0-9_.:-]{8,128}$/
const POS_INT = /^[1-9][0-9]{0,77}$/

export interface BankRemittanceServiceInterface {
	readonly quote: (owner: BankOwner, i: { fromAccountId: string; amountMinor: string; rail?: Rail | undefined; currency?: string | undefined; recipientKind?: 'user' | 'address' | 'claim' | 'payout' | undefined }) => Fx<Record<string, unknown>>
	readonly send: (owner: BankOwner, i: SendInput) => Fx<{ remittance: BankRemittance; boundRecipient?: BoundRecipient; claimToken?: string; claimLink?: string; claimPath?: string; quote?: unknown }>
	readonly claimPreview: (token: string, viewer?: { owner?: BankOwner | undefined; live: ClaimViewer }) => Fx<Record<string, unknown>>
	readonly claim: (claimer: BankOwner, i: ClaimInput) => Fx<{ remittance: BankRemittance; cashout?: { rampTransferId?: string; error?: string } }>
	readonly cancel: (owner: BankOwner, id: string) => Fx<BankRemittance>
	readonly list: (owner: BankOwner, limit?: number) => Fx<{ sent: BankRemittance[]; received: BankRemittance[] }>
	readonly get: (owner: BankOwner, id: string) => Fx<BankRemittance>
	readonly identity: (owner: BankOwner) => Fx<Record<string, unknown>>
	readonly corridorStats: () => Fx<Array<Record<string, unknown>>>
	readonly runJob: () => Fx<{ refunded: number; refreshed: number; rampsSettled: number }>
}

export class BankRemittanceService extends Context.Tag('BankRemittanceService')<BankRemittanceService, BankRemittanceServiceInterface>() {}

const loadRem = (id: string) =>
	bankDb(async (db) => {
		const [r] = await db.select().from(bankRemittances).where(eq(bankRemittances.id, id)).limit(1)
		if (!r) throw bankErr('NOT_FOUND', 'Remittance not found')
		return r
	})

const setRem = (id: string, patch: Partial<typeof bankRemittances.$inferInsert>) =>
	bankDb(async (db) => {
		const [r] = await db.update(bankRemittances).set({ ...patch, updatedAt: new Date() }).where(eq(bankRemittances.id, id)).returning()
		return r as BankRemittance
	})

/** Atomic status compare-and-swap. Returns the row if this caller won. */
const cas = (where: ReturnType<typeof and>, to: BankRemittance['status']) =>
	bankDb(async (db) => {
		const [r] = await db.update(bankRemittances).set({ status: to, updatedAt: new Date() }).where(where).returning()
		return r ?? null
	})

const resolveUser = (rec: { telegramId?: number | undefined; username?: string | undefined }) =>
	bankDb(async (db) => {
		if (rec.telegramId == null && !rec.username) throw bankErr('VALIDATION', 'recipient needs telegramId or username')
		const cond = rec.telegramId != null ? eq(users.telegramId, rec.telegramId) : sql`lower(${users.username}) = ${rec.username!.replace(/^@/, '').toLowerCase()}`
		const rows = await db.select({ id: users.id }).from(users).where(cond).limit(2)
		if (rows.length === 0) throw bankErr('NOT_FOUND', 'Recipient is not a Suwappu user; send a claim link instead (recipient.kind="claim")')
		if (rows.length > 1) throw bankErr('CONFLICT', 'Ambiguous recipient; use telegramId')
		return rows[0]!.id
	})

/** Records the autoEarn choice through Earn's real settings call (honours interest-free mode and the default keep-floor). Never fails the remittance. */
const enrolAutoEarn = (accountId: string, owner: BankOwner, autoEarn: boolean): Fx<{ id: string }> =>
	autoEarn
		? Effect.flatMap(BankEarnService, (earn) => earn.setSettings({ owner, accountId, enabled: true })).pipe(
				Effect.catchAll((e) => {
					logger.warn({ accountId, err: e.message }, '[bank-remittance] autoEarn enrolment not applied')
					// transient failure: leave the choice for Earn's sweep job to enrol (it reads the flag); policy blocks are final
					return e.code === 'POLICY_BLOCKED'
						? Effect.void
						: bankDb((db) => db.execute(sql`update bank_accounts set metadata = metadata || '{"autoEarn": true}'::jsonb where id = ${accountId}`)).pipe(Effect.ignore)
				}),
				Effect.as({ id: accountId }),
			)
		: Effect.succeed({ id: accountId })

/** Recipient's checking account for asset/chain, opened if absent. */
const ensureAccount = (owner: BankOwner, asset: string, chain: string, autoEarn: boolean): Fx<{ id: string }> =>
	Effect.gen(function* () {
		const ledger = yield* BankLedgerService
		const existing = (yield* ledger.getAccounts(owner)).find((a) => a.kind === 'checking' && a.asset === asset && a.chain === chain && a.status === 'active' && !a.label)
		if (existing) return yield* enrolAutoEarn(existing.id, owner, autoEarn)
		// MONEY-PATH: openAccount requires a resolved custody wallet; a first-time recipient had none, so claim/send-to-user failed.
		const wallet = yield* ledger.resolveCustodyWallet(owner, chain === 'solana' ? 'solana' : 'evm')
		const opened = yield* ledger.openAccount({ owner, kind: 'checking', asset, chain, wallet })
		return yield* enrolAutoEarn(opened.id, owner, autoEarn)
	})

const claimBase = (env: EnvService['Type']) => (env.BANK_CLAIM_BASE_URL ? env.BANK_CLAIM_BASE_URL.replace(/\/$/, '') : null)
// BANK_CLAIM_BASE_URL may be a template containing `{token}` (e.g. a Telegram deep link
// `https://t.me/<bot>?start=claim_{token}`); otherwise the link is `<base>/claim/<token>`
// (set the base to `<webapp>/bank` so it lands on the Mini App route /bank/claim/:token).
const claimLinkFor = (base: string, token: string) => (base.includes('{token}') ? base.replace('{token}', encodeURIComponent(token)) : `${base}/claim/${token}`)

export const BankRemittanceServiceLive = Layer.sync(BankRemittanceService, () => impl)

/** Single source of the claim-link TTL: used by quote (claimExpiresAt) and send (claim_expires_at) so they cannot diverge. */
const claimExpiryFrom = (env: { BANK_REMIT_CLAIM_TTL_HOURS: number }, nowMs = Date.now()): Date => new Date(nowMs + env.BANK_REMIT_CLAIM_TTL_HOURS * 3_600_000)

/**
 * What the transfer executor does about network gas (BankTransferService.advance): same-wallet moves (incl. funding a claim-link escrow, which
 * shares the sender's custody wallet) are ledger-only -> 'none'. Everything else is an on-chain ERC-20/SPL transfer signed by the SENDER's custody
 * wallet; its native gas comes out of that wallet's native balance (not sponsored by Suwappu, not subtracted from the sent amount) -> 'deducted'.
 */
const networkFeePaidFromFor = (kind: 'user' | 'address' | 'claim' | 'payout' | undefined): 'none' | 'wallet_native_balance' => (kind === 'claim' ? 'none' : 'wallet_native_balance')
/** @deprecated-in-favour networkFeePaidFrom ('deducted' wrongly suggests the sent amount shrinks; gas is paid from the wallet's native balance). Kept unchanged for existing clients. */
const networkFeeFor = (kind: 'user' | 'address' | 'claim' | 'payout' | undefined): 'paid_by_suwappu' | 'deducted' | 'none' => (kind === 'claim' ? 'none' : 'deducted')

import { gasNotRequired, gasPreflightForTransfer } from './gasPreflight'

/** Display-hint only: a cached first name is shown on a username-bound link when `users.username_verified_at` is at most this old (days). Never used to bind. */
export const USERNAME_FRESH_DAYS = 7
const USERNAME_FRESH_MS = USERNAME_FRESH_DAYS * 86_400_000
/** Display-only: who a claim link is locked to. No internal ids. */
export interface BoundRecipient { bound: boolean; displayName?: string; displayNameIsHint?: true; handle?: string; basis: 'telegram_id' | 'telegram_username' | 'username_only' | 'wallet_address' }
/** Who is looking, as proven by the request's auth. `username` is from VERIFIED Telegram init data (null = none set); `via:'agent'` has no init data at all. */
export interface ClaimViewer { via: 'telegram' | 'agent' | 'web' | 'wallet'; username?: string | null | undefined; /** via 'wallet': the SESSION wallet (established by a signature from it). */ wallet?: string | null | undefined; /** via 'wallet': session chain + proof kind (contract proofs are chain-bound). */ chainId?: number | null | undefined; proof?: 'eoa' | 'contract' | null | undefined }
const normName = (s: string | null | undefined) => (s ?? '').replace(/^@/, '').trim().toLowerCase()
type ClaimFor = { telegramId?: number; username?: string; /** lowercase 0x address */ wallet?: string; /** network the wallet is on; contract-proof sessions must match it */ chainId?: number }
type Eligibility = { ok: true } | { ok: false; reason: 'not_bound_to_you' | 'username_required' | 'username_mismatch' | 'telegram_required' | 'wallet_required' | 'wallet_mismatch'; code: 'FORBIDDEN' | 'CLAIM_USERNAME_REQUIRED' | 'CLAIM_USERNAME_MISMATCH' | 'CLAIM_TELEGRAM_REQUIRED' | 'CLAIM_WALLET_REQUIRED' | 'CLAIM_WALLET_MISMATCH'; message: string }
/**
 * MONEY-PATH: may `claimer` redeem a link bound to `claimFor`? An immutable telegram id on the link wins (only that id). Username-bound links (new or legacy
 * username-only) are checked against the username inside the VERIFIED init data of this request: never the cached users.username, never a client field.
 */
const claimEligibility = (claimFor: ClaimFor | undefined, claimer: BankOwner | undefined, live: ClaimViewer): Fx<Eligibility> =>
	Effect.gen(function* () {
		// A web session (Telegram or wallet) may only redeem a WALLET-bound link addressed to its own wallet; unbound / telegram-bound links stay Telegram-only.
		if ((live.via === 'web' || live.via === 'wallet') && !claimFor?.wallet) return { ok: false, reason: 'telegram_required', code: 'CLAIM_TELEGRAM_REQUIRED', message: 'This link can only be claimed from Telegram' } as const
		if (!claimFor) return { ok: true } as const
		// MONEY-PATH: wallet-bound link. The bank session itself is the proof (it was established by a signature FROM that wallet); Telegram / Mini App / agent / sender never match.
		if (claimFor.wallet) {
			if (live.via !== 'wallet') return { ok: false, reason: 'wallet_required', code: 'CLAIM_WALLET_REQUIRED', message: 'This link is addressed to a wallet and can only be claimed from a session signed in with that wallet' } as const
			if (live.wallet && live.wallet.toLowerCase() === claimFor.wallet && !chainOkForProof(live.proof ?? 'contract', live.chainId ?? undefined, claimFor.chainId ?? DEFAULT_CLAIM_CHAIN_ID))
				return { ok: false, reason: 'wallet_mismatch', code: 'CLAIM_WALLET_MISMATCH', message: 'This link is for that wallet on a different network; sign in with the wallet on the network the link was issued for' } as const
			return live.wallet && live.wallet.toLowerCase() === claimFor.wallet ? ({ ok: true } as const) : ({ ok: false, reason: 'wallet_mismatch', code: 'CLAIM_WALLET_MISMATCH', message: 'This claim link was issued to a different wallet' } as const)
		}
		if (claimFor.telegramId != null) {
			const me = claimer && claimer.ownerType === 'user' && /^\d+$/.test(claimer.ownerId)
				? yield* bankDb(async (db) => (await db.select({ telegramId: users.telegramId }).from(users).where(eq(users.id, Number(claimer.ownerId))).limit(1))[0])
				: undefined
			return me && me.telegramId != null && Number(me.telegramId) === claimFor.telegramId ? ({ ok: true } as const) : ({ ok: false, reason: 'not_bound_to_you', code: 'FORBIDDEN', message: 'This claim link was issued to a different recipient' } as const)
		}
		const want = normName(claimFor.username)
		if (!want) return { ok: false, reason: 'not_bound_to_you', code: 'FORBIDDEN', message: 'This claim link was issued to a different recipient' } as const
		if (live.via !== 'telegram') return { ok: false, reason: 'telegram_required', code: 'CLAIM_TELEGRAM_REQUIRED', message: 'This link is addressed to a Telegram username and can only be claimed from Telegram' } as const
		const have = normName(live.username)
		if (!have) return { ok: false, reason: 'username_required', code: 'CLAIM_USERNAME_REQUIRED', message: 'Set a Telegram username matching the link, then reopen it' } as const
		if (have !== want) return { ok: false, reason: 'username_mismatch', code: 'CLAIM_USERNAME_MISMATCH', message: 'This claim link was issued to a different Telegram username' } as const
		return { ok: true } as const
	})

const impl: BankRemittanceServiceInterface = {
	quote: (owner, i) =>
		Effect.gen(function* () {
			const ledger = yield* BankLedgerService
			const acct = yield* ledger.getAccount(owner, i.fromAccountId)
			{ const sysErr = assertSpendable(acct); if (sysErr) return yield* Effect.fail(sysErr) } // MONEY-PATH
			if (!POS_INT.test(i.amountMinor)) return yield* Effect.fail(bankErr('VALIDATION', 'amountMinor must be a positive integer string'))
			const env = yield* EnvService
			// MONEY-PATH-adjacent but READ-ONLY: RPC reads only; never throws (failures -> sufficient:null + reason). Claim funding is ledger-only (same custody wallet).
			const gas = i.recipientKind === 'claim'
				? gasNotRequired(acct.chain, 'same_wallet_ledger_only')
				: yield* Effect.promise(() => gasPreflightForTransfer({ chain: acct.chain, assetSymbol: acct.asset, from: acct.address, amountMinor: i.amountMinor }))
			const truth = { feeAsset: acct.asset, networkFee: networkFeeFor(i.recipientKind), networkFeePaidFrom: networkFeePaidFromFor(i.recipientKind), gas, ...(i.recipientKind === 'claim' ? { claimExpiresAt: claimExpiryFrom(env).toISOString() } : {}) }
			if (!i.rail) return { sendAmountMinor: i.amountMinor, receiveAmountMinor: i.amountMinor, feeMinor: '0', feePayer: 'none' as const, rate: '1', asset: acct.asset, currency: acct.currency, route: ['internal'], eta: 'immediate', ...truth }
			const ramp = yield* BankRampService
			const r = yield* ramp.quote({ direction: 'offramp', rail: i.rail, asset: acct.asset, amountMinor: i.amountMinor, currency: i.currency } satisfies QuoteInput)
			const info = RAIL_INFO[i.rail]
			return { ...r.best, ...truth, feePayer: r.best.feeMinor && r.best.feeMinor !== '0' ? ('sender' as const) : ('none' as const), allQuotes: r.quotes, failures: r.failures, eta: info.instant ? 'instant rail (minutes once the provider receives funds)' : 'non-instant rail (typically 1-3 business days)', note: r.best.indicative ? 'indicative: provider offers no locked quote' : 'locked until expiresAt' }
		}),

	// MONEY-PATH
	send: (owner, i) =>
		Effect.gen(function* () {
			if (!KEY_OK.test(i.idempotencyKey)) return yield* Effect.fail(bankErr('VALIDATION', 'idempotencyKey must be 8-128 chars of A-Za-z0-9_.:-'))
			if (!POS_INT.test(i.amountMinor)) return yield* Effect.fail(bankErr('VALIDATION', 'amountMinor must be a positive integer string'))
			const env = yield* EnvService
			const ledger = yield* BankLedgerService
			const transfers = yield* BankTransferService
			const from = yield* ledger.getAccount(owner, i.fromAccountId)
			{ const sysErr = assertSpendable(from); if (sysErr) return yield* Effect.fail(sysErr) } // MONEY-PATH
			const asset = findAsset(from.asset, from.chain)
			if (!asset) return yield* Effect.fail(bankErr('ASSET_UNSUPPORTED', `Unsupported asset ${from.asset} on ${from.chain}`))

			const prior = yield* bankDb(async (db) => {
				const [r] = await db.select().from(bankRemittances).where(and(eq(bankRemittances.senderType, owner.ownerType), eq(bankRemittances.senderId, owner.ownerId), eq(bankRemittances.idempotencyKey, i.idempotencyKey))).limit(1)
				return r
			})
			if (prior) {
				if (prior.amountMinor !== i.amountMinor || prior.fromAccountId !== i.fromAccountId) return yield* Effect.fail(bankErr('CONFLICT', 'idempotencyKey reused with different terms'))
				return { remittance: prior } // claim token is shown once, at creation
			}

			const id = newId('xfer').replace('xfer_', 'rem_')
			const rec = i.recipient
			const token = rec.kind === 'claim' || rec.kind === 'wallet' ? randomBytes(24).toString('base64url') : null
			const expires = token ? claimExpiryFrom(env) : null
			const base = { id, senderType: owner.ownerType, senderId: owner.ownerId, mode: rec.kind === 'user' ? ('internal' as const) : rec.kind === 'address' ? ('address' as const) : rec.kind === 'claim' || rec.kind === 'wallet' ? ('claim' as const) : ('payout' as const), corridor: `${from.currency}->${from.currency}`, sendAsset: from.asset, sendChain: from.chain, sendCurrency: from.currency, amountMinor: i.amountMinor, fromAccountId: from.id, idempotencyKey: i.idempotencyKey, memo: i.memo ?? null, autoEarn: i.autoEarn ? 'true' : 'false', claimTokenHash: token ? sha(token) : null, claimExpiresAt: expires }

			const insert = (extra: Partial<typeof bankRemittances.$inferInsert>) =>
				bankDb(async (db) => {
					const [r] = await db.insert(bankRemittances).values({ ...base, ...extra } as never).onConflictDoNothing().returning()
					if (!r) throw bankErr('CONFLICT', 'Concurrent remittance with the same idempotencyKey')
					return r
				})
			const fail = (reason: string) => (e: BankError) => setRem(id, { status: 'failed', metadata: { failure: reason, error: e.message } }).pipe(Effect.zipRight(Effect.fail(e)))

			if (rec.kind === 'user') {
				let rid = yield* resolveUser(rec)
				// MONEY-PATH: a web approval bound a recipient user id; pay exactly that user. If the name/id now resolves to someone else, nothing executes (approval stays consumed).
				if (rec.boundUserId != null && rid !== rec.boundUserId) return yield* Effect.fail(bankErr('APPROVAL_CHANGED', 'The recipient changed since you approved this; start again and request a new approval'))
				if (rec.boundUserId != null) rid = rec.boundUserId
				const ro: BankOwner = { ownerType: 'user', ownerId: String(rid) }
				if (ro.ownerType === owner.ownerType && ro.ownerId === owner.ownerId) return yield* Effect.fail(bankErr('VALIDATION', 'Cannot send to yourself'))
				yield* insert({ recipientType: 'user', recipientId: ro.ownerId, recipientRef: rec.username ?? String(rec.telegramId) })
				const to = yield* ensureAccount(ro, from.asset, from.chain, !!i.autoEarn).pipe(Effect.tapError(fail('recipient account')))
				const bt = yield* transfers.transfer({ owner, idempotencyKey: `remit:${id}:send`, type: 'remittance', fromAccountId: from.id, toAccountId: to.id, amountMinor: i.amountMinor, ...(i.memo ? { memo: i.memo } : {}), metadata: { remittanceId: id } }).pipe(Effect.tapError(fail('transfer')))
				const r = yield* setRem(id, { toAccountId: to.id, bankTransferId: bt.id, status: bt.status === 'confirmed' ? 'completed' : bt.status === 'failed' ? 'failed' : 'pending', completedAt: bt.status === 'confirmed' ? new Date() : null })
				return { remittance: r }
			}

			if (rec.kind === 'address') {
				yield* insert({ recipientRef: rec.address })
				const bt = yield* transfers.transfer({ owner, idempotencyKey: `remit:${id}:send`, type: 'remittance', fromAccountId: from.id, toExternal: { address: rec.address }, amountMinor: i.amountMinor, ...(i.memo ? { memo: i.memo } : {}), metadata: { remittanceId: id } }).pipe(Effect.tapError(fail('transfer')))
				const r = yield* setRem(id, { bankTransferId: bt.id, status: bt.status === 'confirmed' ? 'completed' : bt.status === 'failed' ? 'failed' : 'pending', completedAt: bt.status === 'confirmed' ? new Date() : null })
				return { remittance: r }
			}

			if (rec.kind === 'claim' || rec.kind === 'wallet') {
				const cr: { label?: string | undefined; telegramId?: number | undefined; username?: string | undefined } = rec.kind === 'claim' ? rec : {}
				// MONEY-PATH: wallet binding. Checksum-normalised (strict: a wrong mixed-case checksum is refused), stored lowercase; never the sender's own wallet.
				let walletBound: string | undefined
				let walletChain: number | undefined
				if (rec.kind === 'wallet') {
					if (!isAddress(rec.address, { strict: true })) return yield* Effect.fail(bankErr('VALIDATION', 'Recipient wallet address is invalid (bad checksum or length)'))
					walletBound = rec.address.toLowerCase()
					walletChain = rec.chainId ?? DEFAULT_CLAIM_CHAIN_ID
					if (!isBankEvmChain(walletChain)) return yield* Effect.fail(bankErr('VALIDATION', 'Unsupported network for a wallet-bound claim link'))
					// MONEY-PATH: never bind to a Suwappu custody wallet / deposit address (custody keys, bank accounts, hot wallets): nobody can "sign in" as those.
					const wb = walletBound
					const custody = yield* bankDb(async (db) => {
						const w = await db.select({ id: wallets.id }).from(wallets).where(and(sql`lower(${wallets.address}) = ${wb}`, or(sql`${wallets.walletProvider} not in ('external','ledger')`, sql`${wallets.encryptedPrivateKey} is not null`, sql`${wallets.turnkeyWalletId} is not null`))).limit(1)
						if (w.length) return true
						const a = await db.select({ id: bankAccounts.id }).from(bankAccounts).where(sql`lower(${bankAccounts.address}) = ${wb}`).limit(1)
						if (a.length) return true
						const h = await db.select({ id: hotWallets.id }).from(hotWallets).where(sql`lower(${hotWallets.address}) = ${wb}`).limit(1)
						return h.length > 0
					})
					if (custody) return yield* Effect.fail(bankErr('VALIDATION', 'A claim link cannot be addressed to a Suwappu custody or deposit address'))
					if (/^\d+$/.test(owner.ownerId) && owner.ownerType === 'user') {
						const mine = yield* bankDb(async (db) => db.select({ id: wallets.id }).from(wallets).where(and(eq(wallets.userId, Number(owner.ownerId)), sql`lower(${wallets.address}) = ${walletBound}`)).limit(1))
						if (mine.length) return yield* Effect.fail(bankErr('VALIDATION', 'A claim link cannot be addressed to your own wallet'))
					}
				}
				// MONEY-PATH: sender named a recipient -> remember it so only that identity can redeem the token.
				// A cached users.username can NEVER prove who holds a username now (released/re-registered names), so an @username is NOT resolved to a telegram id here:
				// the normalised username is stored and checked at claim time against the claimer's own Telegram-signed init data. Only an explicit immutable telegramId binds to an id.
				const uname = cr.username ? cr.username.replace(/^@/, '').trim().toLowerCase() : undefined
				if (cr.username && cr.telegramId == null && (!uname || !/^[a-z0-9_]{3,32}$/.test(uname))) return yield* Effect.fail(bankErr('VALIDATION', 'Recipient username is empty or invalid'))
				const boundId: number | undefined = cr.telegramId
				let display: { displayName?: string; displayNameIsHint?: true; handle?: string } = {}
				if (boundId != null) {
					const [h] = yield* bankDb(async (db) => db.select({ firstName: users.firstName, username: users.username }).from(users).where(eq(users.telegramId, boundId)).limit(1))
					if (h) display = { ...(h.firstName ? { displayName: h.firstName } : {}), ...(h.username ? { handle: `@${h.username}` } : {}) }
				} else if (uname) {
					// Display HINT only (never a binding): exactly one fresh cached row.
					const hit = yield* bankDb(async (db) => db.select({ firstName: users.firstName, verifiedAt: users.usernameVerifiedAt }).from(users).where(sql`lower(${users.username}) = ${uname}`).limit(2))
					const h = hit.length === 1 ? hit[0] : undefined
					display = { handle: `@${uname}`, ...(h?.firstName && h.verifiedAt != null && Date.now() - h.verifiedAt.getTime() <= USERNAME_FRESH_MS ? { displayName: h.firstName, displayNameIsHint: true as const } : {}) }
				}
				const boundRecipient: BoundRecipient = walletBound ? { bound: true, basis: 'wallet_address', handle: getAddress(walletBound) } : boundId != null ? { bound: true, basis: 'telegram_id', ...display } : uname ? { bound: true, basis: 'telegram_username', ...display } : { bound: false, basis: 'username_only' }
				const claimFor: ClaimFor | null = walletBound ? { wallet: walletBound, chainId: walletChain ?? DEFAULT_CLAIM_CHAIN_ID } : boundId != null || uname ? { ...(boundId != null ? { telegramId: boundId } : {}), ...(uname ? { username: uname } : {}) } : null
				yield* insert({ recipientRef: walletBound ? getAddress(walletBound) : cr.label ?? (claimFor ? String(claimFor.telegramId ?? claimFor.username) : null), ...(claimFor ? { metadata: { claimFor } } : {}) })
				// MONEY-PATH: the claim escrow needs a custody wallet like every other account (same as BankEscrowService): reuse the sender's.
				if (from.walletId == null || from.walletUserId == null || !from.address) return yield* Effect.fail(bankErr('WALLET_UNAVAILABLE', 'Source account has no custody wallet'))
				const escrow = yield* ledger.openAccount({ owner, kind: 'escrow', asset: from.asset, chain: from.chain, label: `remit:${id}`.slice(0, 80), metadata: { remittanceId: id }, wallet: { walletId: from.walletId, walletUserId: from.walletUserId, address: from.address } }).pipe(Effect.tapError(fail('escrow account')))
				const bt = yield* transfers.transfer({ owner, idempotencyKey: `remit:${id}:fund`, type: 'remittance', fromAccountId: from.id, toAccountId: escrow.id, amountMinor: i.amountMinor, metadata: { remittanceId: id, escrow: true } }).pipe(Effect.tapError(fail('escrow funding')))
				if (bt.status === 'failed') return yield* Effect.fail(bankErr('UPSTREAM', 'Escrow funding failed')).pipe(Effect.tapError(fail('escrow funding')))
				const r = yield* setRem(id, { escrowAccountId: escrow.id, bankTransferId: bt.id, status: 'awaiting_claim' })
				const base0 = claimBase(env)
				return { remittance: r, boundRecipient, claimToken: token as string, claimPath: `/claim/${token}`, ...(base0 ? { claimLink: claimLinkFor(base0, token as string) } : {}) }
			}

			// payout: sender cashes out to an external account they own, with the upfront all-in quote.
			const ramp = yield* BankRampService
			const info = RAIL_INFO[rec.rail]
			yield* insert({ recipientRef: rec.externalAccountId, receiveCurrency: info.currency, corridor: `${from.currency}->${info.currency}`, status: 'payout_processing' })
			const res = yield* ramp.offramp({ owner, fromAccountId: from.id, externalAccountId: rec.externalAccountId, amountMinor: i.amountMinor, idempotencyKey: `remit-${id}` }).pipe(Effect.tapError(fail('offramp')))
			const r = yield* setRem(id, { rampTransferId: res.rampTransfer.id, bankTransferId: res.rampTransfer.bankTransferId, receiveMinor: res.quote?.receiveAmountMinor ?? res.rampTransfer.receiveMinor, feeMinor: res.quote?.feeMinor ?? null })
			return { remittance: r, quote: res.quote }
		}),

	claimPreview: (token, viewer) =>
		Effect.gen(function* () {
			const r = yield* bankDb(async (db) => {
				const [x] = await db.select().from(bankRemittances).where(eq(bankRemittances.claimTokenHash, sha(token))).limit(1)
				if (!x) throw bankErr('NOT_FOUND', 'Claim link not found')
				return x
			})
			const expired = !!r.claimExpiresAt && r.claimExpiresAt.getTime() < Date.now()
			// Eligibility for the signed-in viewer (answers "can I claim this?" before the tap). Never echoes the bound username/id.
			const claimFor = (r.metadata as { claimFor?: ClaimFor } | null)?.claimFor
			const isSender = !!viewer?.owner && r.senderType === viewer.owner.ownerType && r.senderId === viewer.owner.ownerId
			const el = isSender ? ({ ok: false, reason: 'not_bound_to_you' } as const) : viewer ? yield* claimEligibility(claimFor, viewer.owner, viewer.live) : undefined
			const eligibility = el ? (el.ok ? { eligible: true } : { eligible: false, reason: el.reason }) : {}
			return { ...eligibility, status: expired && r.status === 'awaiting_claim' ? 'expired' : r.status, amountMinor: r.amountMinor, asset: r.sendAsset, chain: r.sendChain, currency: r.sendCurrency, memo: r.memo, expiresAt: r.claimExpiresAt, autoEarn: r.autoEarn === 'true' }
		}),

	// MONEY-PATH
	claim: (claimer, i) =>
		Effect.gen(function* () {
			const ledger = yield* BankLedgerService
			const transfers = yield* BankTransferService
			const th = sha(i.token)
			const found = yield* bankDb(async (db) => {
				const [x] = await db.select().from(bankRemittances).where(eq(bankRemittances.claimTokenHash, th)).limit(1)
				return x
			})
			if (!found) return yield* Effect.fail(bankErr('NOT_FOUND', 'Claim link not found'))
			if (found.senderType === claimer.ownerType && found.senderId === claimer.ownerId) return yield* Effect.fail(bankErr('VALIDATION', 'Sender cannot claim their own remittance (use cancel)'))
			// MONEY-PATH: recipient-bound link: only the named Telegram identity may redeem (checked before the single-use CAS so a wrong claimer cannot burn it).
			const claimFor = (found.metadata as { claimFor?: ClaimFor } | null)?.claimFor
			{
				const el = yield* claimEligibility(claimFor, claimer, i.live)
				if (!el.ok) return yield* Effect.fail(bankErr(el.code, el.message))
			}
			// MONEY-PATH defence in depth (allowlist): web viewers (wallet or Telegram web) may only keep; the route/middleware also refuse with MINIAPP_ONLY.
			if ((i.live.via === 'wallet' || i.live.via === 'web') && i.choice !== 'keep') return yield* Effect.fail(bankErr('FORBIDDEN', 'Cash-out is only available in the Telegram Mini App'))
			if (i.choice === 'cashout' && !i.externalAccountId) return yield* Effect.fail(bankErr('VALIDATION', 'cashout requires externalAccountId'))
			// Single-use: only one caller wins this swap. Expired links never match.
			const won = yield* cas(and(eq(bankRemittances.claimTokenHash, th), eq(bankRemittances.status, 'awaiting_claim'), sql`${bankRemittances.claimExpiresAt} > now()`), 'pending')
			if (!won) return yield* Effect.fail(bankErr('CONFLICT', 'Claim link already used, expired or not yet funded'))
			const sender: BankOwner = { ownerType: won.senderType as BankOwner['ownerType'], ownerId: won.senderId }
			const revert = (e: BankError) => setRem(won.id, { status: 'awaiting_claim' }).pipe(Effect.zipRight(Effect.fail(e)))
			const to = yield* (i.accountId
				? ledger.getAccount(claimer, i.accountId).pipe(
						Effect.flatMap((a) => (a.asset === won.sendAsset && a.chain === won.sendChain ? Effect.succeed({ id: a.id }) : Effect.fail(bankErr('VALIDATION', `Account must be ${won.sendAsset} on ${won.sendChain}`)))),
					)
				: ensureAccount(claimer, won.sendAsset, won.sendChain, won.autoEarn === 'true')
			).pipe(Effect.catchAll(revert))
			if (won.autoEarn === 'true' && i.accountId) yield* enrolAutoEarn(to.id, claimer, true)
			const bt = yield* transfers
				.transfer({ owner: sender, idempotencyKey: yield* nextAttemptKey(sender, `remit:${won.id}:claim`).pipe(Effect.catchAll(revert)) /* MONEY-PATH: rotates only after the previous attempt is terminal-failed */, type: 'remittance', fromAccountId: won.escrowAccountId as string, systemDebit: systemDebit('remittance-escrow', won.escrowAccountId as string), toAccountId: to.id, amountMinor: won.amountMinor, metadata: { remittanceId: won.id, claim: true } })
				.pipe(Effect.catchAll(revert))
			if (bt.status === 'failed' || bt.status === 'reversed') return yield* revert(bankErr('UPSTREAM', 'Claim transfer failed; link is still valid'))
			let rem = yield* setRem(won.id, { status: 'completed', recipientType: claimer.ownerType, recipientId: claimer.ownerId, toAccountId: to.id, bankTransferId: bt.id, completedAt: new Date() })
			if (i.choice === 'keep') return { remittance: rem }
			// Cash-out: recipient is now the owner of the funds; offramp from their account.
			const ramp = yield* BankRampService
			const out = yield* Effect.either(ramp.offramp({ owner: claimer, fromAccountId: to.id, externalAccountId: i.externalAccountId as string, amountMinor: won.amountMinor, idempotencyKey: `remit-${won.id}-cashout` }))
			if (out._tag === 'Left') {
				rem = yield* setRem(won.id, { metadata: { cashoutError: out.left.message } })
				return { remittance: rem, cashout: { error: out.left.message } }
			}
			rem = yield* setRem(won.id, { status: 'payout_processing', rampTransferId: out.right.rampTransfer.id, receiveMinor: out.right.quote?.receiveAmountMinor ?? null, feeMinor: out.right.quote?.feeMinor ?? null, receiveCurrency: out.right.rampTransfer.destCurrency, corridor: `${won.sendCurrency}->${out.right.rampTransfer.destCurrency}` })
			return { remittance: rem, cashout: { rampTransferId: out.right.rampTransfer.id } }
		}),

	// MONEY-PATH
	cancel: (owner, id) =>
		Effect.gen(function* () {
			const r = yield* loadRem(id)
			if (r.senderType !== owner.ownerType || r.senderId !== owner.ownerId) return yield* Effect.fail(bankErr('NOT_FOUND', 'Remittance not found'))
			return yield* refundEscrow(id, 'cancelled by sender', false)
		}),

	list: (owner, limit = 50) =>
		bankDb(async (db) => {
			const n = Math.min(limit, 200)
			const sent = await db.select().from(bankRemittances).where(and(eq(bankRemittances.senderType, owner.ownerType), eq(bankRemittances.senderId, owner.ownerId))).orderBy(desc(bankRemittances.createdAt)).limit(n)
			const received = await db.select().from(bankRemittances).where(and(eq(bankRemittances.recipientType, owner.ownerType), eq(bankRemittances.recipientId, owner.ownerId))).orderBy(desc(bankRemittances.createdAt)).limit(n)
			return { sent: sent.map(maskClaim), received: received.map(maskClaim) }
		}),

	get: (owner, id) =>
		Effect.gen(function* () {
			const r = yield* loadRem(id)
			const mine = (r.senderType === owner.ownerType && r.senderId === owner.ownerId) || (r.recipientType === owner.ownerType && r.recipientId === owner.ownerId)
			if (!mine) return yield* Effect.fail(bankErr('NOT_FOUND', 'Remittance not found'))
			return maskClaim(r)
		}),

	identity: (owner) =>
		bankDb(async (db) => {
			const rows = await db.execute(sql`
				select send_currency as currency, count(*)::int as count, coalesce(sum(amount_minor),0)::text as total_minor,
				       count(distinct sender_type || ':' || sender_id)::int as distinct_senders,
				       min(created_at) as first_at, max(created_at) as last_at,
				       count(distinct to_char(created_at,'YYYY-MM'))::int as active_months
				from bank_remittances
				where recipient_type = ${owner.ownerType} and recipient_id = ${owner.ownerId} and status in ('completed','payout_processing')
				group by send_currency`)
			return { ownerType: owner.ownerType, ownerId: owner.ownerId, received: (rows as unknown as { rows?: unknown[] }).rows ?? rows }
		}),

	corridorStats: () =>
		bankDb(async (db) => {
			const rows = await db.execute(sql`
				select corridor, count(*)::int as count, sum(amount_minor)::text as volume_minor, send_currency,
				       avg(fee_minor / nullif(amount_minor,0)) filter (where fee_minor is not null) * 10000 as avg_fee_bps,
				       count(*) filter (where fee_minor is not null)::int as fee_samples,
				       avg(extract(epoch from (completed_at - created_at))) filter (where completed_at is not null) as avg_seconds_to_complete
				from bank_remittances where status = 'completed'
				group by corridor, send_currency order by sum(amount_minor) desc`)
			return ((rows as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? (rows as unknown as Array<Record<string, unknown>>))
		}),

	runJob: () =>
		Effect.gen(function* () {
			const ramp = yield* BankRampService
			const expired = yield* bankDb((db) => db.select({ id: bankRemittances.id }).from(bankRemittances).where(and(eq(bankRemittances.status, 'awaiting_claim'), lt(bankRemittances.claimExpiresAt, new Date()))).limit(50))
			let refunded = 0
			for (const e of expired) {
				const r = yield* refundEscrow(e.id, 'claim link expired', true).pipe(Effect.either)
				if (r._tag === 'Right') refunded++
				else logger.warn({ id: e.id, err: r.left.message }, 'bank remit: expiry refund failed')
			}
			// Settle in-flight remittances against the underlying transfer / ramp transfer.
			const open = yield* bankDb((db) => db.select().from(bankRemittances).where(and(inArray(bankRemittances.status, ['pending', 'payout_processing']), or(sql`${bankRemittances.bankTransferId} is not null`, sql`${bankRemittances.rampTransferId} is not null`))).limit(100))
			let refreshed = 0
			for (const r of open) {
				if (r.claimTokenHash && r.status === 'pending' && !r.toAccountId) continue // claim in progress
				const next = yield* bankDb(async (db): Promise<BankRemittance['status'] | null> => {
					if (r.rampTransferId) {
						const [rt] = await db.select().from(bankRampTransfers).where(eq(bankRampTransfers.id, r.rampTransferId)).limit(1)
						if (rt?.status === 'completed') return 'completed'
						if (rt && ['failed', 'returned', 'refunded'].includes(rt.status)) return 'failed'
						return null
					}
					if (r.bankTransferId) {
						const [bt] = await db.select({ status: bankTransfers.status }).from(bankTransfers).where(eq(bankTransfers.id, r.bankTransferId)).limit(1)
						if (bt?.status === 'confirmed') return 'completed'
						if (bt?.status === 'failed' || bt?.status === 'reversed') return 'failed'
					}
					return null
				})
				if (next) {
					yield* setRem(r.id, { status: next, ...(next === 'completed' ? { completedAt: new Date() } : {}) })
					refreshed++
				}
			}
			const settled = yield* ramp.settleRampTransfers()
			return { refunded, refreshed, rampsSettled: settled.credited }
		}),
}

const maskClaim = (r: BankRemittance): BankRemittance => ({ ...r, claimTokenHash: null })

/** MONEY-PATH: escrow -> sender source account. CAS guards double refund / racing claim. */
const refundEscrow = (id: string, reason: string, requireExpired: boolean): Fx<BankRemittance> =>
	Effect.gen(function* () {
		const transfers = yield* BankTransferService
		const where = requireExpired
			? and(eq(bankRemittances.id, id), eq(bankRemittances.status, 'awaiting_claim'), lt(bankRemittances.claimExpiresAt, new Date()))
			: and(eq(bankRemittances.id, id), eq(bankRemittances.status, 'awaiting_claim'))
		const won = yield* cas(where, 'pending')
		if (!won) return yield* Effect.fail(bankErr('CONFLICT', 'Remittance is not refundable (already claimed, refunded or not an open claim)'))
		const sender: BankOwner = { ownerType: won.senderType as BankOwner['ownerType'], ownerId: won.senderId }
		const bt = yield* transfers
			.transfer({ owner: sender, idempotencyKey: yield* nextAttemptKey(sender, `remit:${won.id}:refund`).pipe(Effect.tapError(() => setRem(won.id, { status: 'awaiting_claim' }).pipe(Effect.ignore))), type: 'remittance', fromAccountId: won.escrowAccountId as string, systemDebit: systemDebit('remittance-escrow', won.escrowAccountId as string), toAccountId: won.fromAccountId, amountMinor: won.amountMinor, metadata: { remittanceId: won.id, refund: reason } })
			.pipe(Effect.tapError(() => setRem(won.id, { status: 'awaiting_claim' }).pipe(Effect.ignore)))
		if (bt.status === 'failed' || bt.status === 'reversed') {
			yield* setRem(won.id, { status: 'awaiting_claim' })
			return yield* Effect.fail(bankErr('UPSTREAM', 'Refund transfer failed; will retry'))
		}
		return yield* setRem(won.id, { status: 'refunded', bankTransferId: bt.id, completedAt: new Date(), metadata: { refundReason: reason } })
	})

// ---------------------------------------------------------------- recurring job (expiry refunds, settlement)
/** One tick; scheduled by the bank job registry (services/bank/jobs.ts). Interval: BANK_REMIT_JOB_SECONDS. */
export async function runRemittanceJobOnce(): Promise<void> {
	const { runEffect } = await import('../../runtime')
	const r = await runEffect(Effect.flatMap(BankRemittanceService, (s) => s.runJob()) as never)
	const x = r as { refunded: number; refreshed: number; rampsSettled: number }
	if (x.refunded || x.refreshed || x.rampsSettled) logger.info(x, 'bank: remittance job')
}
