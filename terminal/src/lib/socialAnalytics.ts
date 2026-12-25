/**
 * Usage events for the social feed, sent to Suwappu's own API only.
 *
 * These never go to PostHog. The server drops any item with a field, name or
 * value it does not know, so the types here are the whole vocabulary: no wallet,
 * hash, amount or free text. Follows, mutes, paper trades and real trades are not
 * here because the server counts them from its own records.
 *
 * Call `setSocialMetrics(config.metrics)` once GET /webapp/social/config answers.
 */
import { getAuthToken } from './auth'

export type SocialFeedName =
  | 'for-you' | 'following' | 'latest' | 'token-room' | 'profile' | 'notification' | 'link'
export type SocialFailure =
  | 'no_route' | 'timeout' | 'provider_error' | 'price_moved' | 'impact_too_high' | 'blocked' | 'other'
type ImpactBand = 'under_1' | '1_to_3' | '3_to_5' | 'over_5'

type OnCard = { feed: SocialFeedName; eventId: string; position?: number }
export type SocialMetric =
  | { name: 'feed_view'; feed: SocialFeedName }
  | ({ name: 'impression' | 'open' | 'action' | 'quote_requested' | 'trade_cancelled' | 'notification_open' } & OnCard)
  | ({ name: 'quote_ok'; impact?: ImpactBand } & OnCard)
  | ({ name: 'quote_failed' | 'trade_failed'; reason?: SocialFailure } & OnCard)

const BASE_URL = import.meta.env.VITE_API_URL || ''
const MAX_BATCH = 50
const MAX_QUEUE = 200
const FLUSH_MS = 10_000

let enabled = false
let listening = false
let queue: SocialMetric[] = []
let timer: ReturnType<typeof setTimeout> | undefined
const shown = new Set<string>()

export function setSocialMetrics(on: boolean): void {
  enabled = on
  if (!on) {
    queue = []
    clearTimeout(timer)
    timer = undefined
  } else if (!listening && typeof document !== 'undefined') {
    listening = true
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushSocialMetrics()
    })
  }
}

export function impactBand(percent: number): ImpactBand {
  const size = Math.abs(percent)
  return size < 1 ? 'under_1' : size < 3 ? '1_to_3' : size < 5 ? '3_to_5' : 'over_5'
}

/** Queue one event. Never throws, and never holds up what the person is doing. */
export function trackSocial(event: SocialMetric): void {
  if (!enabled || queue.length >= MAX_QUEUE) return
  if (event.name === 'impression') {
    // Scrolling back past a card is not a second impression.
    if (shown.has(event.eventId)) return
    shown.add(event.eventId)
  }
  queue.push(event)
  if (queue.length >= MAX_BATCH) flushSocialMetrics()
  else timer ??= setTimeout(flushSocialMetrics, FLUSH_MS)
}

export function flushSocialMetrics(): void {
  clearTimeout(timer)
  timer = undefined
  const token = getAuthToken()
  while (queue.length) {
    const events = queue.splice(0, MAX_BATCH)
    // keepalive lets the last batch leave while the page is closing. A lost batch
    // is not sent again.
    fetch(`${BASE_URL}/webapp/social/metrics`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ events }),
    }).catch(() => undefined)
  }
}
