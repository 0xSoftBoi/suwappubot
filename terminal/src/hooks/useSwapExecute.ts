import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { claimSwapRun, failSwapRun, setSwapRunId, updateSwapRun } from '../lib/swapTracker'
import type { SwapExecuteRequest } from '../types/api'

export function useSwapExecute() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (request: SwapExecuteRequest) => {
      const run = claimSwapRun()
      try {
        const result = await api.executeSwap(request)
        updateSwapRun(run, { txHash: result.txHash ?? null })
        setSwapRunId(run, result.swapId)
        return result
      } catch (err) {
        failSwapRun(run, err)
        throw err
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['portfolio'] })
      queryClient.invalidateQueries({ queryKey: ['swap-history'] })
    },
  })
}
