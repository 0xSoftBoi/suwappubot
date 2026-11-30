import { useBankQuery as useQuery } from './useBankQuery'
import { bank } from '../../lib/bankApi'

const TERMINAL = new Set(['confirmed', 'failed', 'reversed'])

/** Polls GET /transfers/:id every 2.5s until confirmed/failed/reversed. */
export function useTransferPoll(transferId: string | null | undefined) {
  return useQuery({
    queryKey: ['bank', 'transfer', transferId],
    queryFn: async () => (await bank.getTransfer(transferId as string)).transfer,
    enabled: !!transferId,
    refetchInterval: (q) => {
      const s = q.state.data?.status
      if (s && TERMINAL.has(s)) return false
      // Keep polling through errors with backoff (5s -> 20s) so a pending transfer never goes stale for good.
      return q.state.status === 'error' ? Math.min(20000, 2500 * 2 ** Math.min(3, q.state.fetchFailureCount)) : 2500
    },
    retry: 2,
  })
}

export const isTerminalTransfer = (s?: string) => !!s && TERMINAL.has(s)
