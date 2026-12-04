import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { TerminalThemeScope } from '../../theme/TerminalThemeScope'
import { useQueryClient } from '@tanstack/react-query'
import { DEV_BYPASS, bankMode, onBankSignedOut, useSessionUnavailable, useSessionWatch } from '../../lib/bankAuth'
import { bankSession } from '../../lib/bankApi'
import { TELEGRAM_BOT_URL } from '../../lib/botLink'
import { useBankSession } from '../../hooks/bank/useBankSession'
import { ApprovalHost } from './ApprovalPanel'
import { SessionBar, SessionCheck, SignIn } from './WebAuth'
import { SignInNotice, SignedInBrowsersHost } from './SignInVisibility'
import { WalletSessionGuard } from './wallet/WalletSession'
import { useWalletMode } from './wallet/useWalletMode'
import { PersimmonMark } from '../brand/PersimmonLogo'
import { DetailSlotContext, Icon, hasTelegramChrome, useBackButton, useTelegramCanvas } from './ui'
import { NEEDS_ACCOUNT_AREAS, WALLET_NAV, isTelegramOnlyTarget, isWeb } from '../../lib/bankWebCapabilities'

const WalletGate = lazy(() => import('./wallet/NeedsAccount'))
import { RAIL_MAIN, RAIL_MORE, type NavItem } from './nav'

/**
 * Standalone mobile shell for Suwappu Bank (no trading header / market strip). Bank calls authenticate with
 * Telegram initData only (api-ts telegramAuth), so outside Telegram we say so instead of firing doomed 401s.
 * The claim URL is stripped to /bank/claim on load (ClaimGate in routes/bank/index.tsx keeps the token in memory only), so the token never lingers in history or analytics.
 *
 * Inside Telegram the native BackButton is the back control and the header is just the screen title. Outside Telegram
 * the header keeps a 44px back icon. `home` shows no header (the greeting is the title); `bare` is for public pages.
 */
export function BankShell({ title, onBack, children, bare = false, home = false }: { title?: string; onBack?: () => void; children: ReactNode; bare?: boolean; home?: boolean }) {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const qc = useQueryClient()
  const sess = useBankSession()
  const wm = useWalletMode()
  const web = bankMode() === 'web' && !DEV_BYPASS
  useSessionWatch(bankSession.get)
  // When a browser session ends, nothing from it may stay in memory.
  useEffect(() => onBankSignedOut(() => qc.clear()), [qc])
  const signedIn = !web || sess.status === 'authed'
  const checking = web && !bare && sess.status === 'unknown'
  const back = onBack ?? (() => navigate('/bank'))
  const unavailable = useSessionUnavailable()
  const inTelegram = hasTelegramChrome()
  const [detailEl, setDetailEl] = useState<HTMLElement | null>(null)
  useTelegramCanvas()
  useBackButton(!bare && !home && signedIn ? back : null)
  const pageTitle = home ? 'Home' : title
  useEffect(() => {
    if (!pageTitle) return
    const prev = document.title
    document.title = `${pageTitle} · Suwappu Bank`
    return () => { document.title = prev }
  }, [pageTitle])
  const chrome = !bare && signedIn
  const wide = pathname === '/bank' || pathname === '/bank/activity'
  const showBack = !!title && !home && (!!onBack || !RAIL_PATHS.has(pathname))
  return (
    <TerminalThemeScope>
      <div
        className={`bk h-[100dvh] w-full overflow-y-auto overflow-x-hidden overscroll-contain font-sans flex flex-col ${chrome ? 'min-[900px]:overflow-y-hidden' : ''}`}
        style={{ WebkitOverflowScrolling: 'touch', paddingBottom: 'env(safe-area-inset-bottom)', paddingLeft: 'env(safe-area-inset-left)', paddingRight: 'env(safe-area-inset-right)' }}
      >
        <a href="#bk-main" className="bk-focus sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[90] focus:rounded-[12px] focus:bg-[var(--bk-accent)] focus:px-4 focus:py-2.5 focus:text-[15px] focus:font-semibold focus:text-[var(--bk-on-accent)]">Skip to content</a>
        {web && (signedIn || checking) && unavailable && <p role="status" className="shrink-0 px-4 py-1.5 text-center text-[13px] leading-[18px] bg-[var(--bk-pending-wash)] text-[var(--bk-pending)]">Can't reach Suwappu Bank right now. Retrying…</p>}
        {chrome && <TopBar />}
        {chrome && web && <p className="shrink-0 px-4 py-1.5 text-center text-[12px] leading-4 text-[var(--bk-ink-2)] bg-[var(--bk-raised)] min-[900px]:hidden">Money moves need your approval {sess.authMethod === 'wallet' && sess.approvalMethod === 'wallet' ? 'in your wallet' : 'in Telegram'}</p>}
        {chrome && web && <SignInNotice />}
        {!bare && !home && signedIn && (
          <header style={{ paddingTop: SAFE_TOP }} className="sticky top-0 z-20 shrink-0 bg-[var(--bk-canvas)] min-[900px]:hidden">
            <div className="flex items-center min-h-[48px] px-2">
              {!inTelegram && (
                <button type="button" aria-label="Back" onClick={back} className="bk-focus grid place-items-center w-11 h-11 rounded-[12px] text-[var(--bk-ink-2)]"><Icon name="back" size={22} /></button>
              )}
              <h1 className={`flex-1 min-w-0 truncate text-[15px] leading-5 font-semibold ${inTelegram ? 'px-2' : 'px-1'}`}>{title}</h1>
            </div>
          </header>
        )}
        <div className={`contents ${chrome ? 'min-[900px]:flex min-[900px]:flex-1 min-[900px]:min-h-0' : ''}`}>
          {chrome && <Rail pathname={pathname} />}
          <main id="bk-main" tabIndex={-1} className={`@container flex-1 min-w-0 outline-none ${chrome ? 'min-[900px]:overflow-y-auto min-[900px]:overscroll-contain' : ''}`} style={home ? { paddingTop: SAFE_TOP } : undefined}>
            <div className={chrome ? `min-[900px]:mx-auto min-[900px]:w-full ${wide ? 'min-[900px]:max-w-[1040px]' : 'min-[900px]:max-w-[720px]'} min-[900px]:px-6 min-[900px]:pb-16` : undefined}>
              {chrome && title && !home && (
                <div className="hidden min-[900px]:flex items-center gap-2 pt-7 pb-2">
                  {showBack && <button type="button" aria-label="Back" onClick={back} className="bk-focus -ml-2 grid place-items-center w-10 h-10 rounded-[12px] text-[var(--bk-ink-2)] hover:bg-[var(--bk-raised)] hover:text-[var(--bk-ink)]"><Icon name="back" size={22} /></button>}
                  <h1 className="min-w-0 truncate text-[22px] leading-7 font-medium tracking-[-0.02em]">{title}</h1>
                </div>
              )}
              <DetailSlotContext.Provider value={detailEl}>{signedIn || bare ? (web && !bare && wm.walletOnly && !pathname.startsWith('/bank/wallet') ? <Suspense fallback={null}><WalletGate /></Suspense> : children) : checking ? <SessionCheck /> : web ? <SignIn /> : <NeedsTelegram />}</DetailSlotContext.Provider>
            </div>
          </main>
          {chrome && <aside ref={setDetailEl} aria-label="Details" data-slot="detail" className="hidden min-[900px]:block min-[900px]:empty:hidden w-[360px] min-[1280px]:w-[400px] shrink-0 overflow-y-auto overscroll-contain border-l border-[var(--bk-line)]" />}
        </div>
        {web && signedIn && sess.authMethod === 'wallet' && <WalletSessionGuard />}
        {web && signedIn && <ApprovalHost />}
        {web && signedIn && <SignedInBrowsersHost />}
      </div>
    </TerminalThemeScope>
  )
}

const RAIL_PATHS = new Set(['/bank/wallet', '/bank/activity', '/bank/more', '/bank/send', '/bank/receive', '/bank/payments'])

/** Desktop top bar. `data-slot="session"` is where the sign-in work mounts the user's name and Log out. */
function TopBar() {
  return (
    <header className="hidden min-[900px]:flex shrink-0 items-center h-14 px-5 border-b border-[var(--bk-line)] bg-[var(--bk-canvas)]">
      <Link to="/bank" className="bk-focus flex items-center gap-2.5 rounded-[12px] -ml-1 pr-2">
        <span aria-hidden className="grid place-items-center w-8 h-8"><PersimmonMark size={26} palette="sunrise" variant="slice" shell="coin" cutoutMode="none" withGlow={false} leafCount={4} /></span>
        <span className="text-[15px] leading-5 font-semibold">Suwappu Bank</span>
      </Link>
      <div data-slot="session" className="ml-auto flex min-h-8 items-center gap-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]"><SessionBar variant="top" /></div>
    </header>
  )
}

function isActive(it: NavItem, pathname: string, search: string): boolean {
  const [path, q] = it.to.split('?')
  if (it.to === '/bank') return pathname === '/bank' || pathname.startsWith('/bank/accounts/')
  if (pathname !== path) return false
  const tab = new URLSearchParams(search).get('tab')
  return q ? new URLSearchParams(q).get('tab') === tab : !tab || tab === 'invoices'
}

function RailLink({ it, pathname, search, small = false }: { it: NavItem; pathname: string; search: string; small?: boolean }) {
  const on = isActive(it, pathname, search)
  const external = it.to === '/'
  return (
    <li>
      <Link
        to={it.to}
        aria-current={on ? 'page' : undefined}
        className={`bk-focus flex items-center gap-3 rounded-[12px] px-3 ${small ? 'h-9 text-[14px]' : 'h-11 text-[15px]'} font-medium transition-colors ${on ? 'bg-[var(--bk-accent-wash)] text-[var(--bk-ink)]' : 'text-[var(--bk-ink-2)] hover:bg-[var(--bk-raised)] hover:text-[var(--bk-ink)]'}`}
      >
        <Icon name={it.icon} size={small ? 18 : 20} className={on ? 'text-[var(--bk-accent)]' : ''} />
        <span className="truncate">{it.title}</span>
        {external && <span className="sr-only">(leaves the bank)</span>}
      </Link>
    </li>
  )
}

/** Desktop navigation rail. Every bank area is reachable from it. */
function Rail({ pathname }: { pathname: string }) {
  const search = useLocation().search
  const wm = useWalletMode()
  return (
    <nav aria-label="Bank" className="hidden min-[900px]:flex flex-col w-[216px] shrink-0 overflow-y-auto border-r border-[var(--bk-line)] px-3 py-4">
      {wm.isWalletSession && (
        <>
          <p className="mb-1 px-3 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]" id="bk-rail-wallet">Your wallet <span className="font-normal">· not held by Suwappu</span></p>
          <ul aria-labelledby="bk-rail-wallet" className="flex flex-col gap-0.5">{WALLET_NAV.map((w) => <RailLink key={w.to} it={{ icon: w.icon, title: w.title, meta: '', to: w.to }} pathname={pathname} search={search} />)}</ul>
          <p className="mt-6 mb-1 px-3 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]" id="bk-rail-acct">Suwappu account {wm.hasAccount ? <span className="font-normal">· held by Suwappu</span> : null}</p>
        </>
      )}
      {wm.walletOnly ? (
        <>
          <ul aria-labelledby="bk-rail-acct" className="flex flex-col gap-0.5">
            {(['/bank/earn', '/bank/cards', '/bank/payroll', '/bank/payments'] as const).map((to) => <li key={to}><Link to={to} className="bk-focus flex min-h-9 items-center justify-between gap-2 rounded-[12px] px-3 py-1 text-[14px] font-medium text-[var(--bk-ink-2)] hover:bg-[var(--bk-raised)]"><span>{NEEDS_ACCOUNT_AREAS[to].name}</span><span className="text-[11px] leading-4 text-[var(--bk-pending)]">Needs an account</span></Link></li>)}
            <li><Link to="/bank/wallet/open" className="bk-focus mt-1 flex min-h-9 items-center rounded-[12px] px-3 text-[14px] font-semibold text-[var(--bk-accent)]">Open a Suwappu account</Link></li>
          </ul>
        </>
      ) : (<>
      <ul className="flex flex-col gap-0.5">{RAIL_MAIN.map((it) => <RailLink key={it.to} it={it} pathname={pathname} search={search} />)}</ul>
      <p className="mt-6 mb-1 px-3 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]" id="bk-rail-more">More</p>
      {(() => {
        const web = isWeb()
        const here = web ? RAIL_MORE.filter((it) => !isTelegramOnlyTarget(it.to)) : RAIL_MORE
        const tg = web ? RAIL_MORE.filter((it) => isTelegramOnlyTarget(it.to)) : []
        return (
          <>
            <ul aria-labelledby="bk-rail-more" className="flex flex-col">{here.map((it) => <RailLink key={it.to} it={it} pathname={pathname} search={search} small />)}</ul>
            {tg.length > 0 && (
              <>
                <p className="mt-5 mb-1 px-3 text-[12px] leading-4 font-semibold text-[var(--bk-ink-2)]" id="bk-rail-tg">In Telegram</p>
                <ul aria-labelledby="bk-rail-tg" className="flex flex-col opacity-75">{tg.map((it) => <RailLink key={it.to} it={it} pathname={pathname} search={search} small />)}</ul>
              </>
            )}
          </>
        )
      })()}
      </>)}
    </nav>
  )
}

/** Device safe area plus Telegram's own content inset (fullscreen mode), whichever is present. */
export const SAFE_TOP = 'calc(max(env(safe-area-inset-top), var(--tg-safe-area-inset-top, 0px)) + var(--tg-content-safe-area-inset-top, 0px))'

/** Signed-out screen. On /bank/claim/<token> the token rides along in the bot deep link so the bot can resume the claim. */
function NeedsTelegram() {
  const navigate = useNavigate()
  const m = /^\/bank\/claim\/([^/?#]+)/.exec(useLocation().pathname)
  const href = m ? `${TELEGRAM_BOT_URL}?start=claim_${m[1]}` : TELEGRAM_BOT_URL
  return (
    <div role="status" className="min-h-[100dvh] px-6 flex flex-col justify-center" style={{ paddingTop: SAFE_TOP }}>
      <div className="max-w-sm w-full mx-auto pb-16">
        <span className="grid place-items-center w-14 h-14 rounded-[16px] bg-[var(--bk-raised)] border border-[var(--bk-line-strong)]">
          <PersimmonMark size={32} palette="sunrise" variant="slice" shell="coin" cutoutMode="none" withGlow={false} leafCount={4} />
        </span>
        <h1 className="bk-display mt-6 text-[26px] leading-8">Suwappu Bank lives in Telegram</h1>
        <p className="mt-3 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Your bank signs you in with your Telegram account, so it only opens from the Suwappu bot. Open the bot and tap Bank to continue.</p>
        <a href={href} className="bk-press bk-focus mt-8 flex h-[52px] w-full items-center justify-center rounded-[var(--bk-r-control)] bg-[var(--bk-accent)] text-[15px] font-semibold text-[var(--bk-on-accent)] active:bg-[var(--bk-accent-press)]">Open in Telegram</a>
        <button type="button" onClick={() => navigate('/')} className="bk-press bk-focus mt-2 flex h-[52px] w-full items-center justify-center rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] text-[15px] font-semibold">Back to Terminal</button>
      </div>
    </div>
  )
}
