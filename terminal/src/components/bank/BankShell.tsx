import type { ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { TerminalThemeScope } from '../../theme/TerminalThemeScope'
import { hasBankCredential } from '../../lib/bankAuth'
import { TELEGRAM_BOT_URL } from '../../lib/botLink'
import { PersimmonMark } from '../brand/PersimmonLogo'
import { Icon, hasTelegramChrome, useBackButton, useTelegramCanvas } from './ui'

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
  const signedIn = hasBankCredential()
  const back = onBack ?? (() => navigate('/bank'))
  const inTelegram = hasTelegramChrome()
  useTelegramCanvas()
  useBackButton(!bare && !home && signedIn ? back : null)
  return (
    <TerminalThemeScope>
      <div
        className="bk h-[100dvh] w-full overflow-y-auto overflow-x-hidden overscroll-contain font-sans flex flex-col"
        style={{ WebkitOverflowScrolling: 'touch', paddingBottom: 'env(safe-area-inset-bottom)', paddingLeft: 'env(safe-area-inset-left)', paddingRight: 'env(safe-area-inset-right)' }}
      >
        {!bare && !home && signedIn && (
          <header style={{ paddingTop: SAFE_TOP }} className="sticky top-0 z-20 shrink-0 bg-[var(--bk-canvas)]">
            <div className="flex items-center min-h-[48px] px-2">
              {!inTelegram && (
                <button type="button" aria-label="Back" onClick={back} className="bk-focus grid place-items-center w-11 h-11 rounded-[12px] text-[var(--bk-ink-2)]"><Icon name="back" size={22} /></button>
              )}
              <h1 className={`flex-1 min-w-0 truncate text-[15px] leading-5 font-semibold ${inTelegram ? 'px-2' : 'px-1'}`}>{title}</h1>
            </div>
          </header>
        )}
        <div className="flex-1 min-w-0" style={home ? { paddingTop: SAFE_TOP } : undefined}>
          {signedIn || bare ? children : <NeedsTelegram />}
        </div>
      </div>
    </TerminalThemeScope>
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
