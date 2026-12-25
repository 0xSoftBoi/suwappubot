import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import type { PerpsExecuteParams, PerpsTpSlParams } from '../types/api'

// HyperLiquid connection status for the signed-in user. Gates the perps order
// ticket: until the user connects their HL API wallet, execution is unavailable
// and the workspace shows a connect prompt instead.
export function usePerpsAccount() {
  const { isAuthenticated } = useAuth()
  return useQuery({
    queryKey: ['perps-account'],
    queryFn: () => api.getPerpsAccount(),
    enabled: isAuthenticated,
    staleTime: 30_000,
  })
}

// Live open positions from HyperLiquid (keyed server-side by the user's HL
// address). Polls so PnL stays fresh while the desk is open.
export function useTerminalPerpsPositions() {
  const { isAuthenticated } = useAuth()
  return useQuery({
    queryKey: ['terminal-perps-positions'],
    queryFn: () => api.getTerminalPerpsPositions(),
    enabled: isAuthenticated,
    staleTime: 8_000,
    refetchInterval: 12_000,
  })
}

export function useConnectPerps() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ apiKey, apiSecret }: { apiKey: string; apiSecret: string }) =>
      api.connectPerps(apiKey, apiSecret),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['perps-account'] })
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-positions'] })
    },
  })
}

export function useExecutePerps() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (params: PerpsExecuteParams) => api.executePerps(params),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-positions'] })
      // A limit order rests as an open order; refresh that list too.
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-orders'] })
    },
  })
}

// Resting (open) HyperLiquid orders for the signed-in user — limit entries and
// TP/SL triggers. Polls so a freshly-placed or filled order updates.
export function useTerminalPerpsOrders() {
  const { isAuthenticated } = useAuth()
  return useQuery({
    queryKey: ['terminal-perps-orders'],
    queryFn: () => api.getTerminalPerpsOrders(),
    enabled: isAuthenticated,
    staleTime: 8_000,
    refetchInterval: 12_000,
  })
}

export function useCancelPerpsOrder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ market, orderId }: { market: string; orderId: string }) =>
      api.cancelPerpsOrder(market, orderId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-orders'] })
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-positions'] })
    },
  })
}

export function useSetPerpsTpSl() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (params: PerpsTpSlParams) => api.setPerpsTpSl(params),
    // Settled, not success: a failed change may have moved one of two levels.
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-orders'] })
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-positions'] })
    },
  })
}

export function useClosePerps() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ positionId, percent }: { positionId: number; percent?: number }) =>
      api.closePerps(positionId, percent),
    onSuccess: () => {
      // A full close also cancels the position's TP/SL triggers.
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-orders'] })
      queryClient.invalidateQueries({ queryKey: ['terminal-perps-positions'] })
    },
  })
}
