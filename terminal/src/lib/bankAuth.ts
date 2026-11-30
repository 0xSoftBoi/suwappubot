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
}
interface SessionState { status: 'unknown' | 'authed' | 'signedout'; session: BankSessionInfo | null; expiredNote: boolean }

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

export function markSignedIn(session: BankSessionInfo): void { set({ status: 'authed', session, expiredNote: false }) }

let inflight: Promise<void> | null = null
/** GET /bank/app/session. 401 means signed out (no note: this is the first look, not an expiry). */
export function loadSession(fetcher: () => Promise<BankSessionInfo>): Promise<void> {
  if (inflight) return inflight
  inflight = fetcher()
    .then((s) => { if (s.source === 'web') markSignedIn(s); else set({ status: 'authed', session: s, expiredNote: false }) })
    .catch((e: unknown) => {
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
