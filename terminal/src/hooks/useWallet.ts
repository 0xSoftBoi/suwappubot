import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'
import {
  beginSend,
  classifySendError,
  endSend,
  type SendFailure,
  type SendOutcome,
  type SendParams,
} from '../lib/sendFunds'

// Custodial wallet overview (deposit addresses + balances). Polls so an
// incoming deposit appears without a manual refresh.
export function useWalletSummary(enabled = true) {
  const { isAuthenticated, isExternalWallet } = useAuth()
  return useQuery({
    queryKey: ['wallet-summary'],
    queryFn: () => api.getWalletSummary(),
    // Custodial only — external wallets manage their own funds on-chain.
    enabled: enabled && isAuthenticated && !isExternalWallet,
    staleTime: 10_000,
    refetchInterval: 15_000,
  })
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  throw { message: 'Secure send protection is unavailable in this browser. Nothing was sent.' }
}

/**
 * Send a custodial balance to an outside address.
 *
 * Resolves with `submitted` or `checking` (outcome unknown). Rejects with a
 * SendFailure only when the send definitely did not happen.
 */
export function useSendFunds() {
  const qc = useQueryClient()
  const { needsTradingProof, userId } = useAuth()

  return useMutation<SendOutcome, SendFailure, SendParams>({
    // A repeat is always the user's own decision: no automatic retry, and no
    // queueing while offline to fire later.
    retry: false,
    networkMode: 'always',
    mutationFn: async (params) => {
      // OAuth-only sessions prove account identity, not control of a trading
      // credential. Same boundary as Swap/Perps/Predict; the server enforces it.
      if (needsTradingProof) {
        throw { code: 'proof_required', message: 'Reconnect with a wallet, passkey, or Telegram before sending.' }
      }

      const { key, at } = beginSend(userId, params, newIdempotencyKey)
      const outcome = (kind: SendOutcome['kind'], txHash: string | null): SendOutcome => {
        // Once accepted, the same details later are a new send with a new key.
        // While unknown, the key stays so a repeat can't become a second send.
        if (kind === 'submitted') endSend(key, { forgetKey: true })
        return { kind, key, params, txHash, at }
      }

      try {
        const res = await api.withdrawFunds({ ...params, idempotency_key: key })
        return outcome(res?.ok === true ? 'submitted' : 'checking', res?.txHash ?? null)
      } catch (error) {
        const verdict = classifySendError(error)
        if (verdict.kind !== 'failed') return outcome(verdict.kind, verdict.txHash)
        endSend(key, { forgetKey: verdict.forgetKey })
        throw verdict.failure
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['wallet-summary'] })
      qc.invalidateQueries({ queryKey: ['portfolio'] })
    },
  })
}
