import { useState } from 'react'
import type { ReactNode } from 'react'
import toast from 'react-hot-toast'
import {
  useFollowing,
  usePauseCopying,
  useUnfollowTrader,
  useUpdateFollowSettings,
} from '../../hooks/useCopyTrading'
import type { FollowedTrader, FollowSettings } from '../../types/api'
import { useAuth } from '../../contexts/AuthContext'
import { WalletConnect } from '../auth/WalletConnect'
import { TerminalStatusPill } from '../foundation'
import { CopyAccessNotice, useCopyBlocker } from './CopyAccessNotice'
import { CopyDialog, CopySettingsModal } from './CopySettingsModal'
import { copyErrorMessage, formatPnl, formatUsd, pnlClass, truncateAddress } from './format'

function isAutomatic(trader: FollowedTrader): boolean {
  return trader.copyMode === 'fixed' || trader.copyMode === 'percentage'
}

function traderLabel(trader: FollowedTrader): string {
  return trader.name || truncateAddress(trader.address)
}

function describeRules({ copyMode, settings }: FollowedTrader): string {
  if (copyMode === 'notify') return 'Following only. Nothing is traded for you.'
  if (copyMode === 'paper') return 'Paper mode. Copies are simulated, no real trades.'
  const size =
    copyMode === 'fixed'
      ? `${formatUsd(settings.fixedAmount)} per copy`
      : `${settings.percentageAmount ?? '—'}% of their trades, up to ${formatUsd(settings.maxPerTrade)}`
  return `${size}, at most ${formatUsd(settings.dailyLimit)} a day`
}

function FollowStatus({ trader }: { trader: FollowedTrader }) {
  if (trader.paused) return <TerminalStatusPill tone="warm">Paused</TerminalStatusPill>
  if (!isAutomatic(trader)) return null
  if (!trader.isPublic) return <TerminalStatusPill tone="warm">Trader went private</TerminalStatusPill>
  if (trader.totalLimitReached) return <TerminalStatusPill tone="warm">Total limit reached</TerminalStatusPill>
  return <TerminalStatusPill tone="accent">Copying</TerminalStatusPill>
}

export function FollowingList() {
  const { isAuthenticated } = useAuth()
  const { data: following, isLoading, isError, refetch } = useFollowing()
  const { mutate: unfollow, isPending: isStopping } = useUnfollowTrader()
  const { mutate: pause, isPending: isPausing, variables: pausingId } = usePauseCopying()
  const { mutateAsync: updateSettings } = useUpdateFollowSettings()
  const blocker = useCopyBlocker()
  const [editing, setEditing] = useState<{ trader: FollowedTrader; resuming: boolean } | null>(null)
  const [stopping, setStopping] = useState<FollowedTrader | null>(null)

  const handleSave = async (settings: FollowSettings) => {
    if (!editing) return
    await updateSettings({ traderId: editing.trader.traderId, settings })
    toast.success(editing.resuming ? 'Copying resumed' : 'Settings saved')
  }

  const handlePause = (trader: FollowedTrader) =>
    pause(trader.traderId, {
      onSuccess: () => toast.success(`Paused copying ${traderLabel(trader)}`),
      onError: error => toast.error(copyErrorMessage(error)),
    })

  const handleStop = (trader: FollowedTrader) =>
    unfollow(trader.traderId, {
      onSuccess: () => {
        toast.success(`Stopped following ${traderLabel(trader)}`)
        setStopping(null)
      },
      onError: error => toast.error(copyErrorMessage(error)),
    })

  if (!isAuthenticated) {
    return (
      <div className="mx-auto flex max-w-sm flex-col gap-3 px-4 py-8 text-center">
        <div>
          <div className="text-sm font-semibold text-terminal-text">Sign in to see traders you follow</div>
          <p className="mt-1 text-xs text-terminal-text-muted">The trader leaderboard stays public.</p>
        </div>
        <WalletConnect showGoogle />
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12 text-terminal-text-muted text-sm">
        Loading followed traders...
      </div>
    )
  }

  if (isError && !following) {
    return (
      <div className="flex items-center justify-center py-12 text-sm">
        <button type="button" onClick={() => void refetch()} className="min-h-11 px-3 text-sakura-400 hover:text-sakura-300">
          Couldn’t load who you follow. Try again
        </button>
      </div>
    )
  }

  const hasCopying = !!following?.some(isAutomatic)

  return (
    <>
      <CopyAccessNotice blocker={blocker} hasCopying={hasCopying} className="m-3" />

      {!following?.length ? (
        <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center text-sm text-terminal-text-muted">
          <span>Not following anyone yet</span>
          <span className="text-xs">Browse the Top Traders tab to find traders to follow</span>
        </div>
      ) : (
        <ul className="divide-y divide-terminal-border/50">
          {following.map(trader => {
            const automatic = isAutomatic(trader)
            const label = traderLabel(trader)
            return (
              <li key={trader.traderId} className="space-y-2.5 px-3 py-3">
                <div className="flex items-start gap-3">
                  <div
                    aria-hidden="true"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-terminal-border bg-terminal-bg-tertiary font-mono text-[10px] text-terminal-text-secondary"
                  >
                    {(trader.name || trader.address).slice(0, 2).toUpperCase()}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="truncate text-xs font-semibold text-terminal-text">{label}</span>
                      <FollowStatus trader={trader} />
                    </div>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-terminal-text-secondary">
                      {describeRules(trader)}
                    </p>
                    {trader.paused && trader.pauseReason === 'loss_limit' && (
                      <p className="mt-0.5 text-[11px] leading-relaxed text-terminal-text">
                        Paused because it reached your {formatUsd(trader.settings.stopLoss)} loss limit, counting
                        tokens it still holds at their price then. Nothing was sold for you.
                      </p>
                    )}
                  </div>
                </div>

                {automatic && (
                  <dl className="grid grid-cols-3 gap-2 text-[11px]">
                    <Stat label="Copied in total">
                      <span className="text-terminal-text">
                        {formatUsd(trader.totalUsed)}
                        {trader.settings.totalLimit != null
                          ? ` of ${formatUsd(trader.settings.totalLimit)}`
                          : ', no limit set'}
                      </span>
                    </Stat>
                    <Stat label="Result today">
                      <span className={pnlClass(trader.dailyPnl)}>{formatPnl(trader.dailyPnl)}</span>
                    </Stat>
                    <Stat label="Result so far">
                      <span className={pnlClass(trader.totalPnl)}>{formatPnl(trader.totalPnl)}</span>
                    </Stat>
                  </dl>
                )}

                <div className="flex gap-2">
                  {automatic &&
                    (trader.paused ? (
                      <RowButton
                        label={`Resume copying ${label}`}
                        disabled={blocker !== null}
                        onClick={() => setEditing({ trader, resuming: true })}
                      >
                        Resume
                      </RowButton>
                    ) : (
                      <RowButton
                        label={`Pause copying ${label}`}
                        disabled={isPausing && pausingId === trader.traderId}
                        onClick={() => handlePause(trader)}
                      >
                        {isPausing && pausingId === trader.traderId ? 'Pausing…' : 'Pause'}
                      </RowButton>
                    ))}
                  <RowButton
                    label={`Edit settings for ${label}`}
                    onClick={() => setEditing({ trader, resuming: false })}
                  >
                    Edit
                  </RowButton>
                  <RowButton
                    label={automatic ? `Stop copying ${label}` : `Unfollow ${label}`}
                    onClick={() => setStopping(trader)}
                  >
                    {automatic ? 'Stop' : 'Unfollow'}
                  </RowButton>
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {hasCopying && (
        <p className="px-3 pb-3 text-[11px] leading-relaxed text-terminal-text-muted">
          Results count copies that sold tokens bought by copying, estimated from the prices quoted at the time. A dash
          means nothing has been sold yet, or we don’t know what the sold tokens cost.
        </p>
      )}

      {editing && (
        <CopySettingsModal
          onClose={() => setEditing(null)}
          onSave={handleSave}
          saved={editing.trader}
          resuming={editing.resuming}
          traderName={traderLabel(editing.trader)}
        />
      )}

      {stopping && (
        <CopyDialog
          title={isAutomatic(stopping) ? `Stop copying ${traderLabel(stopping)}?` : `Unfollow ${traderLabel(stopping)}?`}
          onClose={() => setStopping(null)}
          locked={isStopping}
        >
          <p className="text-xs leading-relaxed text-terminal-text-secondary">
            {isAutomatic(stopping)
              ? 'No new copies will be made. Tokens you already hold stay in your wallet. A copy that is already being sent can still go through.'
              : 'Their trades will no longer show under My Copies.'}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setStopping(null)}
              disabled={isStopping}
              className="terminal-button-secondary min-h-11 flex-1 text-sm"
            >
              Keep
            </button>
            <button
              type="button"
              onClick={() => handleStop(stopping)}
              disabled={isStopping}
              className="terminal-button min-h-11 flex-1 text-sm font-semibold"
            >
              {isStopping ? 'Stopping…' : isAutomatic(stopping) ? 'Stop copying' : 'Unfollow'}
            </button>
          </div>
        </CopyDialog>
      )}
    </>
  )
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] text-terminal-text-muted">{label}</dt>
      <dd className="tnum mt-0.5 break-words font-mono">{children}</dd>
    </div>
  )
}

function RowButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="terminal-button-secondary min-h-11 flex-1 text-xs sm:min-h-8 sm:flex-none"
    >
      {children}
    </button>
  )
}
