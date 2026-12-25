import { useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useAuth } from '../../contexts/AuthContext'
import { useTrading } from '../../contexts/TradingContext'
import { useBottomTab } from '../../contexts/BottomTabContext'
import { useIsMobile } from '../../hooks/useIsMobile'
import { usePersistentState } from '../../lib/persist'
import { openCommandPalette } from '../command/CommandPalette'
import { requestMobileTab } from '../layout/TradingLayout'

interface Step {
  id: 'connect' | 'fund' | 'swap'
  label: string
  hint: string
  run: () => void
  disabled?: boolean
  disabledHint?: string
}

// Compact, dismissible bottom-right card shown only to signed-out visitors —
// the empty state IS the pitch (brief §WS-B). Each row triggers the real
// existing action (no fake modal, no dead links). Dismissal persists in
// localStorage so it doesn't nag returning visitors who chose to skip it.
export function FirstRunChecklist() {
  const {
    isAuthenticated,
    needsTradingProof,
    signInWithWallet,
    isWalletConnecting,
    isWalletAuthAvailable,
  } = useAuth()
  const { setTradingMode } = useTrading()
  const { activeTab, setActiveTab } = useBottomTab()
  const isMobile = useIsMobile()
  // Alert deep links open a full-width confirm ticket: the card would cover its buttons.
  const isAlertSwap = /(^|\/)alert-swap(\/|$)/.test(useLocation().pathname)
  const [dismissed, setDismissed] = usePersistentState('onboarding-checklist-dismissed', false)
  const [completed, setCompleted] = useState<Set<Step['id']>>(new Set())

  // The desktop checklist is a fixed overlay; on phones it obscures the
  // persistent trading navigation and the swap CTA. Mobile already exposes a
  // wallet-first header and dedicated Swap tab, so keep the trading surface clear.
  //
  // It is also hidden whenever a non-default bottom panel is open. The card sits
  // in the bottom-right corner, which is exactly where those panels put their
  // action buttons (Copy Trading's "Trade <token>", Wallet Tracker's row
  // actions), so leaving it up put a live button underneath the card and
  // swallowed the click. The nudge belongs to the default trading surface it
  // describes.
  if ((isAuthenticated && !needsTradingProof) || dismissed || isMobile || isAlertSwap) return null
  if (activeTab !== 'portfolio') return null

  const markDone = (id: Step['id']) => setCompleted((prev) => new Set(prev).add(id))

  const goToPortfolio = () => {
    setTradingMode('spot')
    setActiveTab('portfolio')
    if (isMobile) requestMobileTab('portfolio')
  }

  const goToSwap = () => {
    setTradingMode('spot')
    if (isMobile) requestMobileTab('swap')
    openCommandPalette()
  }

  const steps: Step[] = [
    {
      id: 'connect',
      label: needsTradingProof ? 'Verify wallet' : 'Connect wallet',
      hint: needsTradingProof
        ? 'Prove wallet control before trading'
        : 'Non-custodial — sign in with a SIWE signature',
      run: () => {
        markDone('connect')
        void signInWithWallet()
      },
      disabled: isWalletConnecting || !isWalletAuthAvailable,
      disabledHint: !isWalletAuthAvailable
        ? 'Wallet sign-in is not available on this server yet'
        : 'Signing…',
    },
    {
      id: 'fund',
      label: 'Fund it',
      hint: 'Deposit from another wallet or exchange',
      run: () => {
        markDone('fund')
        goToPortfolio()
      },
    },
    {
      id: 'swap',
      label: 'First swap',
      hint: 'Pick a token and trade cross-chain',
      run: () => {
        markDone('swap')
        goToSwap()
      },
    },
  ]

  return (
    <div className="terminal-theme-overlay pointer-events-none fixed bottom-3 right-3 z-40 w-[276px] max-w-[calc(100vw-24px)] p-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="terminal-theme-caption text-[10px] uppercase text-terminal-accent">Get started</div>
          <div className="mt-0.5 text-[13px] font-semibold text-terminal-text">3 steps to your first trade</div>
        </div>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Dismiss the getting-started checklist"
          title="Dismiss"
          className="pointer-events-auto text-terminal-text-muted transition-colors hover:text-terminal-text"
        >
          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      <ol className="mt-2.5 flex flex-col gap-1">
        {steps.map((step, i) => {
          const done = completed.has(step.id)
          return (
            <li key={step.id}>
              <button
                type="button"
                onClick={step.run}
                disabled={step.disabled}
                title={step.disabled ? step.disabledHint : step.hint}
                className="terminal-theme-control pointer-events-auto flex w-full items-center gap-2.5 rounded-[7px] px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span
                  className={`tnum flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
                    done
                      ? 'bg-terminal-up text-terminal-on-accent'
                      : 'accent-wash text-terminal-accent'
                  }`}
                  aria-hidden="true"
                >
                  {done ? '✓' : i + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[12px] font-medium text-terminal-text">{step.label}</span>
                  <span className="block truncate text-[10px] text-terminal-text-muted">{step.hint}</span>
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
