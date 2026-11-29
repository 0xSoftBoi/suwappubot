import { useEffect, useRef, useState } from 'react'
import { bank, BankApiError, isNotAvailable } from '../../lib/bankApi'
import { humanError } from './humanError'
import { Button, Icon, Sheet, useMainButton } from './ui'

/* Minimal typing for the slice of Stripe.js we use (loaded from js.stripe.com at runtime, never bundled). */
interface StripeEl { mount: (el: HTMLElement) => void; destroy: () => void }
interface StripeElements { create: (type: string, opts: Record<string, unknown>) => StripeEl }
interface StripeJs {
  createEphemeralKeyNonce: (o: { issuingCard: string }) => Promise<{ nonce?: string; error?: { message?: string } }>
  elements: () => StripeElements
}
declare global { interface Window { Stripe?: (pk: string) => StripeJs } }

const STRIPE_SRC = 'https://js.stripe.com/v3/'

function loadStripeJs(): Promise<void> {
  if (window.Stripe) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${STRIPE_SRC}"]`)
    const s = existing ?? document.createElement('script')
    s.addEventListener('load', () => resolve())
    // Drop the dead element so a retry injects a fresh script instead of waiting on one that already failed.
    s.addEventListener('error', () => { s.remove(); reject(new Error('Could not load the secure card display. Check your connection and try again.')) })
    if (!existing) { s.src = STRIPE_SRC; s.async = true; document.head.appendChild(s) }
  })
}

/** Our own thrown sentences are plain; anything technical (provider codes, ids) falls back to a generic line. */
function plainMessage(e: unknown): string {
  if (e instanceof Error && !(e instanceof BankApiError) && e.message && !/[_[\]{}]|\bundefined\b|\bnull\b/.test(e.message)) return e.message
  return e instanceof BankApiError ? humanError(e) : 'Could not start a secure session. Try again.'
}

const FIELD = 'rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line)] px-3.5 py-2.5'

/**
 * Card reveal via Stripe Issuing Elements (ephemeral-key flow). The card number, expiry and CVC render inside
 * Stripe-hosted iframes: they never pass through our JS state, props or logs. Stripe.js is fetched only when the
 * user taps reveal and the server confirms a publishable key exists. Closing the sheet destroys the frames.
 */
export function RevealCard({ cardId, providerCardId, provider, onClose }: { cardId: string; providerCardId?: string; provider: string; onClose: () => void }) {
  const [state, setState] = useState<'idle' | 'loading' | 'shown' | 'unavailable' | 'error'>('idle')
  const [msg, setMsg] = useState('')
  const numRef = useRef<HTMLDivElement>(null)
  const expRef = useRef<HTMLDivElement>(null)
  const cvcRef = useRef<HTMLDivElement>(null)
  const mounted = useRef<StripeEl[]>([])
  const timer = useRef<number | undefined>(undefined)

  const hide = () => {
    mounted.current.forEach((e) => { try { e.destroy() } catch { /* already gone */ } })
    mounted.current = []
    window.clearTimeout(timer.current)
    setState('idle')
  }
  useEffect(() => () => { mounted.current.forEach((e) => { try { e.destroy() } catch { /* noop */ } }); window.clearTimeout(timer.current) }, [])

  const reveal = async () => {
    setState('loading'); setMsg('')
    try {
      if (provider !== 'stripe') { setState('unavailable'); return }
      if (!providerCardId) { setMsg('This card cannot show its details here yet.'); setState('unavailable'); return }
      const cfg = await bank.revealConfig()
      await loadStripeJs()
      if (!window.Stripe) throw new Error('Secure card display did not load.')
      const stripe = window.Stripe(cfg.publishableKey)
      const n = await stripe.createEphemeralKeyNonce({ issuingCard: providerCardId })
      if (!n.nonce) throw new Error(n.error?.message ?? 'Could not start a secure session.')
      const k = await bank.revealKey(cardId, n.nonce)
      const els = stripe.elements()
      if (k.providerCardId !== providerCardId) throw new Error('Could not start a secure session.')
      const common = { issuingCard: k.providerCardId, nonce: n.nonce, ephemeralKeySecret: k.ephemeralKeySecret, style: { base: { fontSize: '17px', fontFamily: 'ui-monospace, monospace', color: '#ECEDEF' } } }
      setState('shown')
      // Wait a tick so the mount targets are rendered.
      await new Promise((r) => setTimeout(r, 0))
      const pairs: Array<[string, HTMLDivElement | null]> = [['issuingCardNumberDisplay', numRef.current], ['issuingCardExpiryDisplay', expRef.current], ['issuingCardCvcDisplay', cvcRef.current]]
      for (const [type, el] of pairs) { if (!el) continue; const e = els.create(type, common); e.mount(el); mounted.current.push(e) }
      timer.current = window.setTimeout(hide, 60_000)
    } catch (e) {
      if (isNotAvailable(e)) { setState('unavailable'); return }
      setMsg(plainMessage(e)); setState('error')
    }
  }

  const showing = state === 'shown'
  const native = useMainButton(state === 'idle' || state === 'error' || state === 'loading' ? { text: 'Show card details', onClick: () => void reveal(), loading: state === 'loading' } : null)

  return (
    <Sheet
      title="Card details" onClose={onClose}
      footer={state === 'unavailable' ? undefined : showing
        ? <Button block variant="secondary" onClick={hide}>Hide details</Button>
        : native ? undefined : <Button block loading={state === 'loading'} onClick={() => void reveal()}>Show card details</Button>}
    >
      {state === 'unavailable' ? (
        <div className="flex gap-3 py-2">
          <Icon name="lock" size={20} className="shrink-0 mt-0.5 text-[var(--bk-ink-3)]" />
          <div>
            <p className="text-[15px] leading-5 font-semibold">Card details aren&apos;t available yet</p>
            <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">{msg || 'We can\'t show the number here yet. Your card still works for payments.'}</p>
          </div>
        </div>
      ) : showing ? (
        <div aria-label="Card details shown securely by the card provider" className="space-y-2">
          <div className={FIELD}><p className="text-[12px] leading-4 text-[var(--bk-ink-2)]">Card number</p><div ref={numRef} className="h-7" /></div>
          <div className="grid grid-cols-2 gap-2">
            <div className={FIELD}><p className="text-[12px] leading-4 text-[var(--bk-ink-2)]">Expires</p><div ref={expRef} className="h-7" /></div>
            <div className={FIELD}><p className="text-[12px] leading-4 text-[var(--bk-ink-2)]">Security code</p><div ref={cvcRef} className="h-7" /></div>
          </div>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pt-1">These hide again after 60 seconds.</p>
        </div>
      ) : (
        <div className="flex gap-3 py-2">
          <Icon name="lock" size={20} className="shrink-0 mt-0.5 text-[var(--bk-ink-3)]" />
          <div>
            <p className="text-[15px] leading-5 font-semibold">Shown only by the card provider</p>
            <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">Your number, expiry and security code appear in a secure frame. We never see or store them.</p>
            {state === 'error' && <p role="alert" className="text-[13px] leading-[18px] text-[var(--bk-fail)] mt-2 break-words">{msg}</p>}
          </div>
        </div>
      )}
    </Sheet>
  )
}
