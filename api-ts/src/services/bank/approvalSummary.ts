/**
 * Server-built, human-readable summary of a web action awaiting approval in Telegram (WP-B).
 * Built ONLY from the stored request body + DB lookups; no client-supplied display text is ever used.
 * Unknown routes get a generic summary (method, route, any amountMinor/asset fields found).
 */
import { eq } from 'drizzle-orm'
import type { DbClient } from '../../db'
import { bankAccounts, users } from '../../db/schema'
import { findAsset, fromMinor, toMinor } from './assets'

export interface ApprovalSummary {
	title: string
	lines: { label: string; value: string }[]
	amount?: { minor: string; asset: string; decimals: number }
	risk: 'money' | 'config'
	requestedFrom: { ua: string; ipMasked: string; at: string }
}

export interface SummaryInput {
	method: string
	route: string
	path: string
	body: unknown
	owner: { ownerType: string; ownerId: string }
	ip: string | null
	ua: string | null
	at: Date
}

export const maskIp = (ip: string | null): string => {
	if (!ip) return 'unknown'
	if (ip.includes(':')) return `${ip.split(':').slice(0, 2).join(':')}::*`
	const p = ip.split('.')
	return p.length === 4 ? `${p[0]}.${p[1]}.*.*` : 'unknown'
}

export const parseUa = (ua: string | null): string => {
	if (!ua) return 'Unknown browser'
	const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
	const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'unknown OS'
	return `${browser} on ${os}`
}

export const maskAddress = (a: string): string => (a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a)

const MONEY_ROUTES: [RegExp, string][] = [
	[/^\/transfers$/, 'Send money'],
	[/^\/orgs\/:id\/transfers$/, 'Send money from a business account'],
	[/^\/fx\/execute$/, 'Convert currency'],
	[/^\/payments\/invoices\/pay$/, 'Pay an invoice'],
	[/^\/escrows/, 'Escrow'],
	[/^\/streams/, 'Payment stream'],
	[/^\/remittance\/send$/, 'Send a claim link'],
	[/^\/remittance\/:id\/cancel$/, 'Cancel a claim link'],
	[/^\/ramps\/offramp$/, 'Cash out'],
	[/^\/earn\/deposit$/, 'Deposit into Earn'],
	[/^\/earn\/withdraw$/, 'Withdraw from Earn'],
	[/^\/credit\/draw$/, 'Borrow'],
	[/^\/credit\/repay$/, 'Repay a loan'],
	[/^\/credit\/withdraw-collateral$/, 'Withdraw collateral'],
	[/^\/credit/, 'Credit'],
	[/^\/payroll\/(runs\/:id\/(execute|retry)|ewa)/, 'Payroll payout'],
	[/^\/agents\/(pay|streams)/, 'Agent payment'],
	[/^\/platform\/(transfers|fx|stablecoin)/, 'Platform money movement'],
	[/^\/orgs\/:id\/(treasury\/sweep|bills\/:id\/schedule)/, 'Business payment'],
	[/^\/cards\/:id\/reveal-key$/, 'Reveal card key'],
	[/^\/cards/, 'Card'],
	[/^\/payments\/invoices\/:id\/void$/, 'Void an invoice'],
]
const TITLE_CONFIG: [RegExp, string][] = [
	[/^\/accounts/, 'Account change'],
	[/^\/payroll/, 'Payroll change'],
	[/^\/agents/, 'Agent change'],
	[/^\/orgs|^\/org-invites|^\/approval-requests/, 'Business change'],
	[/^\/ramps/, 'Cash in/out setup'],
	[/^\/earn\/settings$/, 'Earn settings'],
	[/^\/platform/, 'Platform change'],
	[/^\/privacy|^\/network/, 'Privacy / payment-network change'],
	[/^\/payments/, 'Payments change'],
]

const LABELS: Record<string, string> = {
	memo: 'Memo',
	handle: 'Recipient handle',
	username: 'Recipient username',
	email: 'Recipient email',
	name: 'Name',
	label: 'Label',
	reference: 'Reference',
	slug: 'Invoice',
	chain: 'Network',
	asset: 'Asset',
}

const str = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)

async function accountLabel(db: DbClient, id: string, owner: { ownerType: string; ownerId: string }, mine: boolean) {
	const [a] = await db.select().from(bankAccounts).where(eq(bankAccounts.id, id)).limit(1)
	if (!a) return null
	const own = a.ownerType === owner.ownerType && a.ownerId === owner.ownerId
	if (mine && !own) return null
	let who = ''
	if (!own && a.ownerType === 'user') {
		const [u] = await db.select({ f: users.firstName, l: users.lastName, u: users.username }).from(users).where(eq(users.id, Number(a.ownerId))).limit(1)
		who = u ? [[u.f, u.l].filter(Boolean).join(' ') || 'Suwappu user', u.u ? `@${u.u}` : ''].filter(Boolean).join(' ') : 'Suwappu user'
	} else if (!own) who = `${a.ownerType} account`
	return { acct: a, own, text: own ? `${a.label ?? a.kind} ${a.asset} (${a.chain})` : `${who} - ${a.asset} (${a.chain})` }
}

export async function buildApprovalSummary(db: DbClient, i: SummaryInput): Promise<ApprovalSummary> {
	const body = (i.body && typeof i.body === 'object' && !Array.isArray(i.body) ? i.body : {}) as Record<string, unknown>
	const lines: { label: string; value: string }[] = []
	const money = MONEY_ROUTES.find(([re]) => re.test(i.route))
	const cfg = TITLE_CONFIG.find(([re]) => re.test(i.route))
	const title = money?.[1] ?? cfg?.[1] ?? `${i.method} ${i.route}`
	let amount: ApprovalSummary['amount']

	// Source account (must be the owner's) -> asset/decimals/network.
	let asset: { symbol: string; decimals: number } | null = null
	const fromId = str(body.fromAccountId) ?? str(body.accountId) ?? str(body.sourceAccountId)
	if (fromId) {
		const f = await accountLabel(db, fromId, i.owner, true)
		if (f) {
			lines.push({ label: 'From account', value: f.text })
			const a = findAsset(f.acct.asset, f.acct.chain)
			if (a) asset = { symbol: a.symbol, decimals: a.decimals }
			lines.push({ label: 'Network', value: f.acct.chain })
		} else lines.push({ label: 'From account', value: 'unknown account (not yours)' })
	}
	// Amount
	try {
		let minor: string | null = null
		if (typeof body.amountMinor === 'string' && /^\d+$/.test(body.amountMinor)) minor = body.amountMinor
		else if (asset && (typeof body.amount === 'string' || typeof body.amount === 'number')) minor = toMinor(String(body.amount), asset.decimals).toString()
		const sym = asset?.symbol ?? str(body.asset, 16)
		const dec = asset?.decimals ?? (sym ? (findAsset(sym, str(body.chain, 32) ?? 'base')?.decimals ?? null) : null)
		if (minor && sym && dec !== null) {
			amount = { minor, asset: sym, decimals: dec }
			lines.unshift({ label: 'Amount', value: `${fromMinor(BigInt(minor), dec)} ${sym}` })
		} else if (minor) lines.unshift({ label: 'Amount (minor units)', value: minor })
	} catch {
		/* unparsable amount: the route's own validation rejects it; show nothing */
	}
	// Recipient
	const toId = str(body.toAccountId) ?? str(body.destinationAccountId)
	if (toId) {
		const t = await accountLabel(db, toId, i.owner, false)
		lines.push({ label: 'To', value: t ? t.text : 'unknown account' })
	}
	const ext = body.toExternal && typeof body.toExternal === 'object' ? str((body.toExternal as Record<string, unknown>).address, 128) : null
	if (ext) lines.push({ label: 'To address', value: ext })
	if (ext || toId) {
		const internal = !!toId
		lines.push({ label: 'Network fee', value: internal ? 'None (internal transfer)' : "Paid from your wallet's native gas balance; not deducted from the amount" })
	}
	for (const k of ['handle', 'username', 'email', 'memo', 'label', 'name', 'reference', 'slug']) {
		const v = str(body[k], 140)
		if (v) lines.push({ label: LABELS[k] ?? k, value: v })
	}
	if (!money && !cfg && !amount && lines.length === 0) lines.push({ label: 'Request', value: `${i.method} ${i.route}` })
	if (!money) lines.unshift({ label: 'Action', value: `${i.method} ${i.route}` })

	return {
		title,
		lines,
		...(amount ? { amount } : {}),
		risk: money ? 'money' : 'config',
		requestedFrom: { ua: parseUa(i.ua), ipMasked: maskIp(i.ip), at: i.at.toISOString() },
	}
}

/** Short text for the Telegram message: title + amount only (no account numbers / full addresses). */
export const notificationText = (s: ApprovalSummary, to?: string): string => {
	const amt = s.amount ? ` - ${fromMinor(BigInt(s.amount.minor), s.amount.decimals)} ${s.amount.asset}` : ''
	return `Approve in Suwappu Bank: ${s.title}${amt}${to ? ` to ${to}` : ''}\nRequested from ${s.requestedFrom.ua} (${s.requestedFrom.ipMasked}). Only approve if this was you.`
}
