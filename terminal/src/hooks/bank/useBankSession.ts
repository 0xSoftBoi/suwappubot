import { bankMode, useBankSessionState } from '../../lib/bankAuth'

export interface BankSessionView {
  source: 'miniapp' | 'web' | null
  user: { displayName: string; handle?: string } | null
  approvalsRequired: boolean
  sessionExpiresAt: string | null
  /** unknown = web session not checked yet (show nothing, not a signed-out flash). */
  status: 'unknown' | 'authed' | 'signedout'
  expiredNote: boolean
  endedNote: string | null
  authMethod: 'telegram' | 'wallet'
  walletAddress: string | null
  walletChainId: number | null
  approvalMethod: 'telegram' | 'wallet'
  /** Wallet session with no Suwappu account yet (non-custodial "Your wallet" mode only). */
  walletOnly: boolean
  telegramName: string | null
}

/** Who is signed in and how. Mini App: source 'miniapp' (no session call is made, behaviour unchanged). Web: from GET /bank/app/session. */
export function useBankSession(): BankSessionView {
  const st = useBankSessionState()
  const se = st.session
  if (bankMode() === 'miniapp') return { source: 'miniapp', user: null, approvalsRequired: false, sessionExpiresAt: null, status: 'authed', expiredNote: false, endedNote: null, authMethod: 'telegram', walletAddress: null, walletChainId: null, approvalMethod: 'telegram', walletOnly: false, telegramName: null }
  return {
    source: st.session?.source ?? null,
    user: st.session?.user ?? null,
    approvalsRequired: st.session?.approvalsRequired ?? true,
    sessionExpiresAt: st.session?.sessionExpiresAt ?? null,
    status: st.status,
    expiredNote: st.expiredNote,
    endedNote: st.endedNote ?? null,
    authMethod: se?.authMethod ?? 'telegram',
    walletAddress: se?.walletAddress ?? null,
    walletChainId: se?.walletChainId ?? null,
    approvalMethod: se?.approvalMethod ?? 'telegram',
    walletOnly: se?.source === 'web' && se?.authMethod === 'wallet' && se?.hasAccount !== true,
    telegramName: se?.telegramName ?? null,
  }
}
