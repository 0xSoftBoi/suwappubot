import { useQuery } from '@tanstack/react-query'
import { socialApi, type SocialConfig } from '../lib/socialApi'

const OFF: SocialConfig = {}
let configRequest: Promise<SocialConfig> | null = null

/** Asked once per page load. Signing in refetches every query, and this answer does not change. */
export function useSocialConfig(): SocialConfig {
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
  return data ?? OFF
}

export function useSocialFeedEnabled(): boolean {
  return useSocialConfig().feed === true
}
