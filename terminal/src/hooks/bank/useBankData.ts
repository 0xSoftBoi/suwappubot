import { useInfiniteQuery, keepPreviousData } from '@tanstack/react-query'
import { useBankQuery as useQuery } from './useBankQuery'
import { useHasBankCredential } from '../../lib/bankAuth'
import { bank, type FeedPage } from '../../lib/bankApi'

/** Server-computed overview. 30s fresh; refetches on focus/reconnect (useBankQuery) and after any money action (invalidate ['bank']). */
export const useSummary = () =>
  useQuery({ queryKey: ['bank', 'summary'], queryFn: async () => await bank.summary(), staleTime: 30_000, retry: 1 })

/** "Needs you" items, one server call. */
export const useInbox = () =>
  useQuery({ queryKey: ['bank', 'inbox'], queryFn: async () => await bank.inbox(), staleTime: 30_000, retry: 1 })

export interface FeedFilter { accountId?: string; types?: string[] }

/** Unified activity feed on the server's opaque cursor. Previous pages stay on screen while refetching or changing filters. */
export function useFeed(filter: FeedFilter = {}, limit = 30, enabled = true) {
  const cred = useHasBankCredential()
  const types = filter.types?.length ? [...filter.types].sort().join(',') : undefined
  return useInfiniteQuery<FeedPage, Error, { pages: FeedPage[] }, readonly unknown[], string | undefined>({
    queryKey: ['bank', 'feed', filter.accountId ?? 'all', types ?? 'all', limit],
    queryFn: async ({ pageParam }) => await bank.feed({ accountId: filter.accountId, types, limit, cursor: pageParam }),
    initialPageParam: undefined,
    getNextPageParam: (last) => (last.hasMore && last.nextCursor ? last.nextCursor : undefined),
    staleTime: 20_000,
    retry: 1,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    placeholderData: keepPreviousData,
    enabled: enabled && cred,
  })
}

/** Exact-match recipient lookup. Only runs for a non-empty trimmed query; the caller debounces. */
export const useResolveRecipient = (q: string) =>
  useQuery({
    queryKey: ['bank', 'resolve', q],
    queryFn: ({ signal }) => bank.resolveRecipient(q, signal),
    enabled: q.length >= 2,
    staleTime: 60_000,
    retry: 0,
  })

export const useRecentRecipients = () =>
  useQuery({ queryKey: ['bank', 'recipients-recent'], queryFn: async () => (await bank.recentRecipients(8)).recipients, staleTime: 60_000, retry: 1 })
