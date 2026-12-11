/**
 * Per-owner sliding-window limiter for bank READ endpoints (summary, inbox, feed, recipient lookups).
 * In-memory, per instance: RedisService (services/RedisService.ts) only exposes get/set/del (no atomic INCR) and is a no-op when
 * REDIS_URL is unset, so a shared-store limiter would be racy or silently absent. Effective cap is therefore `max` x replicas.
 */
import { bankErr } from './errors'

const windows = new Map<string, number[]>()

/** Throws RATE_LIMITED (429) when `owner` exceeded `max` calls to `scope` in the last minute. */
export const ownerRateLimit = (scope: string, owner: { ownerType: string; ownerId: string }, max: number): void => {
	const k = `${scope}:${owner.ownerType}:${owner.ownerId}`
	const now = Date.now()
	const w = (windows.get(k) ?? []).filter((t) => t > now - 60_000)
	if (w.length >= max) throw bankErr('RATE_LIMITED', 'Too many requests; retry in a minute')
	w.push(now)
	windows.set(k, w)
	if (windows.size > 10_000) for (const [kk, v] of windows) if (!v.some((t) => t > now - 60_000)) windows.delete(kk)
}
