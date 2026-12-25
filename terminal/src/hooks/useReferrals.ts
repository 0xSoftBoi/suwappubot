import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import type { ReferralClaimResult } from '../types/api'

export function useReferralStats() {
  const { isAuthenticated } = useAuth()

  return useQuery({
    queryKey: ['referrals', 'stats'],
    queryFn: () => api.getReferralStats(),
    enabled: isAuthenticated,
    staleTime: 30_000,
    refetchInterval: 60_000,
  })
}

export function useClaimReferralRewards() {
  const qc = useQueryClient()
  const { needsTradingProof } = useAuth()

  return useMutation({
    // Resending a money request is the user's decision, never the client's.
    retry: false,
    mutationFn: async (): Promise<ReferralClaimResult> => {
      if (needsTradingProof) {
        throw {
          status: 403,
          detail: 'Reconnect with a wallet, passkey, or Telegram before claiming.',
        }
      }
      try {
        return await api.claimReferralRewards()
      } catch (error) {
        const e = error as { status?: number; detail?: unknown }
        // The API explains every refusal with a structured detail.
        if (e.detail && typeof e.detail === 'object' && 'status' in e.detail) {
          return e.detail as ReferralClaimResult
        }
        // Lost response or gateway failure: the claim may or may not have run.
        if (!e.status || e.status >= 500) return { status: 'unknown' }
        throw error
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['referrals'] })
      qc.invalidateQueries({ queryKey: ['wallet-summary'] })
      qc.invalidateQueries({ queryKey: ['portfolio'] })
    },
  })
}

export function useReferralsList() {
  const { isAuthenticated } = useAuth()

  return useQuery({
    queryKey: ['referrals', 'list'],
    queryFn: () => api.getReferralsList(),
    enabled: isAuthenticated,
    staleTime: 60_000,
  })
}

export function useReferralLeaderboard() {
  const { isAuthenticated } = useAuth()

  return useQuery({
    queryKey: ['referrals', 'leaderboard'],
    queryFn: () => api.getReferralLeaderboard(),
    enabled: isAuthenticated,
    staleTime: 60_000,
    refetchInterval: 120_000,
  })
}
