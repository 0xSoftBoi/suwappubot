import type { ReactNode } from 'react'
import { useCardRisk } from '../../hooks/useSocialFeed'
import type { SocialCard } from '../../lib/socialApi'
import { CardNotices } from './CardNotices'
import { describeCard } from './format'
import { RiskChip, riskState } from './RiskChip'
import { SocialSheet } from './SocialSheet'

/** One row of the sheet. Add an entry to the list in SocialHome to add an action. */
export interface CardAction {
  id: string
  label: string
  hint?: string
  tone?: 'danger'
  onSelect: () => void
}

const RISK_NOTES = {
  checking: 'Checking this token with outside security services.',
  no_warnings: 'These checks found nothing. They can miss things, so look into the token yourself too.',
  caution: 'Look at these before you trade.',
  high: 'These checks found serious problems. You could lose everything you put in.',
  unknown: "This token hasn't been checked, so treat it with care.",
}

export function CardSheet({
  card,
  actions,
  compact,
  onClose,
  children,
}: {
  card: SocialCard
  actions: CardAction[]
  compact: boolean
  onClose: () => void
  /** Choices that stay in the sheet, above the actions. */
  children?: ReactNode
}) {
  const risk = useCardRisk(card, true)
  const state = riskState(risk)
  const warnings = (risk.data?.flags ?? []).filter((flag) => flag.level !== 'ok')

  return (
    <SocialSheet title={describeCard(card)} compact={compact} onClose={onClose}>
      <section aria-label="Token check" className="border-b border-terminal-border px-4 py-3">
        <RiskChip state={state} />
        <p className="mt-1 text-xs leading-relaxed text-terminal-text-secondary">{RISK_NOTES[state]}</p>
        {warnings.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs">
            {warnings.map((flag) => (
              <li key={flag.label} className="flex gap-2 text-terminal-text">
                <span aria-hidden="true" className={flag.level === 'danger' ? 'text-bear' : 'text-terminal-warn'}>
                  {flag.level === 'danger' ? '▲' : '!'}
                </span>
                {flag.label}
              </li>
            ))}
          </ul>
        )}
        <CardNotices card={card} className="mt-2" />
      </section>
      {children}
      <ul className="py-1">
        {actions.map((action) => (
          <li key={action.id}>
            <SheetButton
              tone={action.tone}
              onClick={() => {
                onClose()
                action.onSelect()
              }}
            >
              <span className="block text-sm font-medium">{action.label}</span>
              {action.hint && (
                <span className="block text-xs text-terminal-text-secondary">{action.hint}</span>
              )}
            </SheetButton>
          </li>
        ))}
      </ul>
    </SocialSheet>
  )
}

function SheetButton({
  tone,
  onClick,
  children,
}: {
  tone?: 'danger'
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex min-h-12 w-full flex-col justify-center px-4 py-2 text-left hover:bg-terminal-bg-tertiary ${
        tone === 'danger' ? 'text-bear' : 'text-terminal-text'
      }`}
    >
      {children}
    </button>
  )
}
