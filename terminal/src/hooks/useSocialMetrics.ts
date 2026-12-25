import { useEffect, useRef, type RefObject } from 'react'
import type { FeedKind } from '../lib/socialApi'
import {
  forgetSocialMetrics,
  setSocialMetrics,
  trackSocial,
  type SocialCardPlace,
  type SocialFeedName,
} from '../lib/socialAnalytics'
import { stopQuoteWatch } from '../lib/socialQuotes'

/** A card counts as seen when half of it was in view for this long. */
const SEEN_SHARE = 0.5
const SEEN_MS = 1_000

/** Lists of cards carry `data-feed`, so a card's feed and position are read off the page. */
function placeOf(card: HTMLElement): SocialCardPlace | null {
  const list = card.closest<HTMLElement>('[data-feed]')
  const eventId = card.dataset.card
  if (!list || !eventId) return null
  const position = [...list.querySelectorAll('[data-card]')].indexOf(card)
  return { feed: list.dataset.feed as SocialFeedName, eventId, position }
}

export function findPlace(list: HTMLElement | null, eventId: string): SocialCardPlace | null {
  const card = list?.querySelector<HTMLElement>(`[data-card="${eventId}"]`)
  return card ? placeOf(card) : null
}

let person: number | null = null

/** Switches measuring on or off, and starts over when somebody else signs in. */
export function useMetricsFor(userId: number | null, on: boolean) {
  useEffect(() => {
    if (person !== userId) {
      person = userId
      forgetSocialMetrics()
      stopQuoteWatch()
    }
    setSocialMetrics(on && userId !== null)
  }, [userId, on])
}

/**
 * Notes that a feed was opened and which cards were really in view. Runs beside
 * the list and only reads it. `covered` means a sheet is over the cards.
 */
export function useSeenCards({
  on,
  kind,
  ready,
  covered,
  list,
}: {
  on: boolean
  kind: FeedKind
  ready: boolean
  covered: boolean
  list: RefObject<HTMLElement>
}) {
  const over = useRef(covered)
  const rearm = useRef<() => void>()

  useEffect(() => {
    if (!on || !ready) return
    const view = () => {
      if (document.hidden) return
      document.removeEventListener('visibilitychange', view)
      trackSocial({ name: 'feed_view', feed: kind })
    }
    document.addEventListener('visibilitychange', view)
    view()
    return () => document.removeEventListener('visibilitychange', view)
  }, [on, kind, ready])

  useEffect(() => {
    const root = list.current
    if (!on || !ready || !root) return
    const watched = new Set<HTMLElement>()
    const inView = new Map<HTMLElement, ReturnType<typeof setTimeout> | undefined>()

    const wait = (card: HTMLElement) => {
      clearTimeout(inView.get(card))
      if (document.hidden || over.current) return void inView.set(card, undefined)
      inView.set(
        card,
        setTimeout(() => {
          const place = card.isConnected && placeOf(card)
          if (place) trackSocial({ name: 'impression', ...place })
        }, SEEN_MS),
      )
    }
    const leave = (card: HTMLElement) => {
      clearTimeout(inView.get(card))
      inView.delete(card)
    }

    const seen = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const card = entry.target as HTMLElement
          if (!entry.isIntersecting || entry.intersectionRatio < SEEN_SHARE) leave(card)
          else if (!inView.has(card)) wait(card)
        }
      },
      { root, threshold: SEEN_SHARE },
    )
    const scan = () => {
      const cards = new Set(root.querySelectorAll<HTMLElement>('[data-card]'))
      for (const card of watched) {
        if (cards.has(card)) continue
        seen.unobserve(card)
        watched.delete(card)
        leave(card)
      }
      for (const card of cards) {
        if (watched.has(card)) continue
        watched.add(card)
        seen.observe(card)
      }
    }
    const changes = new MutationObserver(scan)
    changes.observe(root, { childList: true, subtree: true })
    scan()

    const restart = () => [...inView.keys()].forEach(wait)
    rearm.current = restart
    document.addEventListener('visibilitychange', restart)
    return () => {
      rearm.current = undefined
      document.removeEventListener('visibilitychange', restart)
      changes.disconnect()
      seen.disconnect()
      inView.forEach((timer) => clearTimeout(timer))
    }
  }, [on, kind, ready, list])

  useEffect(() => {
    over.current = covered
    rearm.current?.()
  }, [covered])
}
