import { useCallback, useMemo } from 'react'
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router-dom'
import { api } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import {
  readFilters,
  writeFilters,
  type SwapHistoryFilters,
} from '../lib/swapHistoryFilters'
import type { SwapHistoryItem, SwapHistoryQuery, SwapHistorySort } from '../types/api'

const SETTLED = ['completed', 'failed', 'cancelled', 'unknown']

export function isSwapPending(status: string): boolean {
  return !SETTLED.includes(status)
}

function isRecentlyPending(swap: SwapHistoryItem): boolean {
  if (!isSwapPending(swap.status) || !swap.createdAt) return false
  return Date.now() - Date.parse(swap.createdAt) < 2 * 60 * 60 * 1000
}

// Every key starts 'swap-history', the key the swap hooks (useSwapExecute /
// useExternalSwap / useSolanaSwap) invalidate after a trade.

export function useSwapHistory(query: SwapHistoryQuery, sort: SwapHistorySort, enabled = true) {
  const { isAuthenticated } = useAuth()
  const result = useInfiniteQuery({
    queryKey: ['swap-history', 'pages', query, sort],
    queryFn: ({ pageParam }) => api.getSwapHistory(query, sort, pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset ?? undefined,
    enabled: isAuthenticated && enabled,
    placeholderData: keepPreviousData,
    // The tx_poller settles pending swaps in the background; keep asking so the
    // status flips without a manual reload. Old rows that never settled don't count.
    refetchInterval: (q) =>
      q.state.data?.pages.some((page) => page.items.some(isRecentlyPending)) ? 10_000 : false,
  })

  // A swap made while scrolling shifts every later page by one, which would show
  // the row on the boundary twice.
  const pages = result.data?.pages
  const swaps = useMemo(() => {
    const byId = new Map<string, SwapHistoryItem>()
    for (const page of pages ?? []) for (const swap of page.items) byId.set(swap.id, swap)
    return [...byId.values()]
  }, [pages])

  return { ...result, swaps, total: pages?.[pages.length - 1]?.total ?? 0 }
}

export function useSwapSummary(query: SwapHistoryQuery, enabled = true) {
  const { isAuthenticated } = useAuth()
  return useQuery({
    queryKey: ['swap-history', 'summary', query],
    queryFn: () => api.getSwapSummary(query),
    enabled: isAuthenticated && enabled,
    placeholderData: keepPreviousData,
  })
}

/** Filters that live in the address bar, so a view survives reload and can be shared. */
export function useSwapHistoryFilters() {
  const location = useLocation()
  const navigate = useNavigate()
  const filters = useMemo(
    () => readFilters(new URLSearchParams(location.search)),
    [location.search],
  )

  const setFilters = useCallback(
    (patch: Partial<SwapHistoryFilters>) => {
      // Read the live URL, not the router's copy: some code edits it through
      // history.replaceState, and Telegram keeps its launch data in the hash.
      const current = new URLSearchParams(window.location.search)
      const next = writeFilters(current, { ...readFilters(current), ...patch }).toString()
      navigate(
        { search: next ? `?${next}` : '', hash: window.location.hash },
        { replace: true, preventScrollReset: true },
      )
    },
    [navigate],
  )

  return { filters, setFilters }
}
