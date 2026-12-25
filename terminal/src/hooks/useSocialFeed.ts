import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { useAuth } from '../contexts/AuthContext'
import { usePair } from '../contexts/PairContext'
import { useTrading } from '../contexts/TradingContext'
import { api } from '../lib/api'
import { captureTerminalEvent } from '../lib/posthog'
import { pairFromToken } from '../lib/quoteTokens'
import {
  errorMessage,
  socialApi,
  type SharingUpdate,
  type SocialCard,
} from '../lib/socialApi'
import { marketOf, type SocialFeedStore } from '../lib/socialFeedStore'
import { openSocialStream, type SocialStream } from '../lib/socialStream'

const RISK_STALE_MS = 5 * 60_000

export function useSocialStore(store: SocialFeedStore) {
  return useSyncExternalStore(store.subscribe, store.getState)
}

/** Keeps one stream open while the feed is on screen. Returns a way to retry it now. */
export function useSocialStream(store: SocialFeedStore, ready: boolean): () => void {
  const stream = useRef<SocialStream | null>(null)

  useEffect(() => {
    store.setOnScreen(true)
    return () => store.setOnScreen(false)
  }, [store])

  useEffect(() => {
    if (!ready) return
    const open = openSocialStream({
      getCursor: () => store.cursor,
      onEvents: store.ingest,
      onCursor: store.advance,
      onResync: store.resync,
      onStatus: store.setConnection,
    })
    stream.current = open
    return () => {
      stream.current = null
      open.close()
    }
  }, [store, ready])

  return useCallback(() => stream.current?.retry(), [])
}

/** Token warnings, shared by every card for the same token. */
export function useCardRisk(card: SocialCard, onScreen: boolean) {
  const market = marketOf(card)
  return useQuery({
    queryKey: ['social', 'risk', market?.chain, market?.token],
    queryFn: () => socialApi.risk(card.risk.href),
    enabled: onScreen && !!market,
    staleTime: RISK_STALE_MS,
    retry: false,
  })
}

export function useSharing() {
  const { userId } = useAuth()
  return useQuery({
    queryKey: ['social', 'sharing', userId],
    queryFn: socialApi.sharing,
    enabled: userId !== null,
    staleTime: 60_000,
  })
}

export function useUpdateSharing() {
  const { userId } = useAuth()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: SharingUpdate) => socialApi.updateSharing(body),
    onSuccess: (state) => queryClient.setQueryData(['social', 'sharing', userId], state),
  })
}

export function useMutedSignals() {
  const { userId } = useAuth()
  return useQuery({
    queryKey: ['social', 'signals', userId],
    queryFn: async () => (await socialApi.signals()).items,
    enabled: userId !== null,
    // Muting happens outside this query, so opening the list always looks again.
    staleTime: 0,
  })
}

/**
 * Load a card's token into the trade ticket. Only the chain and token come from
 * the card. The amount, the quote and the review are the viewer's own.
 */
export function useOpenMarket(onOpened: () => void) {
  const { setSelectedPair } = usePair()
  const { setTradingMode, setSide } = useTrading()
  const [openingId, setOpeningId] = useState<string | null>(null)

  const open = async (card: SocialCard) => {
    const { market } = card.action
    if (!market || openingId) return
    setOpeningId(card.rootId)
    try {
      const matches = (await api.searchTokens(market.token, market.chain)).filter(
        (match) =>
          match.symbol.toLowerCase() === market.token.toLowerCase() && match.chain === market.chain,
      )
      if (matches.length !== 1) {
        captureTerminalEvent('social_ticket_blocked', {
          token: market.token,
          chain: market.chain,
          reason: matches.length ? 'ambiguous_symbol' : 'not_found',
        })
        toast.error(
          matches.length
            ? `More than one token is called ${market.token}. Search for its address to pick the right one.`
            : `${market.token} isn't available to trade here yet`,
        )
        return
      }
      setSelectedPair(pairFromToken(matches[0]))
      setTradingMode('spot')
      setSide(card.trade?.side === 'sell' ? 'sell' : 'buy')
      captureTerminalEvent('social_ticket_loaded', { token: market.token, chain: market.chain })
      toast.success(`${market.token} loaded in the trade ticket. Review before confirming.`)
      onOpened()
    } catch (error) {
      toast.error(errorMessage(error, `Couldn't load ${market.token}. Try again.`))
    } finally {
      setOpeningId(null)
    }
  }

  return { open, openingId }
}

