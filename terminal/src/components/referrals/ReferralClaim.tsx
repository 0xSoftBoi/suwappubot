import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../../contexts/AuthContext'
import { useClaimReferralRewards } from '../../hooks/useReferrals'
import { TELEGRAM_BOT_URL } from '../../lib/botLink'
import type { ReferralClaimResult, ReferralStats } from '../../types/api'
import { TerminalPanel } from '../foundation/TerminalPrimitives'

// Up to 6 decimals (USDC precision), so $0.996 never reads as a claimable $1.00.
function formatClaimUsd(value: number | string | undefined): string {
  const amount = Number(value)
  if (value === undefined || !Number.isFinite(amount)) return '—'
  return `$${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`
}

function chainLabel(chain: string): string {
  return chain.charAt(0).toUpperCase() + chain.slice(1)
}

const LAST_CLAIM_LABELS: Record<string, string> = {
  completed: 'credited',
  processing: 'processing',
  pending_review: 'in review',
  approving: 'in review',
  rejected: 'not approved, rewards returned to pending',
  failed: 'did not go through, rewards returned to pending',
}

function lastClaimText(claim: ReferralStats['last_claim']): string | null {
  if (!claim) return null
  const label = LAST_CLAIM_LABELS[claim.status] ?? claim.status
  const when = claim.created_at ? ` (${new Date(claim.created_at).toLocaleString()})` : ''
  return `Last claim: ${formatClaimUsd(claim.amount_usd)}, ${label}${when}`
}

function outcomeText(result: ReferralClaimResult, destination: string): string {
  const amount = formatClaimUsd(result.amount_usd)
  switch (result.status) {
    case 'credited':
      return `${amount} was added to ${destination}. You can withdraw it from Portfolio.`
    case 'held_for_review':
      return `Your ${amount} claim is in review. Once approved, it goes to ${destination}.`
    case 'nothing_to_claim':
      return 'There was nothing left to claim. If you just claimed, check the last claim below.'
    case 'below_minimum':
      return `${amount} is below the minimum claim. It stays pending.`
    case 'error':
      return 'Your balance could not be credited. Your rewards are still pending, so you can try again shortly.'
    case 'disabled':
      return 'Claiming here was just turned off. Use /ref in the Telegram bot.'
    default:
      return 'We could not confirm this claim. Check the last claim below and your balance before trying again.'
  }
}

function BotClaimNote() {
  return (
    <p className="text-center text-[12px] text-terminal-text-muted">
      Claim pending rewards in the{' '}
      <a
        href={TELEGRAM_BOT_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="text-terminal-accent underline underline-offset-2"
      >
        Telegram bot
      </a>{' '}
      with <span className="font-mono text-sakura-400">/ref</span>
    </p>
  )
}

export function ReferralClaim({ stats }: { stats: ReferralStats }) {
  const { needsTradingProof, isExternalWallet } = useAuth()
  const claim = useClaimReferralRewards()
  const [confirming, setConfirming] = useState(false)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const claimRef = useRef<HTMLButtonElement>(null)
  const statusRef = useRef<HTMLParagraphElement>(null)
  // Closes the gap between a click and the re-render that disables the button.
  const inFlight = useRef(false)

  useEffect(() => {
    if (confirming) confirmRef.current?.focus()
  }, [confirming])

  const { min_claim_usd: minimum, claim_token: token, claim_chain: chain } = stats
  const enabled = stats.claim_enabled === true && minimum !== undefined && !!token && !!chain
  const pending = stats.pending_rewards_usd
  const held = stats.held_for_review_usd ?? 0
  const needsReview =
    stats.claim_review_threshold_usd !== undefined && pending > stats.claim_review_threshold_usd
  const destination = `your Suwappu ${token ?? 'USDC'} balance${chain ? ` on ${chainLabel(chain)}` : ''}`

  let blocked: string | null = null
  if (enabled) {
    if (!(pending > 0)) {
      blocked = 'No rewards to claim yet. They build up as people you refer trade.'
    } else if (pending < minimum) {
      blocked = `Claims start at ${formatClaimUsd(minimum)}. You have ${formatClaimUsd(pending)} pending.`
    } else if (isExternalWallet) {
      blocked = `Rewards go to ${destination}, which isn't available while you're signed in with your own wallet. They stay pending.`
    } else if (needsTradingProof) {
      blocked = 'Reconnect with a wallet, passkey, or Telegram to claim. This sign-in can only view rewards.'
    }
  }

  const cancel = () => {
    setConfirming(false)
    // The claim button is back after this render.
    requestAnimationFrame(() => claimRef.current?.focus())
  }

  const submit = () => {
    if (inFlight.current) return
    inFlight.current = true
    claim.mutate(undefined, {
      onSettled: () => {
        inFlight.current = false
        setConfirming(false)
        // The confirm button is gone now; keep keyboard focus on the result.
        requestAnimationFrame(() => statusRef.current?.focus())
      },
    })
  }

  let outcome: string | null = null
  if (claim.isError) {
    const detail = (claim.error as { detail?: unknown } | null)?.detail
    outcome = typeof detail === 'string' ? detail : 'The claim was not sent. Try again.'
  } else if (claim.data) {
    outcome = outcomeText(claim.data, destination)
  }
  const succeeded = claim.data?.status === 'credited' || claim.data?.status === 'held_for_review'
  const lastClaim = lastClaimText(stats.last_claim)

  return (
    <TerminalPanel>
      <div className="flex flex-col gap-3">
        {!enabled ? (
          <BotClaimNote />
        ) : confirming && !blocked ? (
          <div
            role="group"
            aria-labelledby="referral-claim-title"
            aria-describedby="referral-claim-details"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !claim.isPending) cancel()
            }}
            className="flex flex-col gap-3"
          >
            <div>
              <h3 id="referral-claim-title" className="text-sm font-semibold text-terminal-text">
                Claim {formatClaimUsd(pending)}?
              </h3>
              <p
                id="referral-claim-details"
                className="mt-1 text-[12px] leading-[1.5] text-terminal-text-secondary"
              >
                This claims all your pending rewards. They go to {destination}, held in your Suwappu
                account, not to an outside wallet.
                {needsReview &&
                  ` Claims above ${formatClaimUsd(stats.claim_review_threshold_usd)} are reviewed by hand before they are credited.`}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                ref={confirmRef}
                type="button"
                onClick={submit}
                disabled={claim.isPending}
                aria-busy={claim.isPending}
                className="terminal-button text-xs"
              >
                {claim.isPending ? 'Claiming…' : needsReview ? 'Send for review' : 'Confirm claim'}
              </button>
              <button
                type="button"
                onClick={cancel}
                disabled={claim.isPending}
                className="terminal-button-secondary text-xs"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p id="referral-claim-reason" className="text-[12px] leading-[1.5] text-terminal-text-secondary">
              {blocked ?? `Rewards go to ${destination}.`}
            </p>
            <button
              ref={claimRef}
              type="button"
              onClick={() => {
                claim.reset()
                setConfirming(true)
              }}
              disabled={blocked !== null}
              aria-describedby="referral-claim-reason"
              className="terminal-button shrink-0 text-xs"
            >
              {pending > 0 ? `Claim ${formatClaimUsd(pending)}` : 'Claim'}
            </button>
          </div>
        )}

        <p
          ref={statusRef}
          role="status"
          tabIndex={-1}
          className={
            outcome
              ? `outline-none text-[12px] leading-[1.5] ${succeeded ? 'text-terminal-text' : 'text-terminal-warn'}`
              : 'sr-only'
          }
        >
          {outcome}
        </p>

        {held > 0 && (
          <p className="text-[12px] leading-[1.5] text-terminal-text-secondary">
            {formatClaimUsd(held)} is in review and not in your balance yet.
          </p>
        )}
        {lastClaim && <p className="text-[11px] text-terminal-text-muted">{lastClaim}</p>}
      </div>
    </TerminalPanel>
  )
}
