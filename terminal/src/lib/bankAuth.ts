import { useEffect, useSyncExternalStore } from 'react'

/** Signed Telegram WebApp initData, or '' outside Telegram. Mini App bank calls authenticate with this only. */
export function telegramInitData(): string {
  return (typeof window !== 'undefined' && window.Telegram?.WebApp?.initData) || ''
}

/**
 * THE single "inside Telegram" predicate. The SDK script in index.html defines window.Telegram.WebApp (with MainButton, BackButton...)
 * in ordinary browsers too, so object presence means nothing: a real Mini App has non-empty signed initData.
 */
export function isTelegramMiniApp(): boolean { return telegramInitData().length > 0 }

/** window.Telegram.WebApp only inside a real Mini App; undefined in ordinary browsers. */
export function telegramWebApp(): unknown {
  return isTelegramMiniApp() ? window.Telegram?.WebApp : undefined
}

/** Local development hosts (same set the terminal App treats as local). */
export function isLocalHost(): boolean {
  if (typeof window === 'undefined') return false
  const h = window.location.hostname
  return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0'
}

/** Opt-in only: lets `bun run dev` talk to an API running its dev auth bypass (sends X-Dev-User-Id). Off by default so localhost behaves like any browser. */
export const DEV_BYPASS = import.meta.env.VITE_BANK_DEV_BYPASS === '1' && isLocalHost()

export type BankMode = 'miniapp' | 'web'

/**
 * miniapp = Telegram init data present (header `X-Telegram-Init-Data`, exactly as before).
 * web = no init data: cookie session (`credentials: 'include'`, `X-Suwappu-Web: 1`). Init data is never sent in web mode.
 */
export function bankMode(): BankMode {
  return isTelegramMiniApp() ? 'miniapp' : 'web'
}

// ---------------------------------------------------------------- web session store (memory only; the cookie is HttpOnly)

export interface BankSessionInfo {
  source: 'miniapp' | 'web'
  user: { displayName: string; handle?: string }
  approvalsRequired: boolean
  sessionExpiresAt?: string
  /** How this browser signed in. Absent on older servers = 'telegram'. */
  authMethod?: 'telegram' | 'wallet'
  /** Wallet sessions: the signing wallet, fixed for the session's lifetime. */
  walletAddress?: string
  walletChainId?: number
  /** Which way a money action is approved: Mini App (telegram) or an EIP-712 signature (wallet). */
  approvalMethod?: 'telegram' | 'wallet'
  /** Other live browser sessions for this user (web sessions only). */
  otherActiveSessions?: number
  /** The previous sign-in (most recent other session), if any. `ip` is masked by the server. */
  lastSignIn?: { at: string; ip?: string; userAgent?: string; authMethod: 'telegram' | 'wallet' } | null
}
interface SessionState { status: 'unknown' | 'authed' | 'signedout'; session: BankSessionInfo | null; expiredNote: boolean; /** Plain-language reason the session ended (e.g. the wallet changed), shown on the sign-in screen. */ endedNote?: string; /** Session store outage (503 SESSION_UNAVAILABLE): NOT signed out; keep everything and retry. */ unavailable?: boolean }

let state: SessionState = { status: 'unknown', session: null, expiredNote: false }
const subs = new Set<() => void>()
const set = (s: SessionState) => { state = s; subs.forEach((f) => f()) }
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }
const snap = () => state

/** Bank data may be requested: always in the Mini App, in the browser only with a live session. */
export function hasBankCredential(): boolean {
  if (telegramInitData().length > 0) return true
  if (DEV_BYPASS) return true
  return state.status === 'authed'
}

type Listener = () => void
const onSignedOut = new Set<Listener>()
/** Register cleanup to run when the web session ends (e.g. clear the React Query cache). Returns the unregister function. */
export function onBankSignedOut(f: Listener): () => void { onSignedOut.add(f); return () => { onSignedOut.delete(f) } }

/** Called by the transport on any 401 (web mode). The sign-in screen replaces the bank; no data stays on screen. */
export function markSignedOut(opts: { note: boolean }): void {
  if (bankMode() !== 'web' || DEV_BYPASS) return
  const was = state.status
  set({ status: 'signedout', session: null, expiredNote: opts.note && was === 'authed' })
  onSignedOut.forEach((f) => { try { f() } catch { /* never block */ } })
}

/** The connected wallet no longer matches the session wallet: end the session locally (the caller also calls logout). Nothing from the old session stays. */
export function markWalletChanged(): void {
  if (bankMode() !== 'web' || DEV_BYPASS) return
  set({ status: 'signedout', session: null, expiredNote: false, endedNote: 'Wallet changed — sign in again' })
  onSignedOut.forEach((f) => { try { f() } catch { /* never block */ } })
}

/** Approval method of the live session ('telegram' unless the server says wallet). Mini App is always telegram. */
export function currentApprovalMethod(): 'telegram' | 'wallet' {
  return bankMode() === 'web' && state.session?.approvalMethod === 'wallet' ? 'wallet' : 'telegram'
}

export function markSignedIn(session: BankSessionInfo): void { set({ status: 'authed', session, expiredNote: false, unavailable: false }) }

let inflight: Promise<void> | null = null
let lastFetcher: (() => Promise<BankSessionInfo>) | null = null
let retryTimer: ReturnType<typeof setTimeout> | undefined
let retryN = 0
const isUnavailable = (e: unknown) => { const x = e as { status?: number; code?: string } | null; return x?.code === 'SESSION_UNAVAILABLE' || x?.status === 503 }
/** Session store outage: keep the signed-in state and data, show a quiet banner, re-check with backoff (3s doubling to 30s). */
export function markSessionUnavailable(): void {
  if (bankMode() !== 'web' || DEV_BYPASS) return
  if (!state.unavailable) set({ ...state, unavailable: true })
  if (retryTimer || !lastFetcher) return
  const ms = Math.min(3000 * 2 ** retryN, 30000); retryN++
  retryTimer = setTimeout(() => { retryTimer = undefined; if (lastFetcher) void loadSession(lastFetcher) }, ms)
}
/** GET /bank/app/session. 401 means signed out (no note: this is the first look, not an expiry). */
export function loadSession(fetcher: () => Promise<BankSessionInfo>): Promise<void> {
  if (inflight) return inflight
  lastFetcher = fetcher
  inflight = fetcher()
    .then((s) => { retryN = 0; if (s.source === 'web') markSignedIn(s); else set({ status: 'authed', session: s, expiredNote: false }) })
    .catch((e: unknown) => {
      if (isUnavailable(e)) { markSessionUnavailable(); return }
      const st = (e as { status?: number } | null)?.status
      if (st === 401 || st === 403) { if (state.status === 'authed') markSignedOut({ note: true }); else if (state.status === 'unknown') set({ status: 'signedout', session: null, expiredNote: false }) }
      else if (state.status === 'unknown') set({ status: 'signedout', session: null, expiredNote: false })
    })
    .finally(() => { inflight = null })
  return inflight
}

/** Reactive hasBankCredential(): screens that sit ABOVE the shell must re-render when the browser session becomes live. */
export function useHasBankCredential(): boolean {
  useSyncExternalStore(subscribe, snap, snap)
  return hasBankCredential()
}

export function useSessionUnavailable(): boolean { return !!useBankSessionState().unavailable }
export function useBankSessionState(): SessionState { return useSyncExternalStore(subscribe, snap, snap) }

/** Local-only reset after logout (cookie already cleared server side). */
export function resetSession(): void { set({ status: 'signedout', session: null, expiredNote: false }) }

/** Re-checks the session when the tab regains focus and at its expiry time (web mode only). */
export function useSessionWatch(fetcher: () => Promise<BankSessionInfo>): void {
  const st = useBankSessionState()
  useEffect(() => {
    if (bankMode() !== 'web' || DEV_BYPASS) return
    if (st.status === 'unknown') void loadSession(fetcher)
  }, [st.status, fetcher])
  const exp = st.session?.sessionExpiresAt
  useEffect(() => {
    if (bankMode() !== 'web' || st.status !== 'authed') return
    const onVis = () => { if (document.visibilityState === 'visible') void loadSession(fetcher) }
    document.addEventListener('visibilitychange', onVis)
    const ms = exp ? Date.parse(exp) - Date.now() : NaN
    const t = Number.isFinite(ms) ? setTimeout(() => markSignedOut({ note: true }), Math.max(0, Math.min(ms, 2 ** 31 - 1))) : undefined
    return () => { document.removeEventListener('visibilitychange', onVis); if (t) clearTimeout(t) }
  }, [st.status, exp, fetcher])
}
