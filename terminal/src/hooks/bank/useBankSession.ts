import { bankMode, useBankSessionState, type BankSessionInfo } from '../../lib/bankAuth'

/** The API sends no explicit flag: a wallet-only user's displayName is the short address (0x1234...abcd) and has no handle; an account holder shows a real name. */
const SHORT_ADDR = /^0x[0-9a-f]{4}(\.\.\.|…)[0-9a-f]{4}$/i
const isWalletOnly = (se?: BankSessionInfo | null) => se?.source === 'web' && se?.authMethod === 'wallet' && !se.user?.handle && (!se.user?.displayName || SHORT_ADDR.test(se.user.displayName))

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
    walletOnly: isWalletOnly(se),
    telegramName: se?.source === 'web' && se?.authMethod === 'wallet' && !isWalletOnly(se) ? se.user.displayName : null,
  }
}
