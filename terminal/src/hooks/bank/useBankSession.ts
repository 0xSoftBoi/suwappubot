import { bankMode, useBankSessionState } from '../../lib/bankAuth'

export interface BankSessionView {
  source: 'miniapp' | 'web' | null
  user: { displayName: string; handle?: string } | null
  approvalsRequired: boolean
  sessionExpiresAt: string | null
  /** unknown = web session not checked yet (show nothing, not a signed-out flash). */
  status: 'unknown' | 'authed' | 'signedout'
  expiredNote: boolean
}

/** Who is signed in and how. Mini App: source 'miniapp' (no session call is made, behaviour unchanged). Web: from GET /bank/app/session. */
export function useBankSession(): BankSessionView {
  const st = useBankSessionState()
  if (bankMode() === 'miniapp') return { source: 'miniapp', user: null, approvalsRequired: false, sessionExpiresAt: null, status: 'authed', expiredNote: false }
  return {
    source: st.session?.source ?? null,
    user: st.session?.user ?? null,
    approvalsRequired: st.session?.approvalsRequired ?? true,
    sessionExpiresAt: st.session?.sessionExpiresAt ?? null,
    status: st.status,
    expiredNote: st.expiredNote,
  }
}
