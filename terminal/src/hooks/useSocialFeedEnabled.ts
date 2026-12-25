import { useQuery, type QueryClient } from '@tanstack/react-query'
import { socialApi, type SocialConfig } from '../lib/socialApi'

const CONFIG_KEY = ['social', 'config']
let configRequest: Promise<SocialConfig> | null = null

/** Asked once per page load. Signing in refetches every query, and this answer does not change. */
export function useSocialConfig(): SocialConfig | undefined {
  const { data } = useQuery({
    queryKey: CONFIG_KEY,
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

/** Also true while an operator has the feed turned off: settings, blocks and reports still work. */
export function useSocialFeedEnabled(): boolean {
  const config = useSocialConfig()
  return config?.feed === true || config?.installed === true
}

/**
 * Ask again, because something said that an operator used the switch. Every part
 * of the feed sees the new answer, except that `feed` stays true: the tab has to
 * remain so that people can read why it is empty and still reach their settings.
 */
export async function refreshSocialConfig(client: QueryClient): Promise<SocialConfig> {
  const fresh = await socialApi.config()
  const kept = { ...fresh, feed: true }
  configRequest = Promise.resolve(kept)
  client.setQueryData(CONFIG_KEY, kept)
  return fresh
}
