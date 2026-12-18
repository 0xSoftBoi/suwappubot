import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { api } from '../lib/api'
import { waitForIntent } from '../lib/intentDelay'
import type { SwapQuoteRequest } from '../types/api'
import { track, errCode, type SizeBucket } from '../lib/track'

export function useSwapQuote(
  request: Partial<SwapQuoteRequest> | null,
  enabled = true,
  // Analytics only: pass the sizeBucket to emit quote_* funnel events. Omit for background price probes.
  analytics?: { sizeBucket: SizeBucket }
) {
  const isValidRequest = useMemo(() => {
    if (!request) return false
    const { fromToken, toToken, fromChain, toChain, amount } = request
    if (!fromToken || !toToken || !fromChain || !toChain || !amount) return false
    const amountNum = parseFloat(amount)
    if (isNaN(amountNum) || amountNum <= 0) return false
    if (fromToken === toToken && fromChain === toChain) return false
    return true
  }, [request])

  const queryKey = useMemo(() => {
    if (!request) return ['swap-quote', null]
    return [
      'swap-quote',
      request.fromToken,
      request.toToken,
      request.fromChain,
      request.toChain,
      request.amount,
      request.slippage,
    ]
  }, [request])

  return useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      await waitForIntent(signal)
      const req = request as SwapQuoteRequest
      const a = analytics && { chain: req.fromChain, crossChain: req.fromChain !== req.toChain, sizeBucket: analytics.sizeBucket }
      if (a) track({ e: 'quote_requested', p: a })
      try {
        const q = await api.getSwapQuote(req, signal)
        if (a) track({ e: 'quote_received', p: a })
        return q
      } catch (err) {
        if (a && !signal?.aborted) track({ e: 'quote_failed', p: { ...a, code: errCode(err) } })
        throw err
      }
    },
    enabled: enabled && isValidRequest,
    staleTime: 10_000,
    gcTime: 30_000,
    retry: 1,
    refetchOnWindowFocus: false,
  })
}
