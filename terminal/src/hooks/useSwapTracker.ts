import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getTransactionReceipt } from '@wagmi/core'
import { api } from '../lib/api'
import { config } from '../lib/wagmi'
import { useAuth } from '../contexts/AuthContext'
import { telegramErrorHaptic, telegramSuccessHaptic } from '../lib/telegramHaptics'
import {
  claimSwapTracker,
  dismissSwapTracker,
  forgetStoredSwap,
  useTrackedSwap,
} from '../lib/swapTracker'
import {
  deriveSwapProgress,
  isFinalOutcome,
  type SourceReceipt,
  type SwapOutcome,
} from '../components/swap/swapProgress'

const POLL_MS = 5_000
/** Still open after this long, so a minute-level answer is soon enough. */
const SLOW_AFTER_MS = 30 * 60_000
const SLOW_POLL_MS = 30_000
/** tx_poller stops looking at a swap after 24 hours, so nothing would change. */
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000
const MAX_BACKOFF_MS = 60_000

const SERVER_FINAL = new Set(['completed', 'failed', 'cancelled'])

type ChainId = (typeof config)['chains'][number]['id']
const EVM_CHAIN_IDS: Record<string, ChainId> = {
  ethereum: 1,
  arbitrum: 42161,
  optimism: 10,
  polygon: 137,
  base: 8453,
  avalanche: 43114,
  bsc: 56,
}

function errorStatus(err: unknown): number {
  return err && typeof err === 'object' && 'status' in err
    ? Number((err as { status: unknown }).status) || 0
    : 0
}

/** Signed out, not yours, or gone: asking again gives the same answer. */
function isPermanentError(err: unknown): boolean {
  return [401, 403, 404].includes(errorStatus(err))
}

/**
 * Live progress of the followed swap.
 *
 * The status comes from our own API. React Query pauses both the interval and
 * the retries while the tab is hidden, and one read runs when it comes back.
 */
export function useSwapTracker(describeError: (err: unknown) => string) {
  const { isAuthenticated, userId } = useAuth()
  const queryClient = useQueryClient()
  const tracked = useTrackedSwap()
  const mine =
    isAuthenticated && userId !== null && (tracked.owner === null || tracked.owner === userId)
  const swapId = mine ? tracked.swapId : null
  const ownLive = mine ? tracked.live : null

  useEffect(() => {
    if (isAuthenticated && userId !== null) claimSwapTracker(userId)
  }, [isAuthenticated, userId])

  const statusQuery = useQuery({
    queryKey: ['swap-status', userId, swapId],
    queryFn: () => api.getSwap(swapId as string),
    enabled: swapId !== null,
    staleTime: 0,
    refetchInterval: (query) => {
      const data = query.state.data
      if (isPermanentError(query.state.error)) return false
      if (!data) return POLL_MS
      if (SERVER_FINAL.has(data.status)) return false
      const age = Date.now() - Date.parse(data.createdAt)
      if (age > GIVE_UP_AFTER_MS) return false
      return age > SLOW_AFTER_MS ? SLOW_POLL_MS : POLL_MS
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (query) =>
      !(query.state.data && SERVER_FINAL.has(query.state.data.status)),
    // Keep retrying a transient failure, further apart each time.
    retry: (_count, err) => !isPermanentError(err),
    retryDelay: (attempt, err) => {
      const retryAfter = Number((err as { retryAfter?: unknown } | null)?.retryAfter) || 0
      return Math.max(retryAfter * 1000, Math.min(POLL_MS * 2 ** (attempt + 1), MAX_BACKOFF_MS))
    },
  })
  const server = statusQuery.data ?? null
  const notFound = errorStatus(statusQuery.error) === 404
  // Our server doesn't know the id after all: fall back to the hash we hold.
  const live = notFound && ownLive ? { ...ownLive, unrecorded: true } : ownLive

  // The server reports a bridged swap as one status, so the source leg is read
  // from the chain. It is also the only witness when the swap wasn't recorded.
  const fromChain = server?.fromChain ?? live?.intent.fromToken.chain ?? ''
  const toChain = server?.toChain ?? live?.intent.toToken.chain ?? ''
  const hash = server?.txHash || live?.txHash || ''
  const chainId = EVM_CHAIN_IDS[fromChain]
  const receiptQuery = useQuery({
    queryKey: ['swap-source-receipt', fromChain, hash],
    queryFn: async (): Promise<SourceReceipt> => {
      try {
        const receipt = await getTransactionReceipt(config, {
          hash: hash as `0x${string}`,
          chainId: chainId as ChainId,
        })
        return receipt.status
      } catch (err) {
        if (err instanceof Error && err.name === 'TransactionReceiptNotFoundError') return null
        throw err
      }
    },
    enabled:
      chainId !== undefined &&
      /^0x[0-9a-f]{64}$/i.test(hash) &&
      (fromChain !== toChain || Boolean(live?.unrecorded)) &&
      server?.status !== 'completed',
    staleTime: 0,
    retry: false,
    refetchInterval: (query) => {
      if (query.state.data || (server && SERVER_FINAL.has(server.status))) return false
      const startedAt = server ? Date.parse(server.createdAt) : (live?.startedAt ?? 0)
      if (Date.now() - startedAt > SLOW_AFTER_MS) return MAX_BACKOFF_MS
      return query.state.status === 'error' ? MAX_BACKOFF_MS : 12_000
    },
    refetchIntervalInBackground: false,
  })

  const progress = mine
    ? deriveSwapProgress({
        live,
        server,
        hasId: swapId !== null && !notFound,
        receipt: receiptQuery.data ?? null,
        describeError,
      })
    : null
  const outcome = progress?.outcome ?? null
  const isFinal = outcome !== null && isFinalOutcome(outcome)

  // An id restored after a reload that this account can't read is not theirs.
  const hasLive = live !== null
  useEffect(() => {
    if (notFound && !hasLive) dismissSwapTracker()
  }, [notFound, hasLive])

  useEffect(() => {
    if (swapId && isFinal && tracked.open) forgetStoredSwap(swapId)
  }, [swapId, isFinal, tracked.open])

  // Only a change seen here counts: a swap already settled on load is old news.
  const previous = useRef<SwapOutcome | null>(null)
  useEffect(() => {
    const before = previous.current
    previous.current = outcome
    if (!before || before === 'loading' || !outcome || isFinalOutcome(before)) return
    if (!isFinalOutcome(outcome)) return
    if (outcome === 'completed') telegramSuccessHaptic()
    else if (outcome === 'failed') telegramErrorHaptic()
    void queryClient.invalidateQueries({ queryKey: ['portfolio'] })
    void queryClient.invalidateQueries({ queryKey: ['swap-history'] })
  }, [outcome, queryClient])

  return {
    progress,
    live,
    server,
    open: tracked.open,
    run: tracked.run,
    /** The last read failed; what is on screen may be out of date. */
    offline: statusQuery.failureCount > 0 && !isPermanentError(statusQuery.failureReason),
    signedOut: errorStatus(statusQuery.error) === 401,
  }
}

/** Current time, ticking once a second while something is still running. */
export function useSecondsClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  return now
}
