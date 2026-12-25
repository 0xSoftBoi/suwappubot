import { useCallback } from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { useAuth } from '../contexts/AuthContext'
import type { CardRisk, SocialCard } from '../lib/socialApi'
import { marketOf } from '../lib/socialFeedStore'
import { socialPaperApi, type TapNote } from '../lib/socialPaper'

const riskKey = (chain: string, token: string) => ['social', 'risk', chain, token]
/** Values in the open account are priced again this often. */
const ACCOUNT_REFRESH_MS = 60_000
/**
 * Offline, a request fails at once and says so. The default would hold it back and
 * place a paper trade by itself when the connection returns.
 */
const FAIL_FAST = { networkMode: 'always', retry: false } as const

export function usePaperAccount() {
  const { userId } = useAuth()
  return useQuery({
    queryKey: ['social', 'paper', userId, 'account'],
    queryFn: socialPaperApi.account,
    enabled: userId !== null,
    staleTime: 30_000,
    refetchInterval: ACCOUNT_REFRESH_MS,
    ...FAIL_FAST,
  })
}

export function usePaperHistory() {
  const { userId } = useAuth()
  return useInfiniteQuery({
    queryKey: ['social', 'paper', userId, 'fills'],
    queryFn: ({ pageParam }) => socialPaperApi.fills(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled: userId !== null,
    ...FAIL_FAST,
  })
}

/** Runs even when the sheet was closed meanwhile, so the account is never left out of date. */
function useRefreshPaper() {
  const queryClient = useQueryClient()
  return () => void queryClient.invalidateQueries({ queryKey: ['social', 'paper'] })
}

export function usePaperPreview(target: { chain: string; token: string }) {
  const queryClient = useQueryClient()
  return useMutation({
    ...FAIL_FAST,
    mutationFn: socialPaperApi.preview,
    onSuccess: ({ risk }) => {
      // The warnings changed since the card asked, so its buttons should too.
      const key = riskKey(target.chain, target.token)
      const known = queryClient.getQueryData<CardRisk>(key)
      if (known && known.status !== risk.status) void queryClient.invalidateQueries({ queryKey: key })
    },
  })
}

export function usePaperFill() {
  return useMutation({ ...FAIL_FAST, mutationFn: socialPaperApi.fill, onSettled: useRefreshPaper() })
}

export function usePaperReset() {
  return useMutation({ ...FAIL_FAST, mutationFn: socialPaperApi.reset, onSettled: useRefreshPaper() })
}

/**
 * Tells the server that a card's button was pressed. Nothing waits for it, and a
 * lost note costs the person nothing.
 */
export function useNoteTap(enabled: boolean) {
  const queryClient = useQueryClient()
  return useCallback(
    (card: SocialCard, kind: TapNote['kind']) => {
      const market = marketOf(card)
      if (!enabled || !market) return
      const key = riskKey(market.chain, market.token)
      const seen = queryClient.getQueryState<CardRisk>(key)
      const riskShown = seen?.data?.status ?? (seen?.status === 'error' ? 'unknown' : 'unchecked')
      socialPaperApi
        .noteTap({ eventId: card.rootId, kind, riskShown })
        .then((answer) => {
          if (answer.eligible) return
          // The paper sheet hears the same reason with its own price.
          if (kind === 'live' && answer.reason) toast(`${answer.reason}.`)
          if (answer.reasonCode === 'high_risk') void queryClient.invalidateQueries({ queryKey: key })
        })
        .catch(() => undefined)
    },
    [enabled, queryClient],
  )
}
