/**
 * Server-built, human-readable summary of a web action awaiting approval in Telegram (WP-B, round 2).
 * Built ONLY from a STRICTLY parsed request body + server lookups (services/bank/webApprovable.ts); no client-supplied display text
 * (asset label, name, handle) is ever used. Routes without a reviewed builder never reach here (403 MINIAPP_ONLY).
 */
import { fromMinor } from './assets'

export interface ApprovalSummary {
	title: string
	lines: { label: string; value: string }[]
	amount?: { minor: string; asset: string; decimals: number }
	risk: 'money' | 'config'
	/** Round 2: who/what receives, for the Telegram message (first6...last6 for addresses) and the UI header. Lines carry the full detail. */
	to?: { kind: 'user' | 'address' | 'own_account' | 'account' | 'invoice'; display: string; telegram: string; chain?: string }
	/** Round 2: name of the paying account (server side). */
	fromAccount?: string
	/** Round 2: server-side binding string re-checked at execution (resolved recipient / invoice terms); a change -> 409 APPROVAL_CHANGED. */
	binding?: string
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
	const browser = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
	const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'unknown OS'
	return `${browser} on ${os}`
}

/** first 6 ... last 6 (Telegram message only; the Mini App view shows the FULL address). */
export const shortAddress = (a: string): string => (a.length > 14 ? `${a.slice(0, 6)}...${a.slice(-6)}` : a)
export const maskAddress = (a: string): string => (a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a)

/** Short text for the Telegram message: title + amount only (no account numbers / full addresses). */
export const notificationText = (s: ApprovalSummary): string => {
	const amt = s.amount ? ` - ${fromMinor(BigInt(s.amount.minor), s.amount.decimals)} ${s.amount.asset}` : ''
	const to = s.to ? ` to ${s.to.telegram}${s.to.chain ? ` on ${s.to.chain}` : ''}` : ''
	const from = s.fromAccount ? ` from ${s.fromAccount}` : ''
	return `Approve in Suwappu Bank: ${s.title}${amt}${to}${from}\nRequested from ${s.requestedFrom.ua} (${s.requestedFrom.ipMasked}). Only approve if this was you.`
}
