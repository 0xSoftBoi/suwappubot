import { isCancelledError, type QueryClient } from '@tanstack/react-query'
import { getAuthToken } from './auth'
import { INTENT_DELAY_MS } from './intentDelay'
import { impactBand, trackSocial, type SocialCardPlace, type SocialFailure } from './socialAnalytics'

/** As long as the server waits before it stops linking a tap to a trade. */
const WATCH_MS = 30 * 60_000
/** A quote that is still running after this left the ticket's typing delay behind. */
const ASKED_MS = INTENT_DELAY_MS + 50

let stop: (() => void) | null = null

export function stopQuoteWatch(): void {
  stop?.()
}

function failure(error: unknown): SocialFailure {
  const { status, detail } = (error ?? {}) as { status?: unknown; detail?: unknown }
  if (typeof status !== 'number') return 'other'
  if (status === 504) return 'timeout'
  if (status >= 500) return 'provider_error'
  return typeof detail === 'string' && /\bno\b.*\b(route|quote|liquidity)/i.test(detail) ? 'no_route' : 'other'
}

/**
 * After trade was pressed on a card, notes whether the ticket got a quote for that
 * token. It listens to the ticket's own quote queries, so the ticket knows nothing
 * of it. Of a quote it keeps the token to match, whether there was an answer and
 * the impact as a band. Pressing trade on another card starts over.
 */
export function watchTicketQuotes(
  client: QueryClient,
  place: SocialCardPlace,
  market: { chain: string; address: string },
): void {
  stop?.()
  const owner = getAuthToken()
  const address = market.address.toLowerCase()
  const sent = new Set<string>()
  const timers = new Set<ReturnType<typeof setTimeout>>()

  const once = (name: string, send: () => void) => {
    const key = `${name}:${new Date().toISOString().slice(0, 13)}`
    if (sent.has(key)) return
    sent.add(key)
    send()
  }
  const asked = () => once('asked', () => trackSocial({ name: 'quote_requested', ...place }))

  const isForCard = (key: readonly unknown[]) => {
    const [name, from, to, fromChain, toChain, amount] = key
    if (name !== 'swap-quote') return false
    // The limit order form prices one unit through the same query. Nobody asked for that quote.
    if (amount === '1' && fromChain === 'ethereum' && toChain === 'ethereum') return false
    const is = (token: unknown, chain: unknown) =>
      String(token).toLowerCase() === address && chain === market.chain
    return is(from, fromChain) || is(to, toChain)
  }

  const unsubscribe = client.getQueryCache().subscribe((event) => {
    try {
      if (event.type !== 'updated' || !isForCard(event.query.queryKey)) return
      if (getAuthToken() !== owner) return stop?.()
      const { query, action } = event
      if (action.type === 'fetch') {
        const timer = setTimeout(() => {
          timers.delete(timer)
          if (query.state.fetchStatus === 'fetching') asked()
        }, ASKED_MS)
        timers.add(timer)
      } else if (action.type === 'success') {
        asked()
        // Some providers give no impact and the quote then says exactly 0.
        const impact = Number((action.data as { priceImpact?: unknown } | undefined)?.priceImpact)
        once('ok', () =>
          trackSocial({ name: 'quote_ok', ...place, ...(impact ? { impact: impactBand(impact) } : {}) }),
        )
      } else if (action.type === 'error') {
        const { error } = action
        if (isCancelledError(error) || (error as Error | null)?.name === 'AbortError') return
        asked()
        once('failed', () => trackSocial({ name: 'quote_failed', ...place, reason: failure(error) }))
      }
    } catch {
      // Measuring must never reach the ticket.
    }
  })
  const end = setTimeout(() => stop?.(), WATCH_MS)
  stop = () => {
    stop = null
    clearTimeout(end)
    timers.forEach(clearTimeout)
    unsubscribe()
  }
}
