import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import { optimisticRemoveById } from '../lib/optimistic'
import type { CreateDCAParams } from '../types/api'
import { track } from '../lib/track'

export function useDCA() {
  const queryClient = useQueryClient()
  const { isAuthenticated } = useAuth()

  const orders = useQuery({
    queryKey: ['dca-orders'],
    queryFn: () => api.getDCAOrders(),
    enabled: isAuthenticated,
    staleTime: 30_000,
    refetchInterval: 60_000,
  })

  const createOrder = useMutation({
    mutationFn: (params: CreateDCAParams) => api.createDCAOrder(params),
    onSuccess: () => {
      track({ e: 'dca_created' })
      queryClient.invalidateQueries({ queryKey: ['dca-orders'] })
    },
  })

  const cancelOrder = useMutation({
    mutationFn: (orderId: string) => api.cancelDCAOrder(orderId),
    ...optimisticRemoveById(queryClient, ['dca-orders']),
  })

  const pauseOrder = useMutation({
    mutationFn: (orderId: string) => api.pauseDCAOrder(orderId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['dca-orders'] })
    },
  })

  return { orders, createOrder, cancelOrder, pauseOrder }
}
