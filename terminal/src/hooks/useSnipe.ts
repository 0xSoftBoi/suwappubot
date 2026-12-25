import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import type { SnipeConfigUpdate, SnipePreviewParams } from '../types/api'

const CONFIG_KEY = ['snipe', 'config'] as const
const ORDERS_KEY = ['snipe', 'orders'] as const

const IN_FLIGHT = new Set(['pending', 'executing', 'submitted', 'unknown'])

/** User-facing text of a failed request, or `fallback` when it carries none. */
export function snipeErrorText(error: unknown, fallback: string): string {
  const detail = (error as { detail?: unknown } | null)?.detail
  return typeof detail === 'string' && detail ? detail : fallback
}

export function useSnipeConfig(enabled: boolean) {
  return useQuery({
    queryKey: CONFIG_KEY,
    queryFn: () => api.getSnipeConfig(),
    enabled,
    staleTime: 30_000,
  })
}

export function useUpdateSnipeConfig() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (params: SnipeConfigUpdate) => api.updateSnipeConfig(params),
    onSuccess: (config) => queryClient.setQueryData(CONFIG_KEY, config),
  })
}

export function useSnipeLaunches(enabled: boolean) {
  return useQuery({
    queryKey: ['snipe', 'launches'],
    queryFn: () => api.getSnipeLaunches(),
    enabled,
    staleTime: 5_000,
    refetchInterval: 15_000,
  })
}

// Shown when the launch detector isn't running where this request lands. Shares
// the Discovery tab's cache entry.
export function useNewestSolanaPairs(enabled: boolean) {
  return useQuery({
    queryKey: ['pulse-final-stretch'],
    queryFn: () => api.getFinalStretch(30),
    enabled,
    staleTime: 15_000,
    refetchInterval: 30_000,
  })
}

export function useSnipeOrders(enabled: boolean) {
  return useQuery({
    queryKey: ORDERS_KEY,
    queryFn: () => api.getSnipeOrders(),
    enabled,
    staleTime: 3_000,
    refetchInterval: (query) =>
      query.state.data?.some((order) => IN_FLIGHT.has(order.status)) ? 8_000 : 60_000,
  })
}

export function usePreviewSnipe() {
  return useMutation({ mutationFn: (params: SnipePreviewParams) => api.previewSnipe(params) })
}

export function useCreateSnipe() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (params: {
      previewId: string
      idempotencyKey: string
      acknowledgedRisk: boolean
    }) => api.createSnipeOrder(params),
    // Also after an error: a lost response may still have placed the order.
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ORDERS_KEY })
      queryClient.invalidateQueries({ queryKey: CONFIG_KEY })
    },
  })
}

export function useCancelSnipe() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (orderId: number) => api.cancelSnipeOrder(orderId),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ORDERS_KEY })
      queryClient.invalidateQueries({ queryKey: CONFIG_KEY })
    },
  })
}
