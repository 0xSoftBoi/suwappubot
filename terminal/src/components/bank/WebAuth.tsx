import { useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { BankApiError, bankSession, bankWebLogin, type WebLoginStart } from '../../lib/bankApi'
import { markSignedIn, resetSession } from '../../lib/bankAuth'
import { TELEGRAM_BOT_URL } from '../../lib/botLink'
import { useBankSession } from '../../hooks/bank/useBankSession'
import { PersimmonMark } from '../brand/PersimmonLogo'
import { humanError } from './humanError'
import { useAccount } from 'wagmi'
import { useBankConnect, useRememberedWallet } from './wallet/walletHooks'
import { forgetWallet, shortAddr } from './wallet/walletUtil'
import { WalletHelp, WalletSignIn } from './wallet/WalletSignIn'
import { WalletChip, useDisconnectBankWallet } from './wallet/WalletSession'
import { mmss, useCountdown } from './ApprovalPanel'
import { Button, QRTile } from './ui'
import { openSignedInBrowsers } from './SignInVisibility'

type Phase = 'idle' | 'starting' | 'waiting' | 'approved' | 'declined' | 'expired' | 'limited' | 'error'

/** 8-character codes read as XXXX-XXXX; anything else is shown as sent. */
const groupCode = (c: string) => (c.length === 8 && !c.includes('-') ? `${c.slice(0, 4)}-${c.slice(4)}` : c)

const clock = (iso: string | null | undefined) => {
  const d = iso ? new Date(iso) : null
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''
}

/** Brief neutral state while the browser session is being checked: no sign-in flash, no data. */
export function SessionCheck() {
  return <div role="status" aria-label="Checking your session" className="min-h-[100dvh] grid place-items-center"><span aria-hidden className="w-6 h-6 rounded-full border-2 border-[var(--bk-ink-3)] border-r-transparent animate-spin" /></div>
}

/**
 * Browser sign-in: the user approves a short code inside Telegram (no widget, no password). SECURITY: the code shown here must
 * match the one in the Telegram approval screen; the server binds this browser with an HttpOnly cookie, nothing secret lives in JS.
 */
export function SignIn() {
  const sess = useBankSession()
  const qc = useQueryClient()
  const [phase, setPhase] = useState<Phase>('idle')
  const [mode, setMode] = useState<'choose' | 'wallet'>('choose')
  const { status: walletStatus } = useAccount()
  const remembered = useRememberedWallet()
  const connectWallet = useBankConnect()
  const [autoOpen, setAutoOpen] = useState(false)
  const [login, setLogin] = useState<WebLoginStart | null>(null)
  const [problem, setProblem] = useState('')
  const loginRef = useRef<WebLoginStart | null>(null)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const left = useCountdown(phase === 'waiting' ? login?.expiresAt : undefined)

  const start = useCallback(async () => {
    setPhase('starting'); setProblem('')
    try {
      const l = await bankWebLogin.start()
      if (!alive.current) return
      loginRef.current = l; setLogin(l); setPhase('waiting')
    } catch (e) {
      if (!alive.current) return
      if (e instanceof BankApiError && (e.status === 429 || e.code === 'RATE_LIMITED')) setPhase('limited')
      else { setProblem(humanError(e)); setPhase('error') }
    }
  }, [])

  const finish = useCallback(async (id: string) => {
    setPhase('approved')
    // Approved already: never abandon. 429 (throttled) retries with growing backoff for ~1 minute; other network errors 4 times.
    let fails = 0
    let completed = false
    for (let i = 0; i < 12; i++) {
      try {
        if (!completed) { await bankWebLogin.complete(id); completed = true; qc.clear() }
        // Fetch directly (loadSession swallows errors): a failed fetch must surface as an error with a retry, not hang on "Signing you in".
        markSignedIn(await bankSession.get())
        return
      } catch (e) {
        if (!alive.current) return
        if (e instanceof BankApiError && e.code === 'LOGIN_EXPIRED') { setPhase('expired'); return }
        if (e instanceof BankApiError && e.status === 429) { await new Promise((r) => setTimeout(r, Math.min(2000 * (i + 1), 10000))); continue }
        if (e instanceof BankApiError && e.status >= 400 && e.status < 500) { setProblem(humanError(e)); setPhase('error'); return }
        if (++fails >= 4) break
        await new Promise((r) => setTimeout(r, 1200 * fails))
      }
    }
    if (alive.current) { setProblem("Couldn't reach Suwappu Bank. Check your connection and try again."); setPhase('error') }
  }, [qc])

  // Poll every 1.5-3 s while the tab is visible; stop when hidden, check straight away when it comes back.
  useEffect(() => {
    if (phase !== 'waiting' || !login) return
    let stop = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let netFails = 0
    let throttled = 0
    const t0 = Date.now()
    const tick = async () => {
      if (stop || document.visibilityState !== 'visible') return
      try {
        const r = await bankWebLogin.poll(login.loginId)
        netFails = 0; throttled = 0
        if (stop) return
        if (r.status === 'approved') { void finish(login.loginId); return }
        if (r.status === 'declined') { if (r.locked) { setProblem('Too many wrong codes were typed in Telegram, so this sign-in was cancelled. Get a new code.'); setPhase('error') } else setPhase('declined'); return }
        if (r.status === 'expired' || r.status === 'consumed') { setPhase('expired'); return }
      } catch (e) {
        if (stop) return
        if (e instanceof BankApiError && e.status === 429) { throttled++; timer = setTimeout(tick, Math.min(5000 * 2 ** (throttled - 1), 30000)); return }
        if (e instanceof BankApiError && e.status === 404) { setProblem('This sign-in was started in a different window. Get a new code.'); setPhase('error'); return }
        netFails++
        if (netFails >= 5) { setProblem("Couldn't reach Suwappu Bank. Check your connection and try again."); setPhase('error'); return }
      }
      // First 20 s: every 1.5-3 s. After that at least 3 s (3-4.5 s), well under the server's poll quota. One request in flight (sequential).
      timer = setTimeout(tick, Date.now() - t0 < 20000 ? 1500 + Math.random() * 1500 : 3000 + Math.random() * 1500)
    }
    const onVis = () => { if (document.visibilityState === 'visible') { clearTimeout(timer); void tick() } else clearTimeout(timer) }
    document.addEventListener('visibilitychange', onVis)
    timer = setTimeout(tick, 1500)
    return () => { stop = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVis) }
  }, [phase, login, finish])

  // Past the expiry time without an answer from the server: say so (the poll normally says it first).
  useEffect(() => { if (phase === 'waiting' && login && left === 0 && Date.now() > Date.parse(login.expiresAt)) setPhase('expired') }, [phase, login, left])

  const newCode = () => { loginRef.current = null; setLogin(null); void start() }

  return (
    <div className="min-h-[100dvh] px-6 py-10 flex flex-col justify-center">
      <div className={`w-full mx-auto ${phase === 'idle' && mode === 'choose' ? 'max-w-[680px]' : 'max-w-[440px]'}`}>
        <span className="grid place-items-center w-14 h-14 rounded-[16px] bg-[var(--bk-raised)] border border-[var(--bk-line-strong)]">
          <PersimmonMark size={32} palette="sunrise" variant="slice" shell="coin" cutoutMode="none" withGlow={false} leafCount={4} />
        </span>
        <h1 className="bk-display mt-6 text-[28px] leading-9">Sign in to Suwappu Bank</h1>
        {sess.endedNote && phase === 'idle' && <p role="status" className="mt-3 rounded-[var(--bk-r-control)] bg-[var(--bk-raised)] border border-[var(--bk-line-strong)] px-3 py-2.5 text-[14px] leading-5">{sess.endedNote}</p>}
        {sess.expiredNote && phase === 'idle' && <p role="status" className="mt-3 rounded-[var(--bk-r-control)] bg-[var(--bk-raised)] border border-[var(--bk-line-strong)] px-3 py-2.5 text-[14px] leading-5">You've been signed out. Sign in again to pick up where you left off.</p>}

        {phase === 'idle' && mode === 'wallet' && <WalletSignIn autoOpen={autoOpen} onBack={() => { setMode('choose'); setAutoOpen(false) }} />}
        {phase === 'idle' && mode === 'choose' && (
          <>
            <p className="mt-3 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Choose how you want to sign in. No password.</p>
            <div className="mt-6 grid gap-3 min-[640px]:grid-cols-2">
              <section aria-label="Sign in with a wallet" className="flex flex-col rounded-[var(--bk-r-surface)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] p-4">
                <h2 className="text-[17px] leading-6 font-semibold">Wallet</h2>
                <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">MetaMask, Coinbase, OKX, Ledger and more. Signing in is free and does not move funds.</p>
                {remembered && walletStatus !== 'connected' ? (
                  <>
                    <Button block className="mt-4" onClick={() => { setAutoOpen(false); setMode('wallet'); void connectWallet(remembered.connector).catch(() => {}) }}>Continue with {remembered.connector.name} <span className="bk-mono ml-1 opacity-80">{shortAddr(remembered.address)}</span></Button>
                    <button type="button" className="bk-focus mt-1 min-h-[44px] w-full text-[14px] font-semibold text-[var(--bk-accent)]" onClick={() => { forgetWallet(); setAutoOpen(true); setMode('wallet') }}>Use a different wallet</button>
                  </>
                ) : <Button block className="mt-4" onClick={() => { setAutoOpen(walletStatus !== 'connected'); setMode('wallet') }}>Connect wallet</Button>}
                <WalletHelp />
              </section>
              <section aria-label="Sign in with Telegram" className="flex flex-col rounded-[var(--bk-r-surface)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] p-4">
                <h2 className="text-[17px] leading-6 font-semibold">Telegram</h2>
                <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">You get a short code here and approve it in Telegram.</p>
                <div className="mt-auto pt-4"><Button block onClick={() => void start()}>Sign in with Telegram</Button></div>
              </section>
            </div>
          </>
        )}
        {phase === 'starting' && <p role="status" className="mt-6 text-[15px] text-[var(--bk-ink-2)]">Getting your code…</p>}

        {(phase === 'waiting' || phase === 'approved') && login && (
          <div className="mt-6">
            <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Your code</p>
            <p aria-label={`Your code is ${login.code.replace(/-/g, '').split('').join(' ')}`} className="bk-mono mt-1 text-[40px] leading-[52px] font-semibold tracking-[0.12em] break-all">{groupCode(login.code)}</p>
            <div className="mt-4 flex items-start gap-4">
              <div className="shrink-0"><QRTile value={login.deepLink} label="QR code that opens this sign-in in Telegram" size={132} /></div>
              <div className="min-w-0 flex-1">
                {phase === 'waiting'
                  ? <p role="status" className="flex items-center gap-2 text-[14px] leading-5 text-[var(--bk-pending)]"><span aria-hidden className="w-3.5 h-3.5 shrink-0 rounded-full border-2 border-current border-r-transparent animate-spin" />Waiting for Telegram</p>
                  : <p role="status" className="text-[14px] leading-5 font-medium text-[var(--bk-in)]">Approved. Signing you in…</p>}
                {phase === 'waiting' && <p className="mt-1 text-[13px] leading-[18px] tabular-nums text-[var(--bk-ink-2)]">Code expires in {mmss(left)}</p>}
                <a href={login.deepLink} target="_blank" rel="noreferrer" className="bk-press bk-focus mt-3 flex h-12 items-center justify-center rounded-[var(--bk-r-control)] bg-[var(--bk-accent)] px-4 text-[15px] font-semibold text-[var(--bk-on-accent)] hover:bg-[var(--bk-accent-press)]">Open Telegram</a>
              </div>
            </div>
            <p className="mt-5 text-[14px] leading-5 text-[var(--bk-ink-2)]">Open Telegram and type this code when asked, then approve. <strong className="font-semibold text-[var(--bk-ink)]">Never approve a code someone else sent you.</strong></p>
          </div>
        )}

        {phase === 'declined' && <Outcome tone="fail" text="You declined this sign-in in Telegram. Nobody was signed in." action="Get a new code" onAction={newCode} />}
        {phase === 'expired' && <Outcome tone="pending" text="This code expired. Nobody was signed in." action="Get a new code" onAction={newCode} />}
        {phase === 'limited' && <Outcome tone="pending" text="Too many sign-in attempts. Wait a few minutes and try again." action="Try again" onAction={() => void start()} />}
        {phase === 'error' && <Outcome tone="fail" text={problem || "Couldn't reach Suwappu Bank. Check your connection and try again."} action="Get a new code" onAction={newCode} />}

        <div className="mt-8 flex flex-col gap-1 text-center">
          <a href={TELEGRAM_BOT_URL} className="bk-focus self-center min-h-[44px] inline-flex items-center px-2 text-[14px] font-semibold text-[var(--bk-accent)]">Open the Mini App in Telegram</a>
        </div>
      </div>
    </div>
  )
}

function Outcome({ tone, text, action, onAction }: { tone: 'fail' | 'pending'; text: string; action: string; onAction: () => void }) {
  return (
    <div className="mt-6">
      <p role="alert" className={`rounded-[var(--bk-r-control)] px-3 py-2.5 text-[14px] leading-5 ${tone === 'fail' ? 'bg-[var(--bk-fail-wash)] text-[var(--bk-fail)]' : 'bg-[var(--bk-pending-wash)] text-[var(--bk-pending)]'}`}>{text}</p>
      <Button block className="mt-4" onClick={onAction}>{action}</Button>
    </div>
  )
}

/** Name, handle, session end, Log out. `top` = desktop top bar; `card` = More/Settings on a phone-width browser. */
export function SessionBar({ variant }: { variant: 'top' | 'card' }) {
  const s = useBankSession()
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const dropWallet = useDisconnectBankWallet()
  if (s.source !== 'web' || s.status !== 'authed' || !s.user) return null
  const until = clock(s.sessionExpiresAt)
  const logout = async () => {
    setBusy(true); setFailed(false)
    try { await bankSession.logout() } catch (e) {
      // Only a 401 (already signed out) lets this browser leave without the server confirming; anything else keeps the session shown.
      if (!(e instanceof BankApiError && e.status === 401)) { setBusy(false); setFailed(true); return }
    }
    qc.clear(); resetSession()
    if (s.authMethod === 'wallet') await dropWallet() // the bank's own wagmi session only
  }
  const failNote = failed && (
    <p role="alert" className="text-[12px] leading-4 text-[var(--bk-fail)]">Couldn't sign out. Try again, or use "Sign out everywhere" from Telegram.</p>
  )
  const wallet = s.authMethod === 'wallet'
  const approveWhere = wallet && s.approvalMethod === 'wallet' ? 'in your wallet' : 'in Telegram'
  const who = wallet ? <WalletChip compact /> : <><span className="font-medium text-[var(--bk-ink)]">{s.user.displayName}</span>{s.user.handle && <span className="text-[var(--bk-ink-2)]"> @{s.user.handle.replace(/^@/, '')}</span>}</>
  if (variant === 'top') {
    return (
      <>
        <span className="hidden min-[1180px]:inline text-[12px] leading-4 text-[var(--bk-ink-3)]">Money moves need your approval {approveWhere}</span>
        <span className="flex flex-col items-end leading-4"><span className="text-[13px] leading-[18px]">{who}</span>{until && <span className="text-[12px] leading-4 text-[var(--bk-ink-2)]">Signed in on this browser until {until}</span>}</span>
        {failNote}
        <Button variant="text" className="!min-h-9 !px-2 !text-[13px]" onClick={() => openSignedInBrowsers()}>Signed-in browsers</Button>
        <Button variant="secondary" className="!h-9 !px-3 !text-[13px]" disabled={busy} onClick={() => void logout()}>Log out</Button>
      </>
    )
  }
  return (
    <section aria-label="Your session" className="mx-4 mt-3 rounded-[var(--bk-r-surface)] border border-[var(--bk-line)] bg-[var(--bk-raised)] p-4 min-[900px]:hidden">
      <p className="text-[15px] leading-5">{who}</p>
      {until && <p className="mt-0.5 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Signed in on this browser until {until}</p>}
      <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Money moves need your approval {approveWhere}.</p>
      {failNote && <div className="mt-2">{failNote}</div>}
      <div className="mt-3 flex items-center gap-2">
        <Button variant="secondary" className="!h-10" disabled={busy} onClick={() => void logout()}>Log out</Button>
        <Button variant="text" onClick={() => openSignedInBrowsers()}>Signed-in browsers</Button>
      </div>
    </section>
  )
}

/** Claim link opened in a browser: claiming needs Telegram's signature, so point the user there with the same link. */
export function OpenInTelegramClaim({ token }: { token?: string }) {
  const href = token ? `${TELEGRAM_BOT_URL}?start=claim_${token}` : TELEGRAM_BOT_URL
  return (
    <div role="status" className="px-6 py-16 max-w-sm mx-auto">
      <h1 className="bk-display text-[26px] leading-8">Open this link in Telegram to claim</h1>
      <p className="mt-3 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Claiming money needs Telegram to confirm it's you, so it can't be done in a browser.</p>
      <a href={href} target="_blank" rel="noreferrer" className="bk-press bk-focus mt-8 flex h-[52px] w-full items-center justify-center rounded-[var(--bk-r-control)] bg-[var(--bk-accent)] text-[15px] font-semibold text-[var(--bk-on-accent)]">Open in Telegram</a>
    </div>
  )
}
