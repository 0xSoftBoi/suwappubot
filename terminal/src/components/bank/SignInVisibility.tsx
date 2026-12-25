import { useEffect, useState, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { BankApiError, bankSession, type SignedInBrowser } from '../../lib/bankApi'
import { loadSession, markSignedOut, bankMode, DEV_BYPASS, useBankSessionState } from '../../lib/bankAuth'
import { useBankSession } from '../../hooks/bank/useBankSession'
import { Button, ErrorState, EmptyState, Sheet, SkeletonList } from './ui'

/** Tiny store so the notice, the session bar and the shell all open the one panel. */
type Panel = { open: boolean; confirm: 'others' | null }
let panel: Panel = { open: false, confirm: null }
const subs = new Set<() => void>()
const setPanel = (p: Panel) => { panel = p; subs.forEach((f) => f()) }
export const openSignedInBrowsers = (confirm: 'others' | null = null) => setPanel({ open: true, confirm })
const usePanel = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f) } }, () => panel, () => panel)

/** Short human label from a user agent: "Chrome on Mac". No library; unknown strings become "Unknown browser". */
export function browserLabel(ua: string | null | undefined): string {
  if (!ua) return 'Unknown browser'
  // The server already stores a reduced label ("Safari on macOS"); a raw UA always has a slash or parenthesis. Pass labels through.
  if (ua.length <= 40 && !/[/();]/.test(ua)) return ua
  const b =/Edg(?:e|A|iOS)?\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : null
  const o = /iPhone|iPad|iPod/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : null
  if (!b && !o) return 'Unknown browser'
  return b && o ? `${b} on ${o}` : (b ?? `Browser on ${o}`)
}

export function ago(iso: string | null | undefined, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return 'at an unknown time'
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60); if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`
  const h = Math.round(m / 60); if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`
  const d = Math.round(h / 24); return d < 30 ? `${d} day${d === 1 ? '' : 's'} ago` : new Date(t).toLocaleDateString()
}

const RECENT_MS = 24 * 3600 * 1000
const ackKey = 'bk-signin-ack'
const readAck = () => { try { return sessionStorage.getItem(ackKey) } catch { return null } }
const writeAck = (v: string) => { try { sessionStorage.setItem(ackKey, v) } catch { /* private mode: dismissal lasts until reload */ } }

const methodName = (m: string | undefined) => (m === 'wallet' ? 'Wallet' : 'Telegram')

/** Calm, dismissible notice under the session bar. Dismissal is per sign-in; a newer sign-in shows it again. */
export function SignInNotice() {
  const st = useBankSessionState()
  const se = st.session
  const [ack, setAck] = useState<string | null>(readAck)
  if (bankMode() !== 'web' || DEV_BYPASS || st.status !== 'authed' || se?.source !== 'web') return null
  const others = se.otherActiveSessions ?? 0
  const last = se.lastSignIn ?? null
  const lastMs = last ? Date.parse(last.at) : NaN
  const fresh = !!last && Number.isFinite(lastMs) && Date.now() - lastMs < RECENT_MS && browserLabel(last.userAgent) !== browserLabel(navigator.userAgent)
  if (others <= 0 && !fresh) return null
  const key = `${last?.at ?? 'none'}|${others}`
  if (ack === key) return null
  const dismiss = () => { writeAck(key); setAck(key) }
  return (
    <section aria-label="Sign-in notice" className="shrink-0 mx-4 mt-3 mb-3 min-[900px]:mx-5 rounded-[var(--bk-r-surface)] border border-[var(--bk-line)] bg-[var(--bk-raised)] px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 text-[14px] leading-5">
          {others > 0 && <p className="font-medium">Also signed in on {others} other browser{others === 1 ? '' : 's'}</p>}
          {fresh && last && <p className={others > 0 ? 'mt-0.5 text-[var(--bk-ink-2)]' : 'font-medium'}>New sign-in {ago(last.at)} from {browserLabel(last.userAgent)}{last.ip ? `, ${last.ip}` : ''}</p>}
          <p className="mt-0.5 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">If that wasn't you, sign out everywhere else.</p>
        </div>
        <button type="button" onClick={dismiss} aria-label="Dismiss" className="bk-focus -mr-2 -mt-1 grid h-11 w-11 shrink-0 place-items-center rounded-[12px] text-[20px] leading-none text-[var(--bk-ink-2)] hover:bg-[var(--bk-sunk)]">×</button>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2">
        <Button variant="text" onClick={() => openSignedInBrowsers(null)}>Review</Button>
        <Button variant="destructive" onClick={() => openSignedInBrowsers('others')}>Sign out everywhere else</Button>
      </div>
    </section>
  )
}

/** Mounted once in the shell. */
export function SignedInBrowsersHost() {
  const p = usePanel()
  const s = useBankSession()
  if (!p.open || s.source !== 'web' || s.status !== 'authed') return null
  return <BrowsersSheet confirm0={p.confirm} approval={s.authMethod === 'wallet' && s.approvalMethod === 'wallet' ? 'from your wallet' : 'in Telegram'} />
}

function BrowsersSheet({ confirm0, approval }: { confirm0: 'others' | null; approval: string }) {
  const qc = useQueryClient()
  const [rows, setRows] = useState<SignedInBrowser[] | null>(null)
  const [err, setErr] = useState<unknown>(null)
  const [confirm, setConfirm] = useState<'others' | { id: string } | null>(confirm0)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const close = () => setPanel({ open: false, confirm: null })
  const gone = (e: unknown) => {
    if (e instanceof BankApiError && e.status === 401) { qc.clear(); markSignedOut({ note: true }); close(); return true }
    return false
  }
  const load = () => {
    setErr(null)
    bankSession.sessions().then(setRows).catch((e) => { if (!gone(e)) setErr(e) })
  }
  useEffect(load, []) // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true); setNote(null)
    try { await fn(); setConfirm(null); setNote(done); await loadSession(bankSession.get); load() } catch (e) { if (!gone(e)) { setConfirm(null); setNote("That didn't go through. Nothing was changed. Try again.") } }
    setBusy(false)
  }
  const others = (rows ?? []).filter((r) => !r.current)
  const target = confirm && confirm !== 'others' ? rows?.find((r) => r.id === confirm.id) : null
  if (confirm) {
    const all = confirm === 'others'
    return (
      <Sheet title={all ? 'Sign out everywhere else?' : 'Sign out this browser?'} onClose={() => setConfirm(null)} dismissible={!busy}
        footer={<div className="flex flex-col gap-2">
          <Button variant="destructive-filled" loading={busy} onClick={() => void act(() => (all ? bankSession.revokeOthers() : bankSession.revoke((confirm as { id: string }).id)), all ? 'Signed out everywhere else.' : 'That browser was signed out.')}>{all ? 'Sign out everywhere else' : 'Sign out'}</Button>
          <Button variant="secondary" disabled={busy} onClick={() => setConfirm(null)}>Keep signed in</Button>
        </div>}>
        <p className="text-[15px] leading-[22px] text-[var(--bk-ink-2)]">{all ? 'Every other browser will be signed out right away. This one stays signed in.' : `${target ? browserLabel(target.ua) : 'That browser'} will be signed out right away.`}</p>
      </Sheet>
    )
  }
  return (
    <Sheet title="Signed-in browsers" onClose={close} stickyFooter
      footer={others.length > 0 ? <div className="flex flex-col"><Button variant="destructive-filled" onClick={() => setConfirm('others')}>Sign out everywhere else</Button></div> : undefined}>
      <p className="px-4 pb-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Signing in never lets anyone move money. Every payment needs its own signature {approval === 'in Telegram' ? 'approval in Telegram' : 'from your wallet'}.</p>
      {note && <p role="status" className="mx-4 mb-2 rounded-[12px] bg-[var(--bk-sunk)] px-3 py-2 text-[13px] leading-[18px]">{note}</p>}
      {err ? <ErrorState what="signed-in browsers" error={err} onRetry={load} />
        : !rows ? <SkeletonList rows={2} />
        : rows.length === 0 || others.length === 0 && rows.length <= 1 ? (
          <>
            {rows.map((r) => <BrowserRow key={r.id} r={r} onOut={() => undefined} />)}
            <EmptyState title="Only this browser is signed in" body="If you sign in somewhere else, it will show up here." />
          </>
        ) : <ul>{rows.map((r) => <BrowserRow key={r.id} r={r} onOut={() => setConfirm({ id: r.id })} />)}</ul>}
    </Sheet>
  )
}

function BrowserRow({ r, onOut }: { r: SignedInBrowser; onOut: () => void }) {
  // Server strings are rendered as text only; the user agent is reduced to a short label and never shown raw.
  return (
    <li className="flex items-center gap-3 px-4 py-3 list-none">
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-[15px] leading-5 font-medium"><span className="truncate">{browserLabel(r.ua)}</span>{r.current && <span className="inline-flex h-5 shrink-0 items-center rounded-[var(--bk-r-pill)] bg-[var(--bk-accent-wash)] px-1.5 text-[12px] leading-4 font-medium">This browser</span>}</p>
        <p className="mt-0.5 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{methodName(r.authMethod)} · signed in {ago(r.createdAt)}{r.ipMasked ? ` · ${r.ipMasked}` : ''}</p>
        {!r.current && <p className="text-[12px] leading-4 text-[var(--bk-ink-3)]">Last active {ago(r.lastSeenAt)}</p>}
      </div>
      {!r.current && <Button variant="destructive" onClick={onOut} aria-label={`Sign out ${browserLabel(r.ua)}`}>Sign out</Button>}
    </li>
  )
}
