import { useInfiniteQuery } from '@tanstack/react-query'
import { useAuth } from '../contexts/AuthContext'
import { socialSafetyApi } from '../lib/socialSafetyApi'

// Blocking and reporting happen outside these queries, so opening either list
// always looks again.
const ALWAYS_FRESH = { staleTime: 0, initialPageParam: null as string | null }

export function useBlockedTraders() {
  const { userId } = useAuth()
  return useInfiniteQuery({
    ...ALWAYS_FRESH,
    queryKey: ['social', 'blocks', userId],
    queryFn: ({ pageParam }) => socialSafetyApi.blocks(pageParam),
    getNextPageParam: (last) => last.nextCursor,
    enabled: userId !== null,
  })
}

export function useOwnReports() {
  const { userId } = useAuth()
  return useInfiniteQuery({
    ...ALWAYS_FRESH,
    queryKey: ['social', 'reports', userId],
    queryFn: ({ pageParam }) => socialSafetyApi.reports(pageParam),
    getNextPageParam: (last) => last.nextCursor,
    enabled: userId !== null,
  })
}
