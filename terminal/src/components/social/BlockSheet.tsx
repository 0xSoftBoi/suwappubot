import { useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { useReturnFocus } from '../../hooks/useReturnFocus'
import { errorMessage, type SocialActor, type SocialCard } from '../../lib/socialApi'
import type { SocialFeedStore } from '../../lib/socialFeedStore'
import { socialSafetyApi } from '../../lib/socialSafetyApi'
import { SocialSheet } from './SocialSheet'

/**
 * Asks before blocking. Nothing on the feed changes until the server has stored
 * the block. If the viewer follows the trader in copy trading as well, the sheet
 * stays open to say that this goes on, because it can cost money.
 */
export function BlockSheet({
  card,
  actor,
  store,
  compact,
  returnFocus,
  onOpenTrader,
  onClose,
}: {
  card: SocialCard
  actor: SocialActor
  store: SocialFeedStore
  compact: boolean
  returnFocus: () => HTMLElement | null | undefined
  onOpenTrader: (traderId: string) => void
  onClose: () => void
}) {
  const { name } = actor
  const [step, setStep] = useState<'ask' | 'saving' | 'copying'>('ask')
  const [error, setError] = useState<string | null>(null)
  const result = useRef<HTMLHeadingElement>(null)
  const open = useRef(true)
  useReturnFocus(returnFocus)
  useEffect(() => {
    open.current = true
    return () => void (open.current = false)
  }, [])
  useEffect(() => {
    if (step === 'copying') result.current?.focus()
  }, [step])

  const block = async () => {
    if (step !== 'ask') return
    setStep('saving')
    setError(null)
    try {
      const { traderId, copying } = await socialSafetyApi.blockByCard(card.rootId)
      store.blocked(traderId)
      if (open.current && copying) return setStep('copying')
      toast.success(
        copying
          ? `Blocked ${name}. You still follow them in Copy Trading.`
          : `Blocked ${name}. You can unblock them in the feed's settings.`,
      )
      if (open.current) onClose()
    } catch (cause) {
      const text = errorMessage(cause, `Couldn't block ${name}. Try again.`)
      if (!open.current) return void toast.error(text)
      setError(text)
      setStep('ask')
    }
  }

  if (step === 'copying') {
    return (
      <SocialSheet title={`Blocked ${name}`} compact={compact} onClose={onClose}>
        <div className="space-y-3 px-4 py-4">
          <h3 ref={result} tabIndex={-1} className="text-sm font-semibold text-terminal-text outline-none">
            Copy trading is still on
          </h3>
          <p className="text-xs leading-relaxed text-terminal-text-secondary">
            {name} is blocked on the feed, but you also follow them in Copy Trading. The block
            didn&apos;t change that. If you set up automatic copying, it keeps trading with your money.
          </p>
          <p className="text-xs leading-relaxed text-terminal-text-secondary">
            To stop it, open their profile and press Unfollow. You can also do it later in Copy Trading,
            under Following.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={onClose} className="terminal-button-secondary min-h-11 flex-1 text-xs">
              Not now
            </button>
            <button
              type="button"
              onClick={() => {
                onClose()
                onOpenTrader(actor.traderId)
              }}
              className="terminal-button min-h-11 flex-1 whitespace-nowrap text-xs"
            >
              Open their profile
            </button>
          </div>
        </div>
      </SocialSheet>
    )
  }

  const saving = step === 'saving'
  return (
    <SocialSheet title={`Block ${name}?`} compact={compact} onClose={onClose}>
      <div className="space-y-3 px-4 py-4">
        <ul className="list-disc space-y-1.5 pl-4 text-[13px] leading-relaxed text-terminal-text">
          <li>You won&apos;t see each other&apos;s trades on the feed.</li>
          <li>You stop following each other here. Unblocking doesn&apos;t bring that back.</li>
          <li>We don&apos;t tell them.</li>
          <li>
            Copy trading doesn&apos;t change, for you or for them. Your public trader profile, if you have
            one, stays visible.
          </li>
        </ul>
        {error && (
          <p role="alert" className="text-xs text-bear">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={onClose} className="terminal-button-secondary min-h-11 flex-1 text-xs">
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void block()}
            aria-disabled={saving || undefined}
            className="min-h-11 min-w-0 flex-1 truncate rounded-lg border border-bear/50 bg-bear-dim px-3 text-xs font-semibold text-bear"
          >
            {saving ? 'Blocking' : `Block ${name}`}
          </button>
        </div>
      </div>
    </SocialSheet>
  )
}
