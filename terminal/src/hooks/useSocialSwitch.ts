import { useCallback, useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { isSwitchedOff } from '../lib/socialApi'
import type { FeedSwitch, SocialFeedStore } from '../lib/socialFeedStore'
import { refreshSocialConfig, useSocialConfig } from './useSocialFeedEnabled'

/** What the API's Retry-After says, plus a spread so that not everyone returns at once. */
const RECHECK_MS = 60_000
const SPREAD_MS = 15_000

/**
 * Follows the operator switch. While the feed is on this makes no request of its
 * own: a refused request or the stream says that something changed.
 */
export function useSocialSwitch(store: SocialFeedStore, current: FeedSwitch) {
  const client = useQueryClient()
  const config = useSocialConfig()
  const readOnly = config?.readOnly === true
  const openedOff = config?.installed === true && config.feed === false
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    if (store.getState().switch !== 'on') return
    if (openedOff) store.setSwitch('off')
    else if (readOnly) store.setSwitch('read_only')
  }, [store, openedOff, readOnly])

  const check = useCallback(async () => {
    setChecking(true)
    try {
      const config = await refreshSocialConfig(client)
      store.setSwitch(!config.feed ? 'off' : config.readOnly ? 'read_only' : 'on')
    } catch {
      // No answer means nothing is known to have changed.
    } finally {
      setChecking(false)
    }
  }, [client, store])

  useEffect(() => {
    if (current === 'on') return
    const timer = setInterval(
      () => {
        if (!document.hidden) void check()
      },
      RECHECK_MS + Math.random() * SPREAD_MS,
    )
    return () => clearInterval(timer)
  }, [current, check])

  /** Pass any failed request here. Only a refusal by the switch leads to a check. */
  const refused = useCallback(
    (error: unknown) => {
      if (isSwitchedOff(error)) void check()
    },
    [check],
  )

  return { check, checking, refused }
}
