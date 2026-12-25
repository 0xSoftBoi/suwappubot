import { useAuth } from '../../contexts/AuthContext'
import { useCopyAccess } from '../../hooks/useCopyTrading'

const PRICING_URL = 'https://suwappu.bot/pricing'

export type CopyBlocker = 'loading' | 'error' | 'off' | 'proof' | 'wallet' | 'tier' | null

/**
 * Why this session can't start or enlarge automatic copying, or null when it
 * can. Display only: the server checks the same things on every change.
 */
export function useCopyBlocker(): CopyBlocker {
  const { isAuthenticated, needsTradingProof } = useAuth()
  const { data: access, isLoading } = useCopyAccess()
  if (isLoading) return 'loading'
  if (!access) return 'error'
  if (!access.enabled) return 'off'
  if (!isAuthenticated || needsTradingProof) return 'proof'
  if (!access.signableChains.length) return 'wallet'
  if (!access.hasPro) return 'tier'
  return null
}

const MESSAGES: Record<Exclude<CopyBlocker, null>, string> = {
  loading: 'Checking whether automatic copying is available…',
  error: 'We couldn’t check whether automatic copying is available, so it can’t be started right now.',
  off: 'Starting or resuming automatic copying is turned off right now. You can still follow traders and place each trade yourself.',
  proof: 'Sign in with a wallet, passkey or Telegram to start automatic copying.',
  wallet:
    'Automatic copying needs a Suwappu wallet, because it trades without asking you to sign. With your own wallet you can follow traders and place each trade yourself.',
  tier: 'Automatic copying is part of Suwappu Pro.',
}

export function CopyAccessNotice({
  blocker,
  hasCopying = false,
  className = '',
}: {
  blocker: CopyBlocker
  /** Automatic copying is already set up, so say what still works. */
  hasCopying?: boolean
  className?: string
}) {
  if (!blocker) return null
  return (
    <div
      role="status"
      className={`rounded-lg border border-terminal-border bg-terminal-bg px-3 py-2 text-xs leading-relaxed text-terminal-text-secondary ${className}`}
    >
      {MESSAGES[blocker]}
      {blocker === 'tier' && (
        <>
          {' '}
          <a
            href={PRICING_URL}
            target="_blank"
            rel="noreferrer"
            className="text-sakura-400 underline underline-offset-2 hover:text-sakura-300"
          >
            See plans
          </a>
        </>
      )}
      {hasCopying && blocker === 'off' && (
        <> Copying you already set up keeps running until you pause or stop it.</>
      )}
      {hasCopying && blocker !== 'loading' && (
        <> You can still pause, stop or lower the limits on copying you already set up.</>
      )}
    </div>
  )
}
