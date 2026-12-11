import { useEffect, useState } from 'react'
import { useQuery, type QueryKey, type UseQueryOptions, type UseQueryResult } from '@tanstack/react-query'
import { useHasBankCredential } from '../../lib/bankAuth'

/**
 * `useQuery` for bank data: stays idle until a bank credential exists (Telegram initData, or local dev),
 * so signed-out visits do not fire doomed 401s before BankShell shows "Open in Telegram".
 */
export function useBankQuery<TQueryFnData = unknown, TError = Error, TData = TQueryFnData, TKey extends QueryKey = QueryKey>(
  options: UseQueryOptions<TQueryFnData, TError, TData, TKey>,
): UseQueryResult<TData, TError> {
  const cred = useHasBankCredential()
  const e = options.enabled
  const enabled = typeof e === 'function' ? ((q: never) => cred && (e as (q: never) => boolean)(q)) : cred && (e ?? true)
  // Bank data re-checks itself when the app returns to the foreground (Telegram fires visibilitychange) and when the network comes back.
  return useQuery<TQueryFnData, TError, TData, TKey>({ refetchOnWindowFocus: true, refetchOnReconnect: true, ...options, enabled } as UseQueryOptions<TQueryFnData, TError, TData, TKey>)
}

/** Age in whole minutes of a query's data (null when there is none). Re-renders each minute. */
export function useDataAgeMinutes(updatedAt: number | undefined): number | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t) }, [])
  return updatedAt ? Math.max(0, Math.floor((now - updatedAt) / 60_000)) : null
}

/** "just now" / "2 min ago" / "3 h ago" / "2 d ago" from an ISO time. */
export function agoText(iso: string | null | undefined, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return ''
  const m = Math.max(0, Math.floor((now - t) / 60_000))
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`
}
