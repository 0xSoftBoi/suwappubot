/**
 * First-touch attribution + client identity helpers.
 *
 * Privacy: never stores IPs or the raw User-Agent — only short, bounded,
 * printable-ASCII client name/version tokens.
 */
import { z } from 'zod'

export const SURFACES = [
	'telegram_bot',
	'miniapp',
	'terminal',
	'web',
	'agent_api',
	'mcp',
	'cli',
	'whatsapp',
	'discord',
	'mobile',
] as const
export type Surface = (typeof SURFACES)[number]

const printable = (max: number) =>
	z
		.string()
		.max(max)
		.regex(/^[\x20-\x7E]*$/, 'must be printable ASCII')

/** Optional attribution fields accepted by POST /v1/agent/register. */
export const attributionFields = {
	utm_source: printable(100).optional(),
	utm_medium: printable(100).optional(),
	utm_campaign: printable(100).optional(),
	referrer: printable(255).optional(),
	landing: printable(255).optional(),
	source: printable(64).optional(),
}

export interface FirstTouch {
	firstTouchSource: string | null
	firstTouchUtmSource: string | null
	firstTouchUtmMedium: string | null
	firstTouchUtmCampaign: string | null
	firstTouchReferrer: string | null
	firstTouchLanding: string | null
	firstTouchAt: Date | null
}

const clean = (v: string | undefined, max: number): string | null => {
	if (!v) return null
	const t = v.replace(/[^\x20-\x7E]/g, '').trim().slice(0, max)
	return t || null
}

export function buildFirstTouch(input: {
	utm_source?: string | undefined
	utm_medium?: string | undefined
	utm_campaign?: string | undefined
	referrer?: string | undefined
	landing?: string | undefined
	source?: string | undefined
}): FirstTouch {
	const f = {
		firstTouchSource: clean(input.source, 64),
		firstTouchUtmSource: clean(input.utm_source, 100),
		firstTouchUtmMedium: clean(input.utm_medium, 100),
		firstTouchUtmCampaign: clean(input.utm_campaign, 100),
		firstTouchReferrer: clean(input.referrer, 255),
		firstTouchLanding: clean(input.landing, 255),
	}
	return { ...f, firstTouchAt: new Date() }
}

export interface ClientIdentity {
	name: string
	version: string | null
}

/** Bound a client name/version token: printable ASCII, no whitespace-only. */
export function boundClient(name: unknown, version: unknown): ClientIdentity | null {
	if (typeof name !== 'string') return null
	const n = name.replace(/[^\x21-\x7E ]/g, '').trim().slice(0, 100)
	if (!n) return null
	const v =
		typeof version === 'string' ? version.replace(/[^\x21-\x7E]/g, '').trim().slice(0, 50) : ''
	return { name: n, version: v || null }
}

/**
 * Resolve client identity: `X-Suwappu-Client: name/version` first, else a
 * coarse parse of the User-Agent's first product token (`name/version`).
 * The raw UA is never stored.
 */
export function resolveClientIdentity(
	clientHeader: string | undefined,
	userAgent: string | undefined,
): ClientIdentity | null {
	const parse = (raw: string | undefined): ClientIdentity | null => {
		if (!raw) return null
		const m = raw.trim().match(/^([A-Za-z0-9._-]{1,100})(?:\/([^\s;()]{1,50}))?/)
		return m ? boundClient(m[1], m[2]) : null
	}
	return parse(clientHeader) ?? parse(userAgent)
}

/** True when the client header names the Suwappu CLI. */
export function isCliClient(clientHeader: string | undefined): boolean {
	return Boolean(clientHeader && /^suwappu-cli(\/|$)/i.test(clientHeader.trim()))
}
