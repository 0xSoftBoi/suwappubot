import { useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { snipeErrorText, useSnipeConfig, useUpdateSnipeConfig } from '../../hooks/useSnipe'
import {
  TerminalButton,
  TerminalEmptyState,
  TerminalInset,
  TerminalSkeletonRows,
} from '../foundation'
import { SnipeLaunches } from './SnipeLaunches'
import { SnipeOrders } from './SnipeOrders'
import { SnipeTicket } from './SnipeTicket'

export function SnipePanel() {
  const { isAuthenticated, needsTradingProof } = useAuth()
  const { data: config, isLoading, error, refetch } = useSnipeConfig(isAuthenticated)
  const [mint, setMint] = useState('')
  const ticketRef = useRef<HTMLElement>(null)

  if (!isAuthenticated) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-sm text-terminal-text-muted">
        Sign in to snipe new Solana launches
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className="p-4">
        <TerminalSkeletonRows rows={5} columns={3} label="Loading sniping" />
      </div>
    )
  }

  if (error || !config) {
    return (
      <div className="p-4">
        <TerminalEmptyState
          title="Couldn't load sniping"
          description={snipeErrorText(error, 'Try again in a moment.')}
          action={
            <TerminalButton size="sm" onClick={() => refetch()}>
              Retry
            </TerminalButton>
          }
        />
      </div>
    )
  }

  const { eligibility } = config

  const selectMint = (next: string) => {
    setMint(next)
    ticketRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    ticketRef.current?.focus({ preventScroll: true })
  }

  return (
    <div className="h-full overflow-y-auto" data-testid="snipe-panel">
      <div className="grid gap-3 p-3 lg:grid-cols-3 lg:items-start">
        {config.autoSnipe.active && (
          <div className="lg:col-span-3">
            <AutoSnipeNotice rules={config.autoSnipe.activeRules} />
          </div>
        )}

        <section ref={ticketRef} tabIndex={-1} aria-label="Buy a launch" className="outline-none">
          {!eligibility.eligible ? (
            <TerminalEmptyState
              kicker={eligibility.code === 'disabled' ? 'Not available yet' : 'Before you can snipe'}
              title={
                eligibility.code === 'disabled'
                  ? "Sniping isn't switched on"
                  : 'One thing is missing'
              }
              description={eligibility.message}
            />
          ) : needsTradingProof ? (
            <TerminalEmptyState
              kicker="Before you can snipe"
              title="Confirm it's you"
              description="Reconnect with a wallet, passkey or Telegram. A Google or X sign-in can't approve spending."
            />
          ) : (
            <SnipeTicket config={config} mint={mint} onMintChange={setMint} />
          )}
        </section>

        <SnipeLaunches onSelect={selectMint} />
        <SnipeOrders />
      </div>
    </div>
  )
}

// Auto-snipe rules made in the Telegram bot are stored but nothing runs them.
// The only honest control is an off switch, and it stays available when sniping
// itself is switched off.
function AutoSnipeNotice({ rules }: { rules: number }) {
  const update = useUpdateSnipeConfig()

  const turnOff = () =>
    update.mutate(
      { autoSnipeEnabled: false },
      {
        onSuccess: () => toast.success('Auto-snipe is off'),
        onError: (error) => toast.error(snipeErrorText(error, "Couldn't turn auto-snipe off")),
      }
    )

  return (
    <TerminalInset className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-[12px] leading-[1.5] text-terminal-text-secondary">
        {rules > 0
          ? `You have ${rules} auto-snipe ${rules === 1 ? 'rule' : 'rules'} switched on.`
          : 'You have auto-snipe switched on.'}{' '}
        Auto-snipe doesn&apos;t run yet, so nothing is bought for you.
      </p>
      <TerminalButton variant="secondary" size="sm" onClick={turnOff} disabled={update.isPending}>
        {update.isPending ? 'Turning off…' : 'Turn off'}
      </TerminalButton>
    </TerminalInset>
  )
}
