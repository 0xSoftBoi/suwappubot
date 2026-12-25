import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import type { CreateDCAParams } from '../types/api'

export function useDCA() {
  const queryClient = useQueryClient()
  const { isAuthenticated } = useAuth()

  const config = useQuery({
    queryKey: ['dca-config'],
    queryFn: () => api.getDCAConfig(),
    enabled: isAuthenticated,
    staleTime: 60_000,
  })

  const orders = useQuery({
    queryKey: ['dca-orders'],
    queryFn: () => api.getDCAOrders(),
    enabled: isAuthenticated,
    staleTime: 30_000,
    refetchInterval: 60_000,
  })

  // Nothing here is optimistic: a plan spends money, so the screen changes only
  // once the server has confirmed. Refetch after errors too, since a request
  // that timed out may still have gone through.
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['dca-orders'] })
  }

  const createOrder = useMutation({
    mutationFn: (params: CreateDCAParams) => api.createDCAOrder(params),
    onSettled: refresh,
  })

  const cancelOrder = useMutation({
    mutationFn: (orderId: string) => api.cancelDCAOrder(orderId),
    onSettled: refresh,
  })

  const pauseOrder = useMutation({
    mutationFn: (orderId: string) => api.pauseDCAOrder(orderId),
    onSettled: refresh,
  })

  const resumeOrder = useMutation({
    mutationFn: (orderId: string) => api.resumeDCAOrder(orderId),
    onSettled: refresh,
  })

  return { config, orders, createOrder, cancelOrder, pauseOrder, resumeOrder }
}
