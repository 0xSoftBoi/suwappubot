import { useQuery } from '@tanstack/react-query'
import { socialApi } from '../lib/socialApi'
import type { AlertFlags } from '../lib/socialAlerts'

/** Which social features this deployment has. A part whose flag is missing stays hidden. */
export type SocialConfig = { feed?: boolean } & AlertFlags

let configRequest: Promise<SocialConfig> | null = null

/** Asked once per page load. Signing in refetches every query, and this answer does not change. */
export function useSocialConfig(): SocialConfig | undefined {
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
  return data
}

export function useSocialFeedEnabled(): boolean {
  return useSocialConfig()?.feed === true
}
