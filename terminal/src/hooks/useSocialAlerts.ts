import { useEffect, useRef, useState } from 'react'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query'
import { useAuth } from '../contexts/AuthContext'
import { useBottomTab } from '../contexts/BottomTabContext'
import { requestMobileTab } from '../components/layout/TradingLayout'
import {
  alertsApi,
  alertsError,
  type AlertSettingsUpdate,
  type AlertsPage,
  type FollowMode,
  type SocialAlert,
  type TokenAlert,
  type TokenAlertUpdate,
  type TraderAlerts,
} from '../lib/socialAlerts'
import { errorStatus } from '../lib/socialApi'
import type { SocialFeedStore } from '../lib/socialFeedStore'

const POLL_MS = 3 * 60_000
/** Alerts are written a few seconds after the trade itself reaches the stream. */
const AFTER_NEWS_MS = 6_000
/** A busy feed must not turn into a poll, so news asks at most this often. */
const NEWS_GAP_MS = 30_000
const FOCUS_GAP_MS = 15_000

const keys = {
  unread: (user: number | null) => ['social', 'alerts', 'unread', user],
  inbox: (user: number | null) => ['social', 'alerts', 'inbox', user],
  settings: (user: number | null) => ['social', 'alerts', 'settings', user],
  traders: (user: number | null) => ['social', 'alerts', 'traders', user],
  trader: (user: number | null, id: string) => ['social', 'alerts', 'trader', user, id],
  tokens: (user: number | null) => ['social', 'alerts', 'tokens', user],
}

type Inbox = InfiniteData<AlertsPage, string | null>

const unreadQuery = (user: number | null) => ({
  queryKey: keys.unread(user),
  queryFn: async () => (await alertsApi.unread()).unread,
})

/** Unread count for the bell: on focus, after news on the stream, and a slow poll. */
export function useUnreadAlerts(store: SocialFeedStore): number {
  const { userId } = useAuth()
  const client = useQueryClient()
  const { data } = useQuery({
    ...unreadQuery(userId),
    enabled: userId !== null,
    staleTime: FOCUS_GAP_MS,
    refetchOnWindowFocus: true,
    refetchInterval: ({ state }) =>
      [401, 404].includes(errorStatus(state.error) ?? 0) ? false : POLL_MS,
    retry: false,
  })

  useEffect(() => {
    let seen = store.cursor
    let askedAt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = store.subscribe(() => {
      const isNews = seen !== null && store.cursor !== seen
      seen = store.cursor
      if (!isNews || timer !== undefined) return
      timer = setTimeout(
        () => {
          timer = undefined
          askedAt = Date.now()
          if (!document.hidden) void client.invalidateQueries({ queryKey: keys.unread(userId) })
        },
        Math.max(AFTER_NEWS_MS, askedAt + NEWS_GAP_MS - Date.now()),
      )
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [store, client, userId])

  return data ?? 0
}

function markRead(client: QueryClient, key: unknown[], isRead: (alert: SocialAlert) => boolean) {
  const readAt = new Date().toISOString()
  client.setQueryData<Inbox>(key, (inbox) =>
    inbox && {
      ...inbox,
      pages: inbox.pages.map((page) => ({
        ...page,
        items: page.items.map((alert) =>
          !alert.readAt && isRead(alert) ? { ...alert, readAt } : alert,
        ),
      })),
    },
  )
}

export function useAlertsInbox() {
  const { userId } = useAuth()
  const client = useQueryClient()
  const key = keys.inbox(userId)
  const query = useInfiniteQuery({
    queryKey: key,
    queryFn: async ({ pageParam }) => {
      const page = await alertsApi.inbox(pageParam)
      client.setQueryData(keys.unread(userId), page.unread)
      return page
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled: userId !== null,
    staleTime: 0,
    // Opened again it starts from the newest alert, with one request.
    gcTime: 0,
    retry: false,
  })

  // More unread than when the list was last in step means something arrived since.
  const { data: unread = 0 } = useQuery({ ...unreadQuery(userId), enabled: false })
  const [inStep, setInStep] = useState(Infinity)
  useEffect(() => {
    if (query.data) setInStep(client.getQueryData<number>(keys.unread(userId)) ?? 0)
  }, [query.data, client, userId])

  const readAll = useMutation({
    mutationFn: (upTo: string) => alertsApi.readAll(upTo),
    onSuccess: (result, upTo) => {
      client.setQueryData(keys.unread(userId), result.unread)
      markRead(client, key, (alert) => BigInt(alert.cursor) <= BigInt(upTo))
    },
  })

  return {
    query,
    alerts: query.data?.pages.flatMap((page) => page.items) ?? null,
    unread,
    hasNewer: unread > inStep,
    readAll,
    showNewest: () => {
      client.setQueryData<Inbox>(key, (inbox) =>
        inbox && { pages: inbox.pages.slice(0, 1), pageParams: inbox.pageParams.slice(0, 1) },
      )
      return query.refetch()
    },
    /** An alert that could not be marked simply stays unread. */
    readOne: async (alert: SocialAlert) => {
      if (alert.readAt) return
      try {
        const result = await alertsApi.read(alert.id)
        client.setQueryData(keys.unread(userId), result.unread)
        markRead(client, key, (other) => other.id === alert.id)
      } catch {
        void client.invalidateQueries({ queryKey: keys.unread(userId) })
      }
    },
  }
}

export function useAlertSettings() {
  const { userId } = useAuth()
  return useQuery({
    queryKey: keys.settings(userId),
    queryFn: alertsApi.settings,
    enabled: userId !== null,
    // Telegram and phones are connected outside this screen.
    staleTime: 0,
    retry: false,
  })
}

export function useUpdateAlertSettings() {
  const { userId } = useAuth()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: AlertSettingsUpdate) => alertsApi.updateSettings(body),
    onSuccess: (settings) => client.setQueryData(keys.settings(userId), settings),
  })
}

export function useFollowedTraders() {
  const { userId } = useAuth()
  return useQuery({
    queryKey: keys.traders(userId),
    queryFn: async () => (await alertsApi.traders()).items,
    enabled: userId !== null,
    // Following happens on the cards, so opening the list always looks again.
    staleTime: 0,
    retry: false,
  })
}

export function useTraderAlerts(traderId: string) {
  const { userId } = useAuth()
  return useQuery({
    queryKey: keys.trader(userId, traderId),
    queryFn: () => alertsApi.trader(traderId),
    enabled: userId !== null,
    // Unfollowing forgets the choice, so an earlier answer must not come back.
    gcTime: 0,
    retry: false,
  })
}

/** Takes a trader out of the list after an unfollow. */
export function useDropTrader() {
  const { userId } = useAuth()
  const client = useQueryClient()
  return (traderId: string) =>
    client.setQueryData<TraderAlerts[]>(keys.traders(userId), (list) =>
      list?.filter((trader) => trader.traderId !== traderId),
    )
}

/**
 * The choice for one trader. Arrow keys walk through every option, so requests go
 * out one at a time and a choice that was already replaced is never sent.
 */
export function useFollowMode(traderId: string, saved: FollowMode | null) {
  const { userId } = useAuth()
  const client = useQueryClient()
  const [wanted, setWanted] = useState<FollowMode | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isSaved, setIsSaved] = useState(false)
  const turn = useRef(0)
  const queue = useRef<Promise<void>>(Promise.resolve())

  const choose = (mode: FollowMode) => {
    const mine = ++turn.current
    setWanted(mode)
    setError(null)
    setIsSaved(false)
    queue.current = queue.current.then(async () => {
      if (mine !== turn.current) return
      try {
        const view = await alertsApi.setTrader(traderId, mode)
        client.setQueryData(keys.trader(userId, traderId), view)
        client.setQueryData<TraderAlerts[]>(keys.traders(userId), (list) =>
          list?.map((trader) => (trader.traderId === traderId ? view : trader)),
        )
        if (mine === turn.current) setIsSaved(true)
      } catch (cause) {
        if (mine !== turn.current) return
        setError(alertsError(cause, "Couldn't save that. Try again."))
        setWanted(null)
      }
    })
  }

  return { mode: wanted ?? saved, choose, error, isSaved }
}

export function useTokenAlerts() {
  const { userId } = useAuth()
  return useQuery({
    queryKey: keys.tokens(userId),
    queryFn: async () => (await alertsApi.tokens()).items,
    enabled: userId !== null,
    staleTime: 0,
    retry: false,
  })
}

export function useSaveTokenAlert() {
  const { userId } = useAuth()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: TokenAlertUpdate) => alertsApi.saveToken(body),
    onSuccess: (saved) =>
      client.setQueryData<TokenAlert[]>(keys.tokens(userId), (list) =>
        list?.some((alert) => alert.id === saved.id)
          ? list.map((alert) => (alert.id === saved.id ? saved : alert))
          : list && [saved, ...list],
      ),
  })
}

export function useRemoveTokenAlert() {
  const { userId } = useAuth()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => alertsApi.removeToken(id),
    onSuccess: (_result, id) =>
      client.setQueryData<TokenAlert[]>(keys.tokens(userId), (list) =>
        list?.filter((alert) => alert.id !== id),
      ),
  })
}

/** The Copy Trading screen, which is a tab on the desk and under More on phones. */
export function useOpenCopyTrading() {
  const { setActiveTab } = useBottomTab()
  return () => {
    setActiveTab('copy-trading')
    requestMobileTab('more')
  }
}
