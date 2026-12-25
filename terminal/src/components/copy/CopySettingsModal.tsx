import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useCopyAccess } from '../../hooks/useCopyTrading'
import type { CopyAccess, CopyLimitName, CopyMode, FollowSettings, FollowedTrader } from '../../types/api'
import { CopyAccessNotice, useCopyBlocker } from './CopyAccessNotice'
import { copyErrorMessage, formatUsd } from './format'

const CHAINS = [
  { id: 'ethereum', label: 'Ethereum' },
  { id: 'arbitrum', label: 'Arbitrum' },
  { id: 'base', label: 'Base' },
  { id: 'optimism', label: 'Optimism' },
  { id: 'polygon', label: 'Polygon' },
  { id: 'bsc', label: 'BNB Chain' },
  { id: 'avalanche', label: 'Avalanche' },
  { id: 'solana', label: 'Solana' },
]

const MODES: { value: CopyMode; label: string; description: string }[] = [
  {
    value: 'notify',
    label: 'Follow only',
    description: 'Their trades show under My Copies. Nothing is traded for you.',
  },
  {
    value: 'fixed',
    label: 'Copy automatically, fixed amount',
    description: 'Each trade we can copy uses the same dollar amount.',
  },
  {
    value: 'percentage',
    label: 'Copy automatically, share of their trade',
    description: 'Each trade we can copy uses a percentage of its size.',
  },
]

type Amounts = Record<CopyLimitName, string>

const LIMIT_FIELDS: { name: CopyLimitName; label: string; hint: string; unit: '$' | '%' }[] = [
  { name: 'maxPerTrade', label: 'Most per trade', hint: 'No single copy goes above this.', unit: '$' },
  { name: 'dailyLimit', label: 'Most per day', hint: 'Starts again at midnight UTC.', unit: '$' },
  {
    name: 'totalLimit',
    label: 'Most in total',
    hint: 'Buys and sells both count. Copying stops when it is used up.',
    unit: '$',
  },
  {
    name: 'stopLoss',
    label: 'Stop after losing',
    hint: 'Pauses copying. It does not sell what you hold.',
    unit: '$',
  },
  {
    name: 'maxSlippage',
    label: 'Most slippage',
    hint: 'How far a price may move before a copy is dropped.',
    unit: '%',
  },
]

function chainAllowed(chainId: string, access: CopyAccess | undefined): boolean {
  return !!access?.signableChains.includes(chainId === 'solana' ? 'solana' : 'evm')
}

function initialAmounts(access: CopyAccess | undefined, saved: FollowedTrader | undefined): Amounts {
  const amount = (name: CopyLimitName) => {
    const value = saved?.settings[name] ?? access?.limits[name].default
    return value == null ? '' : String(value)
  }
  return {
    fixedAmount: amount('fixedAmount'),
    percentageAmount: amount('percentageAmount'),
    maxPerTrade: amount('maxPerTrade'),
    dailyLimit: amount('dailyLimit'),
    totalLimit: amount('totalLimit'),
    stopLoss: amount('stopLoss'),
    maxSlippage: amount('maxSlippage'),
  }
}

/** Same rules as the server, so mistakes show next to the form first. */
function findProblem(
  mode: CopyMode,
  amounts: Amounts,
  chains: string[],
  access: CopyAccess | undefined,
): string | null {
  if (mode === 'notify') return null
  if (!access) return 'Limits are unavailable right now.'
  const sizeField = mode === 'fixed' ? 'fixedAmount' : 'percentageAmount'
  const checks: { name: CopyLimitName; label: string; unit: '$' | '%' }[] = [
    {
      name: sizeField,
      label: mode === 'fixed' ? 'Amount per copy' : 'Share of their trade',
      unit: mode === 'fixed' ? '$' : '%',
    },
    ...LIMIT_FIELDS,
  ]
  for (const { name, label, unit } of checks) {
    const { min, max } = access.limits[name]
    const value = amounts[name].trim() === '' ? NaN : Number(amounts[name])
    if (!Number.isFinite(value) || value < min || value > max) {
      const show = (n: number) => (unit === '$' ? formatUsd(n) : `${n}%`)
      return `${label} must be between ${show(min)} and ${show(max)}.`
    }
  }
  const value = (name: CopyLimitName) => Number(amounts[name])
  if (mode === 'fixed' && value('fixedAmount') > value('maxPerTrade')) {
    return 'Amount per copy can’t be above the most per trade.'
  }
  if (value('maxPerTrade') > value('dailyLimit')) return 'Most per trade can’t be above the most per day.'
  if (value('dailyLimit') > value('totalLimit')) return 'Most per day can’t be above the most in total.'
  if (value('stopLoss') > value('totalLimit')) return 'Stop after losing can’t be above the most in total.'
  if (!chains.length) return 'Choose at least one chain.'
  return null
}

interface CopySettingsModalProps {
  onClose: () => void
  /** Resolves once the server has saved. Rejecting keeps the dialog open. */
  onSave: (settings: FollowSettings) => Promise<unknown>
  traderName?: string
  /** The saved follow when editing; leave out for a new one. */
  saved?: FollowedTrader
  /** Restart a paused follow as part of saving. */
  resuming?: boolean
}

/** Mount it only while open: the form starts from the current saved values. */
export function CopySettingsModal({
  onClose,
  onSave,
  traderName,
  saved,
  resuming = false,
}: CopySettingsModalProps) {
  const { data: access } = useCopyAccess()
  const blocker = useCopyBlocker()
  const savedAutomatic = saved?.copyMode === 'fixed' || saved?.copyMode === 'percentage'
  const [step, setStep] = useState<'edit' | 'confirm'>('edit')
  const [copyMode, setCopyMode] = useState<CopyMode>(
    saved && saved.copyMode !== 'paper' ? saved.copyMode : 'notify',
  )
  const [amounts, setAmounts] = useState<Amounts>(() => initialAmounts(access, saved))
  const [chains, setChains] = useState<string[] | null>(saved?.settings.chainFilter ?? null)
  const [touched, setTouched] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // The limits can arrive after the dialog opens. Fill the form then, unless
  // someone has already started typing.
  useEffect(() => {
    if (access && !touched) setAmounts(initialAmounts(access, saved))
  }, [access, saved, touched])

  const automatic = copyMode !== 'notify'
  const canUseAutomatic = blocker === null || (savedAutomatic && !resuming)
  // No saved filter means every chain the server can sign on.
  const selectedChains =
    chains ?? CHAINS.filter(chain => chainAllowed(chain.id, access)).map(chain => chain.id)
  const problem = findProblem(copyMode, amounts, selectedChains, access)
  const trader = traderName || 'this trader'

  const setAmount = (name: CopyLimitName, value: string) => {
    setTouched(true)
    setAmounts(previous => ({ ...previous, [name]: value }))
  }

  const toggleChain = (chainId: string) =>
    setChains(
      selectedChains.includes(chainId)
        ? selectedChains.filter(id => id !== chainId)
        : [...selectedChains, chainId],
    )

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await onSave(
        automatic
          ? {
              copyMode,
              ...(copyMode === 'fixed'
                ? { fixedAmount: Number(amounts.fixedAmount) }
                : { percentageAmount: Number(amounts.percentageAmount) }),
              maxPerTrade: Number(amounts.maxPerTrade),
              dailyLimit: Number(amounts.dailyLimit),
              totalLimit: Number(amounts.totalLimit),
              stopLoss: Number(amounts.stopLoss),
              maxSlippage: Number(amounts.maxSlippage),
              chainFilter: selectedChains,
              ...(resuming ? { resume: true } : {}),
            }
          : { copyMode: 'notify' },
      )
      onClose()
    } catch (cause) {
      setError(copyErrorMessage(cause))
      setSaving(false)
    }
  }

  if (step === 'confirm') {
    return (
      <CopyDialog
        key="confirm"
        title={resuming ? 'Resume automatic copying?' : savedAutomatic ? 'Save copying rules?' : 'Start automatic copying?'}
        onClose={onClose}
        locked={saving}
      >
        <ConfirmDetails
          trader={trader}
          copyMode={copyMode}
          amounts={amounts}
          chains={selectedChains}
          saved={saved}
          startsPaused={!!saved?.paused && !resuming}
          freshLimits={
            !savedAutomatic ||
            saved?.settings.totalLimit == null ||
            (resuming && saved.pauseReason === 'loss_limit')
          }
        />
        {error && <ErrorText>{error}</ErrorText>}
        <DialogActions
          backLabel="Back"
          onBack={() => {
            setError(null)
            setStep('edit')
          }}
          confirmLabel={
            saving ? 'Saving…' : resuming ? 'Resume copying' : savedAutomatic ? 'Save rules' : 'Start copying with my money'
          }
          onConfirm={() => void save()}
          disabled={saving}
        />
      </CopyDialog>
    )
  }

  return (
    <CopyDialog
      key="edit"
      title={saved ? `Copy settings for ${trader}` : `Follow ${trader}`}
      onClose={onClose}
      locked={saving}
    >
      <fieldset className="space-y-1.5">
        <legend className="mb-2 text-xs text-terminal-text-secondary">What should happen when they trade?</legend>
        {MODES.map(mode => {
          const disabled = mode.value !== 'notify' && !canUseAutomatic
          return (
            <label
              key={mode.value}
              className={`flex min-h-11 items-start gap-3 rounded-lg border p-2.5 transition-colors ${
                disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
              } ${
                copyMode === mode.value
                  ? 'border-sakura-600 bg-sakura-900/10'
                  : 'border-terminal-border hover:border-terminal-border-active'
              }`}
            >
              <input
                type="radio"
                name="copyMode"
                value={mode.value}
                checked={copyMode === mode.value}
                disabled={disabled}
                onChange={() => setCopyMode(mode.value)}
                className="mt-0.5 accent-sakura-500"
              />
              <span>
                <span className="block text-xs font-semibold text-terminal-text">{mode.label}</span>
                <span className="block text-[11px] leading-relaxed text-terminal-text-muted">{mode.description}</span>
              </span>
            </label>
          )
        })}
      </fieldset>

      <CopyAccessNotice blocker={blocker} hasCopying={savedAutomatic} />

      {automatic && (
        <>
          <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2">
            {copyMode === 'fixed' ? (
              <AmountField
                label="Amount per copy"
                hint="The same for buys and sells."
                unit="$"
                value={amounts.fixedAmount}
                onChange={value => setAmount('fixedAmount', value)}
              />
            ) : (
              <AmountField
                label="Share of their trade"
                hint="5% of a $1,000 trade copies $50."
                unit="%"
                value={amounts.percentageAmount}
                onChange={value => setAmount('percentageAmount', value)}
              />
            )}
            {LIMIT_FIELDS.map(field => (
              <AmountField
                key={field.name}
                label={field.label}
                hint={field.hint}
                unit={field.unit}
                value={amounts[field.name]}
                onChange={value => setAmount(field.name, value)}
              />
            ))}
          </div>

          <fieldset>
            <legend className="mb-2 text-xs text-terminal-text-secondary">Chains to copy on</legend>
            <div className="flex flex-wrap gap-2">
              {CHAINS.map(chain => {
                const checked = selectedChains.includes(chain.id)
                const disabled = !checked && !chainAllowed(chain.id, access)
                return (
                  <label
                    key={chain.id}
                    title={disabled ? 'You have no Suwappu wallet for this chain' : undefined}
                    className={`flex min-h-9 items-center gap-1.5 rounded border px-3 py-1.5 text-xs transition-colors ${
                      disabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'
                    } ${
                      checked
                        ? 'border-sakura-600 bg-sakura-900/10 text-terminal-text'
                        : 'border-terminal-border text-terminal-text-muted'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={() => toggleChain(chain.id)}
                      className="h-3 w-3 accent-sakura-500"
                    />
                    {chain.label}
                  </label>
                )
              })}
            </div>
          </fieldset>
        </>
      )}

      {savedAutomatic && !automatic && (
        <p className="text-xs leading-relaxed text-terminal-text-secondary">
          This turns automatic copying off. Tokens you already hold stay in your wallet.
        </p>
      )}
      {problem && <ErrorText>{problem}</ErrorText>}
      {error && <ErrorText>{error}</ErrorText>}
      <DialogActions
        backLabel="Cancel"
        onBack={onClose}
        confirmLabel={automatic ? 'Review' : saving ? 'Saving…' : saved ? 'Save' : 'Follow'}
        onConfirm={() => {
          setError(null)
          if (automatic) setStep('confirm')
          else void save()
        }}
        disabled={saving || !!problem || (automatic && !canUseAutomatic)}
      />
    </CopyDialog>
  )
}

function ConfirmDetails({
  trader,
  copyMode,
  amounts,
  chains,
  saved,
  startsPaused,
  freshLimits,
}: {
  trader: string
  copyMode: CopyMode
  amounts: Amounts
  chains: string[]
  saved?: FollowedTrader
  startsPaused: boolean
  freshLimits: boolean
}) {
  const usd = (name: CopyLimitName) => formatUsd(Number(amounts[name]))
  const used = !freshLimits && saved?.totalUsed ? ` (${formatUsd(saved.totalUsed)} already used)` : ''
  const rows: [string, string][] = [
    [
      'Each copy',
      copyMode === 'fixed'
        ? usd('fixedAmount')
        : `${Number(amounts.percentageAmount)}% of their trade, up to ${usd('maxPerTrade')}`,
    ],
    ['Most it can spend per day', usd('dailyLimit')],
    ['Most it can spend in total', `${usd('totalLimit')}${used}`],
    ['Pauses after losing', usd('stopLoss')],
    ['Most slippage', `${Number(amounts.maxSlippage)}%`],
    ['Chains', CHAINS.filter(chain => chains.includes(chain.id)).map(chain => chain.label).join(', ')],
  ]
  return (
    <>
      <p className="rounded-lg border border-terminal-warn/40 bg-terminal-warn/5 px-3 py-2.5 text-[13px] leading-relaxed text-terminal-text">
        <strong>This trades automatically with your money.</strong> When {trader} trades, Suwappu makes a matching
        trade from your Suwappu wallet without asking you first.
      </p>
      <dl className="divide-y divide-terminal-border/50">
        {rows.map(([label, value]) => (
          <div key={label} className="flex items-start justify-between gap-4 py-2 text-xs">
            <dt className="text-terminal-text-secondary">{label}</dt>
            <dd className="tnum text-right font-semibold text-terminal-text">{value}</dd>
          </div>
        ))}
      </dl>
      {freshLimits && !!saved && (
        <p className="text-xs leading-relaxed text-terminal-text">
          The total and loss limits start counting from zero now.
        </p>
      )}
      {startsPaused && (
        <p className="text-xs leading-relaxed text-terminal-text">
          Copying is paused and stays paused until you press Resume.
        </p>
      )}
      <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-terminal-text-secondary">
        <li>Past results don’t promise future ones. You can lose money.</li>
        <li>
          Losses are checked before each new copy, using estimated prices. Pausing doesn’t sell what you hold, so you
          can lose more than the limit if prices keep falling.
        </li>
        <li>
          Their sells are copied at the size you set here. That can sell tokens you already owned, or leave you
          holding part of what you bought.
        </li>
        <li>These limits cover {trader} only. Each trader you copy has their own.</li>
        <li>Tokens we can’t price are not copied. Network and swap fees also apply.</li>
        <li>
          To stop at any time, open Copy Trading, then Following, and press Pause or Stop. A copy that is already
          being sent can still go through.
        </li>
      </ul>
    </>
  )
}

function AmountField({
  label,
  hint,
  unit,
  value,
  onChange,
}: {
  label: string
  hint: string
  unit: '$' | '%'
  value: string
  onChange: (value: string) => void
}) {
  const id = useId()
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs text-terminal-text-secondary">
        {label} ({unit === '$' ? 'USD' : '%'})
      </label>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={value}
        onChange={event => onChange(event.target.value)}
        aria-describedby={`${id}-hint`}
        className="terminal-input min-h-11 w-full font-mono text-base sm:text-sm"
      />
      <p id={`${id}-hint`} className="mt-1 text-[11px] leading-snug text-terminal-text-muted">
        {hint}
      </p>
    </div>
  )
}

function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-xs leading-relaxed text-bear">
      {children}
    </p>
  )
}

function DialogActions({
  backLabel,
  onBack,
  confirmLabel,
  onConfirm,
  disabled,
}: {
  backLabel: string
  onBack: () => void
  confirmLabel: string
  onConfirm: () => void
  disabled: boolean
}) {
  return (
    <div className="flex gap-2 pt-1">
      <button type="button" onClick={onBack} className="terminal-button-secondary min-h-11 flex-1 text-sm">
        {backLabel}
      </button>
      <button
        type="button"
        onClick={onConfirm}
        disabled={disabled}
        className="terminal-button min-h-11 flex-[2] text-sm font-semibold"
      >
        {confirmLabel}
      </button>
    </div>
  )
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled])'

/** Modal shell: Escape closes, Tab stays inside, focus returns to the opener. */
export function CopyDialog({
  title,
  onClose,
  locked = false,
  children,
}: {
  title: string
  onClose: () => void
  /** While a save is in flight the dialog can't be dismissed. */
  locked?: boolean
  children: ReactNode
}) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    dialogRef.current?.focus()
    return () => {
      if (opener && document.contains(opener)) opener.focus()
    }
  }, [])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !locked) {
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Tab' || !dialogRef.current) return
    const items = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) return
    const active = document.activeElement
    if (event.shiftKey && (active === first || active === dialogRef.current)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return createPortal(
    <div
      className="terminal-theme-scrim fixed inset-0 z-[100] flex items-center justify-center p-3 backdrop-blur-sm"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !locked) onClose()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
        className="terminal-theme-overlay max-h-[90dvh] w-full max-w-md space-y-4 overflow-y-auto overscroll-contain rounded-xl border border-terminal-border p-4 outline-none sm:p-5"
      >
        <div className="flex items-start justify-between gap-3">
          <h3 id={titleId} className="min-w-0 break-words pt-1 text-sm font-semibold text-terminal-text">
            {title}
          </h3>
          <button
            type="button"
            onClick={onClose}
            disabled={locked}
            aria-label="Close"
            className="-mr-2 -mt-1 flex h-9 w-9 shrink-0 items-center justify-center text-lg leading-none text-terminal-text-muted hover:text-terminal-text"
          >
            &times;
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  )
}
