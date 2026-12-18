import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import type { PredictOrderParams } from '../types/api'
import { track, errCode } from '../lib/track'

// The signed-in user's held Polymarket positions (DB-backed, PnL refreshed by
// the predict_monitor service). Drives the Positions panel + claimable surfacing.
export function usePredictionPositions() {
  const { isAuthenticated } = useAuth()
  return useQuery({
    queryKey: ['terminal-predict-positions'],
    queryFn: () => api.getPredictionPositions(),
    enabled: isAuthenticated,
    staleTime: 15_000,
    refetchInterval: 30_000,
  })
}

export function usePlacePredictionOrder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (params: PredictOrderParams) => {
      const t = { venue: 'polymarket', side: params.side === 'BUY' ? ('buy' as const) : ('sell' as const) }
      track({ e: 'predict_order_submitted', p: t })
      try {
        const res = await api.placePredictionOrder(params)
        track({ e: 'predict_order_result', p: { ...t, ok: !!res.ok } })
        if (!res.ok) track({ e: 'error_shown', p: { area: 'predict', code: 'rejected' } })
        return res
      } catch (err) {
        track({ e: 'predict_order_result', p: { ...t, ok: false } })
        track({ e: 'error_shown', p: { area: 'predict', code: errCode(err) } })
        throw err
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['terminal-predict-positions'] })
      queryClient.invalidateQueries({ queryKey: ['prediction-markets'] })
    },
  })
}

// On-chain redemption of a resolved, claimable winning position → pUSD on
// Polygon. Refreshes positions so the redeemed row drops out of "claimable".
export function useRedeemPrediction() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (positionId: number) => api.redeemPrediction(positionId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['terminal-predict-positions'] })
    },
  })
}
