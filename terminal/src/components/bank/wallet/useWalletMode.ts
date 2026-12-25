import { useQuery } from '@tanstack/react-query'
import { bank } from '../../../lib/bankApi'
import { bankMode } from '../../../lib/bankAuth'
import { useBankSession } from '../../../hooks/bank/useBankSession'

/** Wallet session AND whether it has a Suwappu account (accounts query, not the display name alone). */
export function useWalletMode() {
  const s = useBankSession()
  const isWalletSession = bankMode() === 'web' && s.status === 'authed' && s.authMethod === 'wallet'
  const q = useQuery({ queryKey: ['wallet', 'has-account'], enabled: isWalletSession, staleTime: 30_000, retry: false, queryFn: async () => (await bank.accounts()).accounts.some((a) => a.selectable !== false) })
  const hasAccount = isWalletSession ? (q.data ?? !s.walletOnly) : false
  return { isWalletSession, hasAccount, walletOnly: isWalletSession && !hasAccount }
}

