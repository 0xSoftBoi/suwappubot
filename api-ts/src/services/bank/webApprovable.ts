/**
 * MONEY-PATH + SECURITY (round 2): the ONLY web-approvable routes. Each entry = { strict schema, summary builder (+ optional binding) }.
 * Rules: (1) schema is z.strictObject at EVERY level (unknown key -> 400 UNKNOWN_FIELD before anything is hashed or stored);
 * (2) the hash is over the canonical PARSED object; (3) the summary is built only from the parsed object + server lookups, shows every field
 * that changes payee/amount/asset/chain/paying account and never a field the handler ignores; (4) any failed lookup -> a 4xx Refusal, no approval.
 * Keep the per-route field table in docs/plans/neobank-web-security-fixes2-status.md in sync with this file.
 */
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { DbClient } from '../../db'
import { getAddress, isAddress } from 'viem'
import { bankAccounts, bankInvoices, bankOrgs, users, wallets } from '../../db/schema'
import { BANK_ASSETS, findAsset, fromMinor, toMinor } from './assets'
import { type ApprovalSummary, shortAddress } from './approvalSummary'
import { gasPreflightForTransfer, type GasPreflight } from './gasPreflight'
import { isSystemKind } from './systemDebit'
import { isBankEvmChain } from './walletAuth'

/** Who is asking (from the verified session): wallet sessions may create wallet-bound claim links. */
export interface SessionCtx { authMethod: 'telegram' | 'wallet'; wallet?: string | null; chainId?: number | null; proof?: 'eoa' | 'contract' | null }
export interface Owner { ownerType: string; ownerId: string }
export interface Refusal { refuse: { status: 400 | 403 | 404 | 409; code: string; message: string } }
export type Built = Omit<ApprovalSummary, 'requestedFrom'>
export interface Approvable {
	schema: z.ZodType
	build: (db: DbClient, owner: Owner, parsed: any, sess?: SessionCtx) => Promise<Built | Refusal>
	/** Cheap re-resolution of whatever the handler resolves again at execution (recipient user, invoice terms). null = nothing to bind. */
	bind?: (db: DbClient, owner: Owner, parsed: any) => Promise<string | null>
}

export const isRefusal = (x: unknown): x is Refusal => !!x && typeof x === 'object' && 'refuse' in (x as object)
const refuse = (status: Refusal['refuse']['status'], code: string, message: string): Refusal => ({ refuse: { status, code, message } })
export const MINIAPP_ONLY_REFUSAL = refuse(403, 'MINIAPP_ONLY', 'Open this in Telegram')

// ---- strict schemas (field validators identical to the routes' own schemas)
const minor = z.string().regex(/^[1-9][0-9]{0,77}$/, 'positive integer string in minor units')
const human = z.string().regex(/^\d+(\.\d+)?$/, 'decimal string')
const idem = z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/, '8-128 chars of A-Za-z0-9_.:-')
const id = z.string().min(1).max(64)
const oneAmount = (v: { amountMinor?: string | undefined; amount?: string | undefined }) => (v.amountMinor ? 1 : 0) + (v.amount ? 1 : 0) === 1
const oneAmountMsg = { message: 'provide exactly one of amountMinor or amount' }
const memo = z.string().max(280)
/** Single-line text: control / bidi-override characters would let a memo spoof the surrounding approval text. */
const isBadChar = (ch: string): boolean => {
	const c = ch.codePointAt(0) ?? 0
	return c < 32 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || c === 0x61c || c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff
}
const BAD_TEXT = { test: (s: string): boolean => [...s].some(isBadChar) }

const TransferStrict = z
	.strictObject({
		idempotencyKey: idem.optional(),
		fromAccountId: id,
		toAccountId: id.optional(),
		toExternal: z.strictObject({ address: z.string().min(20).max(128) }).optional(),
		amountMinor: minor.optional(),
		amount: human.optional(),
		memo: memo.optional(),
	})
	.refine(oneAmount, oneAmountMsg)
	.refine((v) => (v.toAccountId ? 1 : 0) + (v.toExternal ? 1 : 0) === 1, { message: 'provide exactly one of toAccountId or toExternal' })

const SendStrict = z
	.strictObject({
		idempotencyKey: idem.optional(),
		fromAccountId: id,
		amountMinor: minor.optional(),
		amount: human.optional(),
		memo: memo.optional(),
		autoEarn: z.boolean().optional(),
		recipient: z.discriminatedUnion('kind', [
			z.strictObject({ kind: z.literal('user'), telegramId: z.number().int().positive().optional(), username: z.string().min(1).max(64).optional() }),
			z.strictObject({ kind: z.literal('address'), address: z.string().min(20).max(128) }),
			z.strictObject({ kind: z.literal('claim'), label: z.string().max(80).optional(), telegramId: z.number().int().positive().optional(), username: z.string().min(1).max(64).optional() }),
			z.strictObject({ kind: z.literal('wallet'), address: z.string().min(42).max(42), chainId: z.number().int().positive().optional() }),
			z.strictObject({ kind: z.literal('payout'), rail: z.string().min(1).max(32), externalAccountId: id }),
		]),
	})
	.refine(oneAmount, oneAmountMsg)

const FxStrict = z
	.strictObject({
		idempotencyKey: idem.optional(),
		fromAccountId: id,
		toAccountId: id,
		amountMinor: minor.optional(),
		amount: human.optional(),
		slippage: z.number().min(0.0001).max(0.05).optional(),
		requireDirect: z.boolean().optional(),
		minToMinor: minor.optional(),
	})
	.refine(oneAmount, oneAmountMsg)

const InvoicePayStrict = z
	.strictObject({
		invoiceId: id.optional(),
		slug: z.string().min(8).max(32).optional(),
		fromAccountId: id,
		amountMinor: minor.optional(),
		idempotencyKey: idem.optional(),
	})
	.refine((v) => !v.invoiceId !== !v.slug, { message: 'provide exactly one of invoiceId or slug' })

// ---- helpers
const clean = (s: string | null | undefined, max = 80): string => [...(s ?? '')].filter((ch) => !isBadChar(ch)).join('').trim().slice(0, max)
const acctName = (a: { label: string | null; kind: string; asset: string; chain: string }) => `${clean(a.label) || a.kind} - ${a.asset} on ${a.chain}`
const addrOk = (chain: string, a: string) => (chain === 'solana' ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) : /^0x[0-9a-fA-F]{40}$/.test(a))

type Acct = typeof bankAccounts.$inferSelect
async function loadAccount(db: DbClient, accountId: string): Promise<Acct | null> {
	const [a] = await db.select().from(bankAccounts).where(eq(bankAccounts.id, accountId)).limit(1)
	return a ?? null
}
const SYSTEM_LABEL = /^(remit|escrow|earn):/i // keep in step with routes/bank/core.ts isUserSelectableAccount
const isOwn = (a: Acct, o: Owner) => a.ownerType === o.ownerType && a.ownerId === o.ownerId

/** The paying account: must belong to the owner, be active and spendable, and have a known asset (decimals come from OUR table). */
async function payingAccount(db: DbClient, o: Owner, accountId: string): Promise<{ acct: Acct; asset: { symbol: string; decimals: number } } | Refusal> {
	const a = await loadAccount(db, accountId)
	if (!a || !isOwn(a, o)) return refuse(404, 'ACCOUNT_NOT_FOUND', 'Paying account not found')
	if (a.status !== 'active') return refuse(409, 'ACCOUNT_STATE', `Paying account is ${a.status}`)
	if (isSystemKind(a.kind)) return refuse(403, 'MINIAPP_ONLY', 'Open this in Telegram')
	const asset = findAsset(a.asset, a.chain)
	if (!asset) return refuse(400, 'ASSET_UNSUPPORTED', `Unsupported asset ${a.asset} on ${a.chain}`)
	return { acct: a, asset: { symbol: asset.symbol, decimals: asset.decimals } }
}

function amountOf(b: { amountMinor?: string | undefined; amount?: string | undefined }, decimals: number): { minor: string } | Refusal {
	try {
		const m = b.amountMinor ?? toMinor(b.amount as string, decimals).toString()
		if (!/^[1-9][0-9]{0,77}$/.test(m)) return refuse(400, 'INVALID_AMOUNT', 'Amount must be greater than zero')
		return { minor: m }
	} catch (e) {
		return refuse(400, 'INVALID_AMOUNT', (e as Error).message)
	}
}
const fmt = (minorStr: string, a: { symbol: string; decimals: number }) => `${fromMinor(BigInt(minorStr), a.decimals)} ${a.symbol}`

function memoLine(m: string | undefined): { label: string; value: string }[] | Refusal {
	if (m === undefined || m === '') return []
	if (BAD_TEXT.test(m)) return refuse(400, 'INVALID_MEMO', 'Memo may not contain control or direction-override characters')
	return [{ label: 'Memo (written in the browser, shown as typed)', value: m }]
}

function gasNote(g: GasPreflight): string {
	if (!g.required) return 'None'
	const base = `Paid from your wallet's ${g.nativeAsset} balance, not deducted from the amount`
	return g.sufficient === false ? `${base}. Your ${g.nativeAsset} balance is currently too low for this send` : g.sufficient === true ? `${base}. Balance checked: enough` : `${base}. Balance could not be checked right now`
}

/** Whose wallet is this address? Display-only labels in summaries / typed data: own connected wallet, own Suwappu wallet, another Suwappu user, or unknown. */
async function labelAddress(db: DbClient, o: Owner, sess: SessionCtx | undefined, address: string, destChain: string): Promise<string> {
	const a = address.toLowerCase()
	const short = isAddress(address) ? getAddress(address) : address
	// R2: a contract (Safe/smart) wallet address is only "yours" on the chain it was proven on; same address elsewhere is an ordinary external address.
	const destChainId = BANK_ASSETS.find((x) => x.chain === destChain)?.chainId ?? null
	const sessChainOk = sess?.proof === 'eoa' || (destChainId != null && sess?.chainId === destChainId)
	if (sess?.wallet && sess.wallet.toLowerCase() === a && sessChainOk) return `your connected wallet ${short}`
	const rows = await db.select({ userId: wallets.userId, provider: wallets.walletProvider, proof: wallets.ownershipProof, pc: wallets.proofChainId }).from(wallets).where(sql`lower(${wallets.address}) = ${a}`).limit(5)
	const rowChainOk = (r: { proof: string | null; pc: number | null }) => r.proof === 'siwe_eoa' || (r.proof === 'siwe_contract' && destChainId != null && r.pc === destChainId) || (r.proof !== 'siwe_contract' && r.proof !== 'siwe_eoa' && sessChainOk)
	if (rows.some((r) => o.ownerType === 'user' && String(r.userId) === o.ownerId && r.provider === 'external' && r.proof != null && rowChainOk(r))) return `your connected wallet ${short}`
	if (rows.some((r) => o.ownerType === 'user' && String(r.userId) === o.ownerId)) return `your Suwappu wallet ${short}`
	if (rows.length) return `Suwappu user ${short}`
	return address
}

type UserHit = { id: number; name: string; handle: string }
/** Same lookup the remittance service performs (telegramId wins; else case-insensitive username). */
async function lookupUser(db: DbClient, rec: { telegramId?: number | undefined; username?: string | undefined }): Promise<UserHit | Refusal> {
	if ((rec.telegramId != null) === (rec.username != null)) return refuse(400, 'VALIDATION_ERROR', 'recipient needs exactly one of telegramId or username')
	const cond = rec.telegramId != null ? eq(users.telegramId, rec.telegramId) : sql`lower(${users.username}) = ${rec.username!.replace(/^@/, '').toLowerCase()}`
	const rows = await db.select({ id: users.id, f: users.firstName, l: users.lastName, u: users.username }).from(users).where(cond).limit(2)
	if (rows.length === 0) return refuse(404, 'RECIPIENT_NOT_FOUND', 'Recipient is not a Suwappu user')
	if (rows.length > 1) return refuse(409, 'RECIPIENT_AMBIGUOUS', 'Ambiguous recipient; use a Telegram ID')
	const r = rows[0]!
	return { id: r.id, name: clean([r.f, r.l].filter(Boolean).join(' ')) || 'Suwappu user', handle: r.u ? `@${clean(r.u, 64)}` : 'no @handle' }
}
const userLines = (u: UserHit) => [{ label: 'To', value: `${u.name} (${u.handle})` }, { label: 'Recipient name and handle', value: 'Chosen by the recipient themselves; check the @handle' }]

// ---- POST /transfers
const transfers: Approvable = {
	schema: TransferStrict,
	async build(db, o, b: z.infer<typeof TransferStrict>, sess) {
		const from = await payingAccount(db, o, b.fromAccountId)
		if (isRefusal(from)) return from
		const amt = amountOf(b, from.asset.decimals)
		if (isRefusal(amt)) return amt
		const memoL = memoLine(b.memo)
		if (isRefusal(memoL)) return memoL
		const lines: { label: string; value: string }[] = [{ label: 'Amount', value: fmt(amt.minor, from.asset) }, { label: 'From account', value: acctName(from.acct) }, { label: 'Network', value: from.acct.chain }]
		const base = { amount: { minor: amt.minor, asset: from.asset.symbol, decimals: from.asset.decimals }, risk: 'money' as const, fromAccount: acctName(from.acct) }
		if (b.toAccountId) {
			if (b.toAccountId === from.acct.id) return refuse(400, 'SAME_ACCOUNT', 'Source and destination are the same account')
			const t = await loadAccount(db, b.toAccountId)
			if (!t || t.status !== 'active' || isSystemKind(t.kind) || SYSTEM_LABEL.test(t.label ?? '')) return refuse(404, 'RECIPIENT_NOT_FOUND', 'Destination account not found')
			if (isOwn(t, o)) {
				lines.push({ label: 'To', value: `Your account: ${acctName(t)}` }, { label: 'Destination account id', value: t.id }, { label: 'Network fee', value: 'None (internal transfer)' }, ...memoL)
				return { ...base, title: 'Move between your accounts', lines, to: { kind: 'own_account', display: acctName(t), telegram: `your account ${acctName(t)}` } }
			}
			if (t.ownerType !== 'user') return MINIAPP_ONLY_REFUSAL
			const [ou] = await db.select({ id: users.id, f: users.firstName, l: users.lastName, u: users.username }).from(users).where(eq(users.id, Number(t.ownerId))).limit(1)
			if (!ou) return refuse(404, 'RECIPIENT_NOT_FOUND', 'Destination account owner not found')
			const hit: UserHit = { id: ou.id, name: clean([ou.f, ou.l].filter(Boolean).join(' ')) || 'Suwappu user', handle: ou.u ? `@${clean(ou.u, 64)}` : 'no @handle' }
			lines.push(...userLines(hit), { label: 'Destination account', value: `${acctName(t)} (${t.id})` }, { label: 'Network fee', value: 'None (internal transfer)' }, ...memoL)
			return { ...base, title: 'Send to a Suwappu user', lines, to: { kind: 'user', display: `${hit.name} (${hit.handle})`, telegram: `${hit.name} (${hit.handle})` } }
		}
		const address = b.toExternal!.address
		if (!addrOk(from.acct.chain, address)) return refuse(400, 'INVALID_ADDRESS', `Not a valid ${from.acct.chain} address`)
		const gas = await gasPreflightForTransfer({ chain: from.acct.chain, assetSymbol: from.acct.asset, from: from.acct.address, amountMinor: amt.minor })
		const lbl = await labelAddress(db, o, sess, address, from.acct.chain)
		lines.push({ label: 'To address', value: lbl }, { label: 'Network fee', value: gasNote(gas) }, ...memoL)
		return { ...base, title: 'Send to an address', lines, to: { kind: 'address', display: lbl, telegram: lbl === address ? shortAddress(address) : lbl.replace(address, shortAddress(address)), chain: from.acct.chain } }
	},
}

// ---- POST /remittance/send (user | address only)
const send: Approvable = {
	schema: SendStrict,
	async bind(db, _o, b: z.infer<typeof SendStrict>) {
		if (b.recipient.kind !== 'user') return null
		const u = await lookupUser(db, b.recipient)
		return isRefusal(u) ? 'unresolvable' : `user:${u.id}`
	},
	async build(db, o, b: z.infer<typeof SendStrict>, sess) {
		const rec = b.recipient
		if (rec.kind === 'claim' || rec.kind === 'payout') return MINIAPP_ONLY_REFUSAL
		// Wallet-bound claim link: only a WALLET session (the token returns to that browser; the link is useless without the bound wallet). Telegram web sessions stay Telegram-only.
		if (rec.kind === 'wallet' && sess?.authMethod !== 'wallet') return MINIAPP_ONLY_REFUSAL // a claim token would be handed to the browser; cash-out is Telegram-only
		const from = await payingAccount(db, o, b.fromAccountId)
		if (isRefusal(from)) return from
		const amt = amountOf(b, from.asset.decimals)
		if (isRefusal(amt)) return amt
		const memoL = memoLine(b.memo)
		if (isRefusal(memoL)) return memoL
		const lines: { label: string; value: string }[] = [{ label: 'Amount', value: fmt(amt.minor, from.asset) }, { label: 'From account', value: acctName(from.acct) }, { label: 'Network', value: from.acct.chain }]
		const base = { amount: { minor: amt.minor, asset: from.asset.symbol, decimals: from.asset.decimals }, risk: 'money' as const, fromAccount: acctName(from.acct) }
		if (rec.kind === 'user') {
			const u = await lookupUser(db, rec)
			if (isRefusal(u)) return u
			if (String(u.id) === o.ownerId && o.ownerType === 'user') return refuse(400, 'VALIDATION', 'Cannot send to yourself')
			lines.push(...userLines(u), { label: 'Matched by', value: rec.telegramId != null ? `Telegram ID ${rec.telegramId}` : `Telegram username ${clean(rec.username, 64)}` }, { label: 'Network fee', value: 'None (internal transfer between Suwappu accounts)' })
			if (b.autoEarn) lines.push({ label: 'Recipient auto-earn', value: 'Their new account is enrolled in Earn' })
			lines.push(...memoL)
			return { ...base, title: 'Send to a Suwappu user', lines, to: { kind: 'user', display: `${u.name} (${u.handle})`, telegram: `${u.name} (${u.handle})` }, binding: `user:${u.id}` }
		}
		if (rec.kind === 'wallet') {
			if (from.acct.chain === 'solana' || !isAddress(rec.address, { strict: true })) return refuse(400, 'INVALID_ADDRESS', 'Not a valid EVM wallet address (bad checksum or length)')
			const ca = getAddress(rec.address)
			if (rec.chainId != null && !isBankEvmChain(rec.chainId)) return refuse(400, 'VALIDATION', 'Unsupported network for a wallet-bound claim link')
			if (sess?.wallet && sess.wallet.toLowerCase() === ca.toLowerCase()) return refuse(400, 'VALIDATION', 'A claim link cannot be addressed to your own wallet')
			const own = await labelAddress(db, o, sess, ca, from.acct.chain)
			if (own.startsWith('your ')) return refuse(400, 'VALIDATION', 'A claim link cannot be addressed to your own wallet')
			const who = own.startsWith('Suwappu user') ? `Claim link for wallet ${ca} (a Suwappu user's wallet)` : `Claim link for wallet ${ca}`
			lines.push({ label: 'Claim link for wallet', value: ca }, { label: 'Wallet network (chain id)', value: String(rec.chainId ?? 8453) }, { label: 'Who can claim', value: 'Only a Suwappu Bank session signed in with that wallet. Anyone else with the link is refused' }, { label: 'If unclaimed', value: 'Refunded to you when the link expires' }, { label: 'Network fee', value: 'None (held inside Suwappu until claimed)' }, ...memoL)
			return { ...base, title: 'Create a claim link for a wallet', lines, to: { kind: 'address', display: who, telegram: `claim link for wallet ${shortAddress(ca)}`, chain: from.acct.chain } }
		}
		if (!addrOk(from.acct.chain, rec.address)) return refuse(400, 'INVALID_ADDRESS', `Not a valid ${from.acct.chain} address`)
		const gas = await gasPreflightForTransfer({ chain: from.acct.chain, assetSymbol: from.acct.asset, from: from.acct.address, amountMinor: amt.minor })
		const lbl = await labelAddress(db, o, sess, rec.address, from.acct.chain)
		lines.push({ label: 'To address', value: lbl }, { label: 'Network fee', value: gasNote(gas) }, ...memoL)
		return { ...base, title: 'Send to an address', lines, to: { kind: 'address', display: lbl, telegram: lbl === rec.address ? shortAddress(rec.address) : lbl.replace(rec.address, shortAddress(rec.address)), chain: from.acct.chain } }
	},
}

// ---- POST /fx/execute
const fx: Approvable = {
	schema: FxStrict,
	async build(db, o, b: z.infer<typeof FxStrict>) {
		const from = await payingAccount(db, o, b.fromAccountId)
		if (isRefusal(from)) return from
		const to = await loadAccount(db, b.toAccountId)
		if (!to || !isOwn(to, o) || to.status !== 'active' || isSystemKind(to.kind) || SYSTEM_LABEL.test(to.label ?? '')) return refuse(404, 'ACCOUNT_NOT_FOUND', 'Destination account not found')
		if (to.id === from.acct.id) return refuse(400, 'SAME_ACCOUNT', 'Source and destination are the same account')
		const toAsset = findAsset(to.asset, to.chain)
		if (!toAsset) return refuse(400, 'ASSET_UNSUPPORTED', `Unsupported asset ${to.asset} on ${to.chain}`)
		const amt = amountOf(b, from.asset.decimals)
		if (isRefusal(amt)) return amt
		const lines = [
			{ label: 'Amount', value: fmt(amt.minor, from.asset) },
			{ label: 'From account', value: acctName(from.acct) },
			{ label: 'Converted into', value: `${toAsset.symbol} in ${acctName(to)}` },
			{ label: 'Network', value: from.acct.chain === to.chain ? from.acct.chain : `${from.acct.chain} to ${to.chain}` },
			{ label: 'Rate', value: 'Set when the conversion runs, not fixed by this approval' },
			{ label: 'Maximum slippage', value: b.slippage != null ? `${(b.slippage * 100).toFixed(2)}%` : 'Service default (0.50%)' },
			...(b.minToMinor ? [{ label: 'Minimum you receive', value: fmt(b.minToMinor, { symbol: toAsset.symbol, decimals: toAsset.decimals }) }] : []),
			...(b.requireDirect ? [{ label: 'Route', value: 'Direct pool only' }] : []),
			{ label: 'Network fee', value: 'Included in the conversion quote' },
		]
		return { title: 'Convert currency', lines, risk: 'money', amount: { minor: amt.minor, asset: from.asset.symbol, decimals: from.asset.decimals }, fromAccount: acctName(from.acct), to: { kind: 'own_account', display: acctName(to), telegram: `your ${toAsset.symbol} account` } }
	},
}

// ---- POST /payments/invoices/pay
const LIVE = ['open', 'partially_paid', 'overdue']
async function loadInvoice(db: DbClient, b: { invoiceId?: string | undefined; slug?: string | undefined }) {
	const [r] = await db.select().from(bankInvoices).where(b.invoiceId ? eq(bankInvoices.id, b.invoiceId) : eq(bankInvoices.slug, b.slug ?? '')).limit(1)
	return r ?? null
}
/**
 * MONEY-PATH: the binding pins EVERYTHING the debit depends on: invoice, payee account, asset/chain, the amount due AT APPROVAL and the exact
 * amount to debit (`pay:`). Format `inv:<id>:<payee>:<asset>:<chain>:due:<remaining>:pay:<minor>`; at execution bindingPayMinor() hands `pay`
 * to the route as the explicit amount, so a derived "pay whatever is due" can never run. Not payable (state/amount) -> a distinct string -> APPROVAL_CHANGED.
 */
function invoiceBinding(inv: NonNullable<Awaited<ReturnType<typeof loadInvoice>>>, requested: string | undefined): string {
	if (!LIVE.includes(inv.status)) return `inv:${inv.id}:notpayable:${inv.status}`
	const remaining = BigInt(inv.amountMinor) - BigInt(inv.paidMinor)
	if (remaining <= 0n) return `inv:${inv.id}:notpayable:settled`
	const pay = requested ? BigInt(requested) : remaining
	return `inv:${inv.id}:${inv.payeeAccountId}:${inv.asset}:${inv.chain}:due:${remaining}:pay:${pay}`
}
/** The exact minor amount an invoice-pay binding authorises, or null. */
export const bindingPayMinor = (binding: string | undefined): string | null => /^inv:[^:]+:[^:]+:[^:]+:[^:]+:due:\d+:pay:([1-9]\d*)$/.exec(binding ?? '')?.[1] ?? null
const invoicePay: Approvable = {
	schema: InvoicePayStrict,
	async bind(db, _o, b: z.infer<typeof InvoicePayStrict>) {
		const inv = await loadInvoice(db, b)
		return inv ? invoiceBinding(inv, b.amountMinor) : 'missing'
	},
	async build(db, o, b: z.infer<typeof InvoicePayStrict>) {
		const inv = await loadInvoice(db, b)
		if (!inv) return refuse(404, 'INVOICE_NOT_FOUND', 'Invoice not found')
		if (!LIVE.includes(inv.status)) return refuse(409, 'INVOICE_STATE', `Invoice is ${inv.status}`)
		if (inv.payerOwnerType && !(inv.payerOwnerType === o.ownerType && inv.payerOwnerId === o.ownerId)) return refuse(403, 'FORBIDDEN', 'This invoice is addressed to a different payer')
		const from = await payingAccount(db, o, b.fromAccountId)
		if (isRefusal(from)) return from
		if (from.acct.asset !== inv.asset || from.acct.chain !== inv.chain) return refuse(400, 'ASSET_MISMATCH', `Invoice is denominated in ${inv.asset} on ${inv.chain}; pay from a matching account`)
		const a = { symbol: from.asset.symbol, decimals: from.asset.decimals }
		const remaining = BigInt(inv.amountMinor) - BigInt(inv.paidMinor)
		if (remaining <= 0n) return refuse(409, 'INVOICE_STATE', 'Invoice has nothing outstanding')
		const pay = b.amountMinor ? BigInt(b.amountMinor) : remaining
		if (pay > remaining) return refuse(400, 'INVALID_AMOUNT', `Amount exceeds the outstanding balance of ${fromMinor(remaining, a.decimals)} ${a.symbol}`)
		// Issuer: the SAME rule the invoice view uses. Only an org-owned invoice whose name equals the org's own name is verified.
		const meta = (inv.metadata ?? {}) as Record<string, unknown>
		const given = typeof meta.issuerName === 'string' && meta.issuerName.trim() ? clean(meta.issuerName, 80) : null
		let payee = 'Suwappu account'
		let issuer = given
		let verified = false
		if (inv.payeeOwnerType === 'org') {
			const [org] = await db.select({ name: bankOrgs.name }).from(bankOrgs).where(eq(bankOrgs.id, inv.payeeOwnerId)).limit(1)
			const orgName = org ? clean(org.name, 80) : null
			payee = orgName ? `Business: ${orgName}` : 'A business account'
			if (!given) { issuer = orgName; verified = orgName != null } else verified = orgName != null && given.toLowerCase() === orgName.toLowerCase()
		} else if (inv.payeeOwnerType === 'user') {
			const [pu] = await db.select({ f: users.firstName, l: users.lastName, u: users.username }).from(users).where(eq(users.id, Number(inv.payeeOwnerId))).limit(1)
			payee = pu ? `${clean([pu.f, pu.l].filter(Boolean).join(' ')) || 'Suwappu user'} (${pu.u ? `@${clean(pu.u, 64)}` : 'no @handle'})` : 'Suwappu user'
		}
		const items = (Array.isArray(inv.lineItems) ? inv.lineItems : []).slice(0, 5).map((i) => `${clean(i.description, 80)} x${i.quantity}`)
		const lines = [
			{ label: 'Amount', value: fmt(pay.toString(), a) },
			{ label: 'From account', value: acctName(from.acct) },
			{ label: 'Issuer', value: issuer ? `${issuer} (${verified ? 'verified business name' : 'name typed by the invoice requester, NOT verified'})` : 'No name given (unverified)' },
			{ label: 'Pays into', value: payee },
			{ label: 'Invoice', value: inv.slug },
			...(inv.memo ? [{ label: 'Invoice description (written by the issuer)', value: clean(inv.memo, 280) }] : []),
			...(items.length ? [{ label: 'Line items (written by the issuer)', value: items.join('; ') }] : []),
			{ label: 'Amount due', value: fmt(remaining.toString(), a) },
			{ label: 'Network', value: inv.chain },
			{ label: 'Network fee', value: 'None (internal transfer)' },
		]
		const who = issuer ?? payee
		return { title: 'Pay an invoice', lines, risk: 'money', amount: { minor: pay.toString(), asset: a.symbol, decimals: a.decimals }, fromAccount: acctName(from.acct), to: { kind: 'invoice', display: `${who} - ${inv.slug}`, telegram: `${who}${verified ? '' : ' (unverified)'} - invoice ${inv.slug}` }, binding: invoiceBinding(inv, b.amountMinor) }
	},
}

// ---- POST /accounts (wallet custody opt-in). MONEY-PATH: creates a Suwappu-controlled custody wallet for the user; moves nothing.
const OpenAccountStrict = z.strictObject({
	kind: z.enum(['checking', 'savings']).default('checking'),
	asset: z.string().min(2).max(16),
	chain: z.string().min(2).max(32),
	label: z.string().max(80).refine((v) => !/^\s*(remit|escrow|earn):/i.test(v) && !BAD_TEXT.test(v), { message: 'label has reserved prefix or control characters' }).optional(),
})
const openAccount: Approvable = {
	schema: OpenAccountStrict,
	async build(db, o, b: z.infer<typeof OpenAccountStrict>) {
		const a = findAsset(b.asset, b.chain)
		if (!a || a.family !== 'evm') return refuse(400, 'ASSET_UNSUPPORTED', `Unsupported asset ${b.asset} on ${b.chain}`)
		const ext = await db.execute(sql`select address from wallets where user_id = ${Number(o.ownerId)} and chain_type = 'evm' and coalesce(wallet_provider, 'local') <> 'turnkey' and is_active order by is_default desc, id limit 1`) as unknown as Array<{ address: string }>
		const mine = ext[0]?.address ? shortAddress(ext[0].address) : null
		const where = `${a.symbol} on ${a.chain}`
		const display = `Open a Suwappu account - ${where} - held by Suwappu${mine ? `, withdrawable to your wallet ${ext[0]!.address}` : ''}`
		const lines = [
			{ label: 'Action', value: 'Open a Suwappu account (custodial)' },
			{ label: 'Held by', value: 'Suwappu. Suwappu controls the signing key of this account; your own wallet keeps its keys.' },
			{ label: 'Asset and network', value: where },
			{ label: 'Account type', value: b.kind },
			...(b.label ? [{ label: 'Label', value: b.label }] : []),
			{ label: 'Withdraw to', value: mine ? `your wallet ${ext[0]!.address}` : 'no connected wallet on file' },
			{ label: 'Moves money', value: 'No. You deposit separately.' },
		]
		return { title: 'Open a Suwappu account (held by Suwappu)', lines, risk: 'config', to: { kind: 'account', display, telegram: `Suwappu account ${where}`, chain: a.chain }, fromAccount: 'none (no funds move)' }
	},
}

export const WEB_APPROVABLE: Record<string, Approvable> = {
	'POST /accounts': openAccount,
	'POST /transfers': transfers,
	'POST /remittance/send': send,
	'POST /fx/execute': fx,
	'POST /payments/invoices/pay': invoicePay,
}
