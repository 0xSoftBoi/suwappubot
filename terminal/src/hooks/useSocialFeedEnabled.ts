import { useQuery } from '@tanstack/react-query'
import { socialApi } from '../lib/socialApi'

let configRequest: Promise<{ feed?: boolean }> | null = null

/** Asked once per page load. Signing in refetches every query, and this answer does not change. */
export function useSocialFeedEnabled(): boolean {
  const { data } = useQuery({
    queryKey: ['social', 'config'],
    queryFn: () => {
      configRequest ??= socialApi.config().catch((error) => {
        configRequest = null
        throw error
      })
      return configRequest
    },
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  })
  return data?.feed === true
}
