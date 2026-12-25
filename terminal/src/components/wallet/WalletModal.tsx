import { useState, useEffect, useMemo, useCallback, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import QRCode from 'qrcode'
import toast from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { useSendFunds, useWalletSummary } from '../../hooks/useWallet'
import {
  addressProblem,
  checkAmount,
  detailText,
  endSend,
  sendProgress,
  unknownSend,
  type SendFailure,
  type SendOutcome,
  type SendProgress,
} from '../../lib/sendFunds'
import { TerminalButton, TerminalSkeleton } from '../foundation'
import type { RecentSend, WalletBalance, WalletSummary } from '../../types/api'

type Tab = 'deposit' | 'withdraw'

// A deposit address belongs to an address FAMILY, not to a chain: one EVM
// address receives on every EVM network. Offering six chips over a single
// address presented a choice that does not exist — switching them changed the
// label and nothing else, which is what made the picker look broken. Polymarket
// models deposits the same way (evm / svm / btc / tron), and it is the only
// framing that lets the wrong-network warning name something true.
// See docs/research/deposit-ux-2026.md.
const DEPOSIT_FAMILIES: {
  id: string
  label: string
  type: 'evm' | 'solana'
  /** Chain ids that credit to this address — used to match balances. */
  chains: string[]
  /** Human list for the warning. Every network here shares the address. */
  networks: string
}[] = [
  {
    id: 'evm',
    label: 'EVM networks',
    type: 'evm',
    chains: ['ethereum', 'base', 'arbitrum', 'optimism', 'polygon', 'bsc'],
    networks: 'Ethereum, Base, Arbitrum, Optimism, Polygon or BSC',
  },
  {
    id: 'solana',
    label: 'Solana',
    type: 'solana',
    chains: ['solana'],
    networks: 'Solana',
  },
]

const EXPLORER_TX: Record<string, string> = {
  ethereum: 'https://etherscan.io/tx/',
  base: 'https://basescan.org/tx/',
  arbitrum: 'https://arbiscan.io/tx/',
  optimism: 'https://optimistic.etherscan.io/tx/',
  polygon: 'https://polygonscan.com/tx/',
  bsc: 'https://bscscan.com/tx/',
  solana: 'https://solscan.io/tx/',
}

const NETWORK_LABELS: Record<string, string> = {
  bsc: 'BNB Chain',
  opbnb: 'opBNB',
  zksync: 'zkSync',
}

function networkLabel(chain: string): string {
  return NETWORK_LABELS[chain] ?? chain.charAt(0).toUpperCase() + chain.slice(1)
}

function short(a: string) {
  return a.length > 16 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
  useEffect(() => {
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)')
    const handler = (e: MediaQueryListEvent) => setReduced(e.matches)
    mql.addEventListener('change', handler)
    setReduced(mql.matches)
    return () => mql.removeEventListener('change', handler)
  }, [])
  return reduced
}

function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          toast.error('Could not copy')
        }
      }}
      className="terminal-theme-control shrink-0 rounded-[7px] px-2.5 py-1 text-xs font-semibold text-terminal-text transition-colors"
    >
      {copied ? '✓ Copied' : label}
    </button>
  )
}

// Small circular progress ring used inside the hold-to-confirm button. Purely
// decorative (aria-hidden) — the button's own label carries the meaning.
function HoldRing({ progress }: { progress: number }) {
  const size = 18
  const stroke = 2.5
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90 shrink-0" aria-hidden>
      <circle cx={size / 2} cy={size / 2} r={r} stroke="currentColor" strokeOpacity={0.3} strokeWidth={stroke} fill="none" />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke="currentColor"
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - progress)}
      />
    </svg>
  )
}

// Press-and-hold confirm — friction as a trust signal on an irreversible
// money action. Pure presentation: `onConfirm` is the EXISTING submit
// handler and fires exactly once, only once the hold (or the two-step
// fallback) completes.
//
// A11y: keyboard users can hold Enter/Space for the same timed interaction.
// Under `prefers-reduced-motion: reduce` (any input device) the timed hold is
// replaced entirely by a two-step tap-tap confirm — no animation, no timing
// dependency.
function HoldToConfirmButton({
  onConfirm,
  disabled,
  pending,
  label,
  pendingLabel = 'Submitting…',
  holdMs = 800,
}: {
  onConfirm: () => void
  disabled?: boolean
  pending?: boolean
  label: string
  pendingLabel?: string
  holdMs?: number
}) {
  const reducedMotion = usePrefersReducedMotion()
  const [progress, setProgress] = useState(0)
  const [holding, setHolding] = useState(false)
  const [armed, setArmed] = useState(false)
  const rafRef = useRef<number | null>(null)
  const startRef = useRef<number | null>(null)
  const firedRef = useRef(false)
  const armTimerRef = useRef<number | null>(null)

  const stopHold = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
    startRef.current = null
    setHolding(false)
    setProgress(0)
  }, [])

  const tick = useCallback(
    (ts: number) => {
      if (startRef.current === null) startRef.current = ts
      const p = Math.min(1, (ts - startRef.current) / holdMs)
      setProgress(p)
      if (p >= 1) {
        if (!firedRef.current) {
          firedRef.current = true
          stopHold()
          onConfirm()
        }
        return
      }
      rafRef.current = requestAnimationFrame(tick)
    },
    [holdMs, onConfirm, stopHold]
  )

  const startHold = useCallback(() => {
    if (disabled || pending || reducedMotion || rafRef.current !== null) return
    firedRef.current = false
    setHolding(true)
    rafRef.current = requestAnimationFrame(tick)
  }, [disabled, pending, reducedMotion, tick])

  // Unmount cleanup only.
  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
      if (armTimerRef.current !== null) window.clearTimeout(armTimerRef.current)
    },
    []
  )

  // Two-step fallback auto-disarms after a few seconds so a stray later tap
  // can't land as an unintended confirm.
  useEffect(() => {
    if (!armed) return
    armTimerRef.current = window.setTimeout(() => setArmed(false), 4000)
    return () => {
      if (armTimerRef.current !== null) window.clearTimeout(armTimerRef.current)
    }
  }, [armed])

  if (reducedMotion) {
    return (
      <>
        <button
          type="button"
          disabled={disabled || pending}
          onClick={() => {
            if (armed) {
              setArmed(false)
              onConfirm()
            } else {
              setArmed(true)
            }
          }}
          aria-label={armed ? `Tap again to ${label.toLowerCase()}` : label}
          className={`w-full rounded-lg py-2.5 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
            armed
              ? 'bg-terminal-warn/15 text-terminal-warn ring-1 ring-terminal-warn/50 hover:bg-terminal-warn/20'
              : 'bg-sakura-500 text-terminal-on-accent hover:bg-sakura-600'
          }`}
        >
          {pending ? pendingLabel : armed ? 'Tap again to confirm' : label}
        </button>
        <span className="sr-only" role="status" aria-live="polite">
          {armed ? `Armed — tap once more to ${label.toLowerCase()}.` : ''}
        </span>
      </>
    )
  }

  return (
    <button
      type="button"
      disabled={disabled || pending}
      onPointerDown={(e) => {
        e.preventDefault()
        startHold()
      }}
      onPointerUp={stopHold}
      onPointerLeave={stopHold}
      onPointerCancel={stopHold}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
          e.preventDefault()
          startHold()
        }
      }}
      onKeyUp={(e) => {
        if (e.key === 'Enter' || e.key === ' ') stopHold()
      }}
      aria-label={label}
      className="relative flex w-full touch-none select-none items-center justify-center gap-2 rounded-lg bg-sakura-500 py-2.5 text-sm font-semibold text-terminal-on-accent transition-colors hover:bg-sakura-600 disabled:cursor-not-allowed disabled:opacity-60"
    >
      <HoldRing progress={progress} />
      <span>{pending ? pendingLabel : holding ? 'Keep holding…' : label}</span>
    </button>
  )
}

type TimelineState = 'done' | 'active' | 'pending'

// Shared "Submitted → Confirming → Credited" row. Used for both the deposit
// guide (no per-tx data exists, so it's an honest "what happens next"
// explainer) and the send result (grounded in the send response and the
// server's record of it).
function TimelineStep({
  index,
  label,
  note,
  state,
}: {
  index: number
  label: string
  note?: string
  state: TimelineState
}) {
  return (
    <div className="flex items-start gap-2.5">
      <span
        aria-hidden
        className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
          state === 'done'
            ? 'bg-bull-dim text-bull'
            : state === 'active'
              ? 'pulse-live bg-sakura-500/15 text-sakura-500 ring-1 ring-sakura-500/40'
              : 'bg-terminal-bg-tertiary/50 text-terminal-text-muted'
        }`}
      >
        {state === 'done' ? '✓' : index}
      </span>
      <div className="min-w-0 flex-1 pt-px">
        <div className={`text-[12px] font-medium ${state === 'pending' ? 'text-terminal-text-muted' : 'text-terminal-text'}`}>
          {label}
        </div>
        {note && <div className="text-[11px] text-terminal-text-muted">{note}</div>}
      </div>
    </div>
  )
}

// Receive panel: address family → QR + copyable address + a warning that names
// every network the address accepts. Balances auto-refresh in the background so
// an incoming deposit shows up on its own.
function DepositView({
  evmAddress,
  solanaAddress,
  balances,
  loaded,
  families = DEPOSIT_FAMILIES,
  selfCustody = false,
  creditableTokens,
}: {
  evmAddress: string | null
  solanaAddress: string | null
  balances: WalletBalance[]
  loaded: boolean
  // Families this account can actually receive into. A connected external
  // wallet signs for exactly one, so we never present an EVM address as a place
  // to send SOL.
  families?: typeof DEPOSIT_FAMILIES
  // Self-custody: the address shown is the user's own connected wallet.
  selfCustody?: boolean
  // Tokens the deposit watcher actually credits. Anything else sent to the
  // address is not detected, and the panel says so rather than implying
  // everything lands.
  creditableTokens?: string[]
}) {
  const [familyId, setFamilyId] = useState(() => families[0]?.id ?? 'evm')
  const [qr, setQr] = useState<
    { status: 'idle' } | { status: 'loading' } | { status: 'ready'; src: string } | { status: 'error' }
  >({ status: 'idle' })
  const [qrAttempt, setQrAttempt] = useState(0)
  // `families` narrows once the session resolves which wallet is connected, so a
  // stale selection must fall back instead of leaving `def` undefined.
  useEffect(() => {
    if (families.length && !families.some((f) => f.id === familyId)) setFamilyId(families[0].id)
  }, [families, familyId])
  const def = families.find((f) => f.id === familyId) ?? families[0]
  const address = def?.type === 'solana' ? solanaAddress : evmAddress

  useEffect(() => {
    if (!address) {
      setQr({ status: 'idle' })
      return
    }
    let cancelled = false
    setQr({ status: 'loading' })
    QRCode.toDataURL(address, { margin: 1, width: 220, color: { dark: '#0b1622', light: '#ffffff' } })
      .then((src) => {
        if (!cancelled) setQr({ status: 'ready', src })
      })
      .catch(() => {
        if (!cancelled) setQr({ status: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [address, qrAttempt])

  // Honest, presentation-only balance-increase signal, per (chain, token).
  // Two hard rules learned in review: (1) never baseline before the wallet
  // summary has actually loaded — a cold cache starts at [] and the first
  // real fetch would read as a "credit"; (2) never sum different tokens into
  // one number — 100 USDC swapped to 5M PEPE is not a 4,999,900 deposit.
  // We also only claim what we can see: a balance increase, not that *the*
  // deposit landed (an unrelated fill on the same chain can move balances).
  const chainTokenAmounts = useMemo(() => {
    const m = new Map<string, number>()
    // Sum per token across every chain in the family — the address is shared, so
    // a credit can land on any of them.
    for (const b of balances) {
      if (!def?.chains.includes(b.chain)) continue
      m.set(b.token, (m.get(b.token) ?? 0) + b.amount)
    }
    return m
  }, [balances, def])
  const baselineRef = useRef<Map<string, number> | null>(null)
  const [creditedToken, setCreditedToken] = useState<string | null>(null)
  const credited = creditedToken !== null

  useEffect(() => {
    // Family switch: drop the baseline; it re-arms from loaded data below.
    baselineRef.current = null
    setCreditedToken(null)
  }, [familyId])

  useEffect(() => {
    if (!loaded) return
    if (baselineRef.current === null) {
      baselineRef.current = new Map(chainTokenAmounts)
      return
    }
    for (const [token, amount] of chainTokenAmounts) {
      const prev = baselineRef.current.get(token) ?? 0
      if (amount > prev) {
        setCreditedToken(token)
        return
      }
    }
  }, [loaded, chainTokenAmounts])

  return (
    <div className="space-y-3">
      {/* One chip per address family. With a single family there is nothing to
          choose, so we render no control rather than a decorative one. */}
      {families.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {families.map((f) => (
            <button
              key={f.id}
              onClick={() => setFamilyId(f.id)}
              className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                familyId === f.id
                  ? 'bg-sakura-500/15 text-sakura-600 ring-1 ring-sakura-500/40'
                  : 'text-terminal-text-secondary hover:bg-terminal-bg-tertiary/60 hover:text-terminal-text'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      )}

      {address ? (
        <>
          <div className="flex flex-col items-center gap-3 rounded-xl border border-terminal-border bg-terminal-bg p-4">
            {qr.status === 'ready' ? (
              <img src={qr.src} alt="Deposit QR" className="h-40 w-40 rounded-lg" />
            ) : qr.status === 'error' ? (
              <div
                role="status"
                className="flex h-40 w-40 flex-col items-center justify-center gap-2 rounded-lg border border-terminal-hairline-strong bg-terminal-bg-tertiary/30 px-3 text-center"
              >
                <span className="text-lg" aria-hidden>
                  ⚠
                </span>
                <span className="text-[11px] text-terminal-text-muted">Couldn’t generate QR code</span>
                <button
                  onClick={() => setQrAttempt((n) => n + 1)}
                  className="terminal-theme-control rounded-[7px] px-2.5 py-1 text-[11px] font-semibold text-terminal-text"
                >
                  Retry
                </button>
              </div>
            ) : (
              <TerminalSkeleton width={160} height={160} radius="card" label="Generating deposit QR code" />
            )}
            <div className="flex w-full items-center gap-2 rounded-lg bg-terminal-bg-tertiary/60 px-3 py-2">
              <span className="min-w-0 flex-1 break-all font-mono text-[11px] text-terminal-text">
                {address}
              </span>
              <CopyButton value={address} />
            </div>
          </div>

          {/* Name the networks outright. "Only send Ethereum-network tokens"
              was false — this one address also accepts Base, Arbitrum and the
              rest, and a user reading the old copy would think it did not. */}
          <div className="rounded-lg border border-terminal-warn/40 bg-terminal-warn/10 px-3 py-2 text-[11px] text-terminal-warn">
            ⚠ Send only on <b>{def?.networks}</b>. This one address receives on all of them. Sending
            from any other network can lose funds.
          </div>

          {/* The watcher books an allowlist, nothing else. Saying so is the
              difference between a deposit page and a trap: anything else sent
              here is not detected and will not appear as a balance. */}
          {creditableTokens && creditableTokens.length > 0 && (
            <div className="rounded-lg border border-terminal-border bg-terminal-bg px-3 py-2 text-[11px] text-terminal-text-secondary">
              Only <b className="text-terminal-text">{creditableTokens.join(' and ')}</b> are
              credited. Other tokens — including {def?.type === 'evm' ? 'ETH and other native coins' : 'SOL'} —
              are not detected and will not show up in your balance.
            </div>
          )}

          {credited && (
            <div className="flex items-center gap-2 rounded-lg border border-bull/30 bg-bull-dim px-3 py-2 text-[12px] font-medium text-bull">
              <span aria-hidden>✓</span> Balance increased — {creditedToken} is up on this chain
            </div>
          )}

          {/* Already holding funds elsewhere? An address cannot move them —
              a route can. /bridge is the shipped flow: ranked routes, custody
              disclosure, and in-flight tracking that survives a reload. */}
          <a
            href="/bridge"
            className="flex items-center justify-between gap-2 rounded-lg border border-terminal-border bg-terminal-bg px-3 py-2.5 transition-colors hover:border-sakura-500/40 hover:bg-terminal-bg-tertiary/40"
          >
            <span className="min-w-0">
              <span className="block text-[12px] font-medium text-terminal-text">
                Funds on another chain?
              </span>
              <span className="block text-[11px] text-terminal-text-muted">
                Bridge them over instead of sending manually
              </span>
            </span>
            <span aria-hidden className="text-terminal-text-muted">
              →
            </span>
          </a>

          <div>
            <div className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-terminal-text-muted">
              What happens next
            </div>
            <div role="status" aria-live="polite" className="space-y-2 rounded-lg border border-terminal-border bg-terminal-bg p-3">
              <TimelineStep index={1} label="Submitted" note="Sent from your wallet or exchange" state="pending" />
              <TimelineStep
                index={2}
                label="Confirming"
                note="Held until the network confirms — longest on Polygon"
                state="pending"
              />
              <TimelineStep
                index={3}
                label="Credited"
                note={credited ? 'Balance increase detected just now' : 'Credited to your balance'}
                state={credited ? 'done' : 'pending'}
              />
            </div>
          </div>
        </>
      ) : (
        <div className="rounded-lg border border-terminal-border bg-terminal-bg px-3 py-6 text-center text-sm text-terminal-text-muted">
          {selfCustody
            ? `Connect a wallet to receive on ${def?.networks ?? 'this network'}.`
            : `No ${def?.label ?? ''} deposit address available on your account yet.`}
        </div>
      )}
    </div>
  )
}

// Instruction copy must match the control the user actually gets: under
// prefers-reduced-motion HoldToConfirmButton renders a two-step tap confirm,
// where holding does nothing.
function HoldHint() {
  const reducedMotion = usePrefersReducedMotion()
  return (
    <p className="text-center text-[11px] text-terminal-text-muted">
      {reducedMotion
        ? 'Tap to arm, then tap again to confirm.'
        : 'Press and hold to confirm (or hold Enter). Release early to cancel.'}
    </p>
  )
}

function InfoBox({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'warn' | 'bad' }) {
  const colors = {
    neutral: 'border-terminal-border bg-terminal-bg text-terminal-text-secondary',
    warn: 'border-terminal-warn/40 bg-terminal-warn/10 text-terminal-warn',
    bad: 'border-bear/40 bg-bear-dim text-bear',
  }
  return <div className={`rounded-lg border px-3 py-2 text-[12px] ${colors[tone]}`}>{children}</div>
}

const usd = (value: number) =>
  value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })

const balanceKey = (b: WalletBalance) => `${b.chain}:${b.token}`

// After the send left the browser. Every state here comes from the send response
// or the server's own record of the send, never from a timer.
function SendResult({
  send,
  record,
  recordsLoadedAt,
  onDone,
}: {
  send: SendOutcome
  record: RecentSend | undefined
  recordsLoadedAt: number
  onDone: (keepDetails: boolean) => void
}) {
  const progress = sendProgress(send, record, recordsLoadedAt)
  const { params } = send
  const txHash = record?.txHash ?? send.txHash
  const explorerBase = EXPLORER_TX[params.chain]
  const settled = progress === 'complete' || progress === 'refunded' || progress === 'not_found'

  // The server holds this send but the network still hasn't settled it. The key
  // is kept, so repeating the very same send can't become a second one.
  const overdue = progress === 'checking' && !!record && recordsLoadedAt > send.at + OVERDUE_AFTER_MS

  // The server has answered for good, so this send is no longer an open question.
  useEffect(() => {
    if (settled) endSend(send.key, { forgetKey: progress !== 'not_found' })
  }, [settled, progress, send.key])

  const copy: Record<SendProgress, { title: string; body: string }> = {
    confirming: {
      title: 'Send submitted',
      body: 'It’s on its way. The network usually confirms within a few minutes.',
    },
    checking: {
      title: 'Submitted, we’re checking',
      body: 'We don’t have confirmation from the network yet. Don’t send it again: it will either complete or be refunded to your balance.',
    },
    complete: { title: 'Send complete', body: 'The network confirmed this send.' },
    refunded: {
      title: 'Send didn’t go through',
      body: 'The money is back in your Suwappu balance.',
    },
    not_found: {
      title: 'Nothing was sent',
      body: 'This send never reached us, so your balance is unchanged. You can start it again.',
    },
  }

  return (
    <div className="space-y-3 py-1">
      <div role="status" aria-live="polite" className="space-y-1 text-center">
        <div className="text-sm font-semibold text-terminal-text">{copy[progress].title}</div>
        <p className="text-[12px] text-terminal-text-secondary">
          {overdue
            ? 'This is taking much longer than usual. We’re still checking. Don’t send it again. Contact support with the details below.'
            : copy[progress].body}
        </p>
      </div>

      {!settled || progress === 'complete' ? (
        <div className="space-y-2 rounded-lg border border-terminal-border bg-terminal-bg p-3">
          <TimelineStep
            index={1}
            label="Submitted"
            note={progress === 'checking' ? 'Waiting to hear back' : 'Sent to the network'}
            state={progress === 'checking' ? 'active' : 'done'}
          />
          <TimelineStep
            index={2}
            label="Confirmed"
            note={progress === 'complete' ? 'Included on the network' : undefined}
            state={progress === 'complete' ? 'done' : progress === 'confirming' ? 'active' : 'pending'}
          />
        </div>
      ) : null}

      <div className="space-y-1.5 rounded-lg border border-terminal-border bg-terminal-bg p-3 text-[12px]">
        <Row label="Amount" value={`${params.amount} ${params.token}`} mono />
        <Row label="Network" value={networkLabel(params.chain)} />
        <Row label="To" value={params.toAddress} mono />
      </div>

      {txHash && progress !== 'not_found' && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {explorerBase ? (
            <a
              href={explorerBase + txHash}
              target="_blank"
              rel="noreferrer"
              className="terminal-theme-control rounded-[7px] px-3 py-1.5 text-xs font-semibold text-sakura-600"
            >
              View transaction ↗
            </a>
          ) : (
            <span className="font-mono text-[11px] text-terminal-text-muted">{short(txHash)}</span>
          )}
          <CopyButton value={txHash} label="Copy tx" />
        </div>
      )}

      {/* No way back to the form while the outcome is unknown: that would be an
          invitation to send twice. Closing the window is always possible. */}
      {(progress !== 'checking' || overdue) && (
        <TerminalButton
          variant="secondary"
          className="w-full"
          onClick={() => {
            if (overdue) endSend(send.key, { forgetKey: false })
            onDone(progress === 'refunded' || progress === 'not_found')
          }}
        >
          {progress === 'refunded' || progress === 'not_found' ? 'Back to the form' : 'Done'}
        </TerminalButton>
      )}
    </div>
  )
}

// Same window after which the server accepts another send.
const OVERDUE_AFTER_MS = 30 * 60 * 1000

const SEND_OFF_COPY: Record<'off' | 'paused' | 'unavailable', string> = {
  off: 'Sending to outside addresses isn’t switched on in the terminal yet. Your balance is safe here.',
  paused: 'Sending is paused right now. Your balance is safe. Check back shortly.',
  unavailable: 'We can’t load your send settings right now, so sending is off. Try again in a moment.',
}

// Send panel: pick a balance → exact amount → checked address → review with the
// full address → press-and-hold. The server repeats every check.
function SendView({ summary, loadedAt }: { summary: WalletSummary; loadedAt: number }) {
  const { userId, needsTradingProof } = useAuth()
  const sendFunds = useSendFunds()
  const { balances, send } = summary
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [toAddress, setToAddress] = useState('')
  const [review, setReview] = useState(false)
  const [failure, setFailure] = useState<SendFailure | null>(null)
  // Restored from an earlier visit when that send's outcome was never learned.
  const [result, setResult] = useState<SendOutcome | null>(() => unknownSend(userId))

  const sendable = useMemo(() => balances.filter((b) => b.sendable), [balances])
  // Looked up fresh on every refresh, so a changed balance is re-checked.
  const selected = sendable.find((b) => balanceKey(b) === selectedKey) ?? (selectedKey ? null : sendable[0]) ?? null

  const checked = selected && amount.trim() ? checkAmount(amount, selected) : null
  const exact = checked?.amount ?? null
  const addressError =
    selected && toAddress.trim()
      ? addressProblem(toAddress, selected, summary.evmDepositAddress, balances)
      : null
  const usdValue = exact && selected?.priceUsd ? Number(exact) * selected.priceUsd : null

  const limitError = (() => {
    if (usdValue === null || !send) return null
    if (send.perSendLimitUsd !== undefined && usdValue > send.perSendLimitUsd) {
      return `Over your limit of ${usd(send.perSendLimitUsd)} per transaction. Change it in the Telegram bot under /set → Limits.`
    }
    if (send.dailyRemainingUsd !== undefined && usdValue > send.dailyRemainingUsd) {
      return `Over your 24-hour limit: ${usd(send.dailyRemainingUsd)} left. Change it in the Telegram bot under /set → Limits.`
    }
    if (send.twoFactorFromUsd != null && usdValue >= send.twoFactorFromUsd) {
      return `Sends of ${usd(send.twoFactorFromUsd)} or more need your 2FA code. Use the Suwappu Telegram bot for this one.`
    }
    return null
  })()
  const amountError = checked?.error ?? limitError
  const ready =
    !!selected && !!exact && !amountError && !!toAddress.trim() && !addressError && !needsTradingProof && !send?.unresolved

  const edit = (change: () => void) => {
    setFailure(null)
    change()
  }

  const submit = async () => {
    if (!ready || !selected || !exact || sendFunds.isPending) return
    setFailure(null)
    try {
      setResult(
        await sendFunds.mutateAsync({
          chain: selected.chain,
          token: selected.token,
          amount: exact,
          toAddress: toAddress.trim(),
        })
      )
    } catch (e) {
      setFailure({ ...(e as SendFailure), message: detailText(e, 'This send didn’t go through. Your balance is unchanged.') })
      setReview(false)
    }
  }

  if (result) {
    return (
      <SendResult
        send={result}
        record={send?.recent.find((r) => r.idempotencyKey === result.key)}
        recordsLoadedAt={send && send.reason !== 'unavailable' ? loadedAt : 0}
        onDone={(keepDetails) => {
          setResult(null)
          setReview(false)
          if (!keepDetails) setAmount('')
        }}
      />
    )
  }

  if (!send?.enabled) {
    return <InfoBox>{SEND_OFF_COPY[send?.reason ?? 'off']}</InfoBox>
  }

  if (balances.length === 0) {
    return <InfoBox>You have no balance to send yet. Deposit funds first.</InfoBox>
  }

  if (sendable.length === 0) {
    return <InfoBox>None of your balances can be sent from the terminal yet.</InfoBox>
  }

  if (review && selected && exact) {
    return (
      <div className="space-y-3">
        <div className="rounded-xl border border-terminal-border bg-terminal-bg p-4">
          <div className="break-all text-center text-2xl font-semibold text-terminal-text">
            <span className="font-mono tnum">{exact}</span>{' '}
            <span className="text-sm font-normal text-terminal-text-muted">{selected.token}</span>
          </div>
          <div className="mt-1 text-center text-[12px] text-terminal-text-muted">
            {usdValue === null ? 'USD value —' : `≈ ${usd(usdValue)}`}
          </div>
          <div className="mt-3 space-y-1.5 text-[12px]">
            <Row label="Network" value={networkLabel(selected.chain)} />
            <Row label="Network fee" value="Paid by Suwappu" />
          </div>
          <div className="mt-3 text-[12px]">
            <div className="text-terminal-text-muted">To address</div>
            <div className="mt-1 break-all rounded-lg bg-terminal-bg-tertiary/60 px-3 py-2 font-mono text-terminal-text">
              {toAddress.trim()}
            </div>
          </div>
        </div>
        <InfoBox tone="warn">
          This can’t be reversed. Check every character of the address, and that it accepts{' '}
          {selected.token} on {networkLabel(selected.chain)}.
        </InfoBox>
        {!ready && (
          <InfoBox tone="bad">
            {amountError ?? addressError ?? 'Something changed since you started. Go back and check this send.'}
          </InfoBox>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setReview(false)}
            disabled={sendFunds.isPending}
            className="terminal-theme-control flex-1 rounded-lg py-2.5 text-sm font-semibold text-terminal-text-secondary disabled:opacity-50"
          >
            Back
          </button>
          <div className="flex-1">
            <HoldToConfirmButton
              onConfirm={submit}
              disabled={!ready || sendFunds.isPending}
              pending={sendFunds.isPending}
              label="Confirm send"
              pendingLabel="Sending…"
            />
          </div>
        </div>
        <HoldHint />
      </div>
    )
  }

  const failedField = (field: SendFailure['field']) => (failure?.field === field ? failure?.message : undefined)
  const shownAmountError = amountError ?? failedField('amount')
  const shownAddressError = addressError ?? failedField('toAddress')
  const generalFailure =
    failure && failure.field !== 'amount' && failure.field !== 'toAddress' ? failure.message : null

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) {
          setFailure(null)
          setReview(true)
        }
      }}
    >
      {generalFailure && (
        <div role="alert">
          <InfoBox tone="bad">{generalFailure}</InfoBox>
        </div>
      )}
      {needsTradingProof && (
        <InfoBox tone="warn">Reconnect with a wallet, passkey, or Telegram before sending.</InfoBox>
      )}
      {send.unresolved && (
        <InfoBox tone="warn">
          Your last send is still confirming. You can start another once it finishes, usually within a few
          minutes.
        </InfoBox>
      )}

      {/* Balance picker */}
      <div role="group" aria-labelledby="send-from-label">
        <div id="send-from-label" className="mb-1 text-[11px] uppercase tracking-wide text-terminal-text-muted">
          From balance
        </div>
        <div className="max-h-32 space-y-1 overflow-y-auto">
          {balances.map((b) => {
            const on = selected !== null && balanceKey(selected) === balanceKey(b)
            return (
              <button
                key={balanceKey(b)}
                type="button"
                aria-pressed={on}
                disabled={!b.sendable}
                onClick={() =>
                  edit(() => {
                    setSelectedKey(balanceKey(b))
                    setAmount('')
                  })
                }
                className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                  on
                    ? 'border-sakura-500 bg-sakura-500/10'
                    : 'border-terminal-border enabled:hover:bg-terminal-bg-tertiary/40'
                }`}
              >
                <span className="min-w-0">
                  <span className="text-sm font-semibold text-terminal-text">{b.token}</span>
                  <span className="ml-2 text-[11px] text-terminal-text-muted">
                    {networkLabel(b.chain)}
                    {b.sendable ? '' : ' · can’t be sent from here yet'}
                  </span>
                </span>
                <span className="min-w-0 break-all text-right font-mono text-xs tnum text-terminal-text-secondary">
                  {b.amountText ?? b.amount}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Amount */}
      <div>
        <div className="mb-1 flex items-center justify-between gap-2 text-[11px] uppercase tracking-wide text-terminal-text-muted">
          <label htmlFor="send-amount">Amount</label>
          {selected && (
            <button
              type="button"
              onClick={() => edit(() => setAmount(selected.amountText ?? ''))}
              className="min-w-0 break-all text-right text-sakura-600 hover:underline"
            >
              Max <span className="font-mono tnum">{selected.amountText}</span> {selected.token}
            </button>
          )}
        </div>
        <input
          id="send-amount"
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          onChange={(e) => edit(() => setAmount(e.target.value.replace(/[^\d.,]/g, '')))}
          placeholder="0.00"
          aria-invalid={!!shownAmountError}
          aria-describedby="send-amount-note"
          className="terminal-input w-full font-mono"
        />
        <p
          id="send-amount-note"
          aria-live="polite"
          className={`mt-1 text-[11px] ${shownAmountError ? 'text-bear' : 'text-terminal-text-muted'}`}
        >
          {shownAmountError ??
            (exact ? (usdValue === null ? 'USD value —' : `≈ ${usd(usdValue)}`) : '')}
        </p>
      </div>

      {/* Destination address */}
      <div>
        <label
          htmlFor="send-address"
          className="mb-1 block text-[11px] uppercase tracking-wide text-terminal-text-muted"
        >
          To address {selected ? `(${networkLabel(selected.chain)})` : ''}
        </label>
        <div className="flex gap-1.5">
          <input
            id="send-address"
            value={toAddress}
            onChange={(e) => edit(() => setToAddress(e.target.value))}
            placeholder="0x…"
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            aria-invalid={!!shownAddressError}
            aria-describedby="send-address-note"
            className="terminal-input w-full min-w-0 font-mono text-xs"
          />
          <button
            type="button"
            onClick={async () => {
              try {
                const text = (await navigator.clipboard.readText()).trim()
                edit(() => setToAddress(text))
              } catch {
                toast.error('Clipboard unavailable')
              }
            }}
            className="terminal-theme-control shrink-0 rounded-[7px] px-2.5 text-xs font-semibold text-terminal-text"
          >
            Paste
          </button>
        </div>
        <p
          id="send-address-note"
          aria-live="polite"
          className={`mt-1 text-[11px] ${shownAddressError ? 'text-bear' : 'text-terminal-text-muted'}`}
        >
          {shownAddressError ?? (toAddress.trim() ? 'Address format looks right.' : '')}
        </p>
      </div>

      <button
        type="submit"
        disabled={!ready}
        className="w-full rounded-lg bg-sakura-500 py-2.5 text-sm font-semibold text-terminal-on-accent transition-colors hover:bg-sakura-600 disabled:cursor-not-allowed disabled:opacity-50"
      >
        Review send
      </button>
      {send.dailyRemainingUsd !== undefined && (
        <p className="text-center text-[11px] text-terminal-text-muted">
          {usd(send.dailyRemainingUsd)} left of your 24-hour limit
        </p>
      )}
    </form>
  )
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="shrink-0 text-terminal-text-muted">{label}</span>
      <span className={`min-w-0 break-all text-right text-terminal-text ${mono ? 'font-mono tnum' : ''}`}>{value}</span>
    </div>
  )
}

export function WalletModal({
  open,
  onClose,
  initialTab = 'deposit',
}: {
  open: boolean
  onClose: () => void
  initialTab?: Tab
}) {
  const [tab, setTab] = useState<Tab>(initialTab)
  const { isExternalWallet, connectedAddress, walletAddress, externalChain } = useAuth()
  const { data: summary, dataUpdatedAt, isError, refetch } = useWalletSummary(open)

  useEffect(() => {
    if (open) setTab(initialTab)
  }, [open, initialTab])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    if (open) window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const balances = useMemo(() => summary?.balances ?? [], [summary])

  // A connected wallet receives at its own address. Prefer the authenticated
  // session's wallet over wagmi's `connectedAddress`: wagmi is EVM-only, so a
  // Phantom session has no `connectedAddress` and would otherwise show nothing.
  const externalAddress = walletAddress ?? connectedAddress ?? null
  // A family is only offered when we hold an address for it. The server returns
  // null for a family whose deposits nothing credits yet.
  const custodialFamilies = useMemo(
    () =>
      DEPOSIT_FAMILIES.filter((f) =>
        f.type === 'solana' ? !!summary?.solanaDepositAddress : !!summary?.evmDepositAddress
      ),
    [summary?.evmDepositAddress, summary?.solanaDepositAddress]
  )

  const externalIsSolana = externalChain === 'solana'
  // Only the family this wallet can actually control.
  const externalFamilies = useMemo(
    () => DEPOSIT_FAMILIES.filter((f) => (externalIsSolana ? f.type === 'solana' : f.type === 'evm')),
    [externalIsSolana]
  )

  if (!open) return null

  return createPortal(
    <div
      className="terminal-theme-scrim fixed inset-0 z-[100] flex items-start justify-center px-4 pt-[10vh] backdrop-blur-sm"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Deposit or send"
        className="terminal-theme-overlay w-full max-w-md overflow-hidden rounded-2xl"
      >
        <div className="hairline-b flex items-center justify-between px-4 py-3">
          <div className="flex gap-1">
            {(['deposit', 'withdraw'] as Tab[]).map((t) => (
              <button
                key={t}
                aria-pressed={tab === t}
                onClick={() => setTab(t)}
                className={`rounded-lg px-3 py-1.5 text-sm font-semibold capitalize transition-colors ${
                  tab === t ? 'bg-sakura-500/12 text-sakura-600' : 'text-terminal-text-secondary hover:text-terminal-text'
                }`}
              >
                {t === 'withdraw' ? 'Send' : t}
              </button>
            ))}
          </div>
          <button onClick={onClose} aria-label="Close" className="text-terminal-text-muted hover:text-terminal-text">
            ✕
          </button>
        </div>

        <div className="max-h-[75vh] overflow-y-auto p-4">
          {isExternalWallet ? (
            // Non-custodial: the user controls their own keys.
            <div className="space-y-3">
              {tab === 'deposit' ? (
                <>
                  <p className="text-sm text-terminal-text">
                    You’re signed in with your own wallet — receive funds directly to it:
                  </p>
                  {/* Same picker as the custodial flow: a self-custody user still
                      has to choose which network they are sending from, and still
                      needs the QR and the wrong-network warning. */}
                  <DepositView
                    evmAddress={externalIsSolana ? null : externalAddress}
                    solanaAddress={externalIsSolana ? externalAddress : null}
                    balances={balances}
                    loaded={summary !== undefined}
                    families={externalFamilies}
                    selfCustody
                  />
                </>
              ) : (
                <p className="py-6 text-center text-sm text-terminal-text-muted">
                  Your funds stay in your own wallet — use <b>Swap</b> to move or convert them, or send
                  directly from your wallet app.
                </p>
              )}
            </div>
          ) : tab === 'deposit' ? (
            <DepositView
              evmAddress={summary?.evmDepositAddress ?? null}
              solanaAddress={summary?.solanaDepositAddress ?? null}
              balances={balances}
              loaded={summary !== undefined}
              // Offer only families a deposit to which is actually credited.
              // Solana comes back null until its watcher ships, and an address
              // nothing books must not be presented as a way to add funds.
              families={custodialFamilies}
              creditableTokens={summary?.creditableTokens}
            />
          ) : summary ? (
            <SendView summary={summary} loadedAt={dataUpdatedAt} />
          ) : isError ? (
            <div className="space-y-3 py-4 text-center text-sm text-terminal-text-secondary" role="alert">
              <p>We couldn’t load your balances.</p>
              <TerminalButton variant="secondary" onClick={() => refetch()}>
                Try again
              </TerminalButton>
            </div>
          ) : (
            <TerminalSkeleton height={220} radius="card" label="Loading your balances" />
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
