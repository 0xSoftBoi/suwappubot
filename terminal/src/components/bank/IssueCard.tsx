import { useEffect, useState, type ReactNode, type InputHTMLAttributes } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, isNotAvailable } from '../../lib/bankApi'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { useIdempotencyKey } from '../../hooks/bank/useIdempotencyKey'
import { Field, Input, ErrorBox } from './BankUI'
import { AccountSelect } from './AccountSelect'
import { SAFE_TOP } from './BankShell'
import { Button, Icon, ReviewRow, Segmented, StickyAction, Stepper, useBackButton, useClosingConfirmation, useMainButton } from './ui'
import { a11yToast } from '@/lib/a11yToast'

type Addr = { line1: string; line2: string; city: string; state: string; postalCode: string; country: string }
const blank: Addr = { line1: '', line2: '', city: '', state: '', postalCode: '', country: '' }
const addrOk = (a: Addr) => !!a.line1.trim() && !!a.city.trim() && !!a.postalCode.trim() && /^[A-Za-z]{2}$/.test(a.country.trim())
const addrBody = (a: Addr) => ({ line1: a.line1.trim(), ...(a.line2.trim() ? { line2: a.line2.trim() } : {}), city: a.city.trim(), ...(a.state.trim() ? { state: a.state.trim() } : {}), postalCode: a.postalCode.trim(), country: a.country.trim().toUpperCase() })
const addrLine = (a: Addr) => [a.line1, a.line2, a.city, a.state, a.postalCode, a.country.toUpperCase()].map((x) => x.trim()).filter(Boolean).join(', ')

/** Input that scrolls itself clear of the keyboard when focused. */
function T({ label, hint, ...p }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  return (
    <Field label={label} hint={hint}>
      <Input {...p} onFocus={(e) => { const el = e.currentTarget; window.setTimeout(() => el.scrollIntoView({ block: 'center', behavior: 'smooth' }), 250) }} />
    </Field>
  )
}

function AddrFields({ v, set }: { v: Addr; set: (a: Addr) => void }) {
  return (
    <div className="space-y-3">
      <T label="Address line 1" value={v.line1} maxLength={200} autoComplete="address-line1" onChange={(e) => set({ ...v, line1: e.target.value })} />
      <T label="Address line 2 (optional)" value={v.line2} maxLength={200} autoComplete="address-line2" onChange={(e) => set({ ...v, line2: e.target.value })} />
      <div className="grid grid-cols-2 gap-3">
        <T label="City" value={v.city} maxLength={100} onChange={(e) => set({ ...v, city: e.target.value })} />
        <T label="State or region" value={v.state} maxLength={100} onChange={(e) => set({ ...v, state: e.target.value })} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <T label="Postal code" value={v.postalCode} maxLength={20} autoComplete="postal-code" onChange={(e) => set({ ...v, postalCode: e.target.value })} />
        <T label="Country" hint="2 letters, like US" value={v.country} maxLength={2} autoCapitalize="characters" onChange={(e) => set({ ...v, country: e.target.value })} />
      </div>
    </div>
  )
}

const H = ({ children, note }: { children: ReactNode; note?: string }) => (
  <div className="pt-2"><h3 className="text-[17px] leading-6 font-semibold">{children}</h3>{note && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">{note}</p>}</div>
)

/**
 * Card issuing as a stepped flow: card, cardholder details (required by the issuer), delivery for physical cards, review.
 * Same request body and idempotency intent as the single long form it replaces.
 */
export function IssueCard({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const accounts = useBankAccounts()
  const [step, setStep] = useState(0)
  const [type, setType] = useState<'virtual' | 'physical'>('virtual')
  const [accountId, setAccountId] = useState('')
  const [label, setLabel] = useState('')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [first, setFirst] = useState('')
  const [last, setLast] = useState('')
  const [dob, setDob] = useState('')
  const [billing, setBilling] = useState<Addr>(blank)
  const [ship, setShip] = useState<Addr>(blank)
  const [shipName, setShipName] = useState('')
  const [speed, setSpeed] = useState<'standard' | 'express' | 'priority'>('standard')
  const [terms, setTerms] = useState(false)
  // Key follows the exact payload: any edit is a new intent, reopening the sheet with the same inputs re-sends the same key.
  const key = useIdempotencyKey(JSON.stringify([type, accountId, label, name, email, phone, first, last, dob, billing, ship, shipName, speed, terms]))
  const dobParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob)
  const dobObj = dobParts ? { year: Number(dobParts[1]), month: Number(dobParts[2]), day: Number(dobParts[3]) } : null
  const individualGiven = !!(first.trim() || last.trim() || dob)
  const individualOk = !individualGiven || (!!first.trim() && !!last.trim() && !!dobObj)
  const youOk = !!name.trim() && addrOk(billing) && individualOk
  const shipOk = !!shipName.trim() && addrOk(ship)
  const valid = !!accountId && terms && youOk && (type === 'virtual' || shipOk)
  const m = useMutation({
    mutationFn: () => bank.issueCard({
      accountId, type, label: label.trim() || undefined, termsAccepted: terms,
      cardholder: {
        name: name.trim(), ...(email.trim() ? { email: email.trim() } : {}), ...(phone.trim() ? { phoneNumber: phone.trim() } : {}), billing: addrBody(billing),
        ...(individualGiven && dobObj ? { individual: { firstName: first.trim(), lastName: last.trim(), dob: dobObj } } : {}),
      },
      ...(type === 'physical' ? { shipping: { ...addrBody(ship), name: shipName.trim(), speed } } : {}),
    }, key.current()),
    onSuccess: () => { key.reset(); void qc.invalidateQueries({ queryKey: ['bank', 'cards'] }); a11yToast.success('Card requested'); onClose() },
    onError: (e) => key.settle(e),
  })

  const steps = type === 'physical' ? ['card', 'you', 'delivery', 'review'] as const : ['card', 'you', 'review'] as const
  const cur = steps[Math.min(step, steps.length - 1)]
  const last_ = cur === 'review'
  const stepOk = cur === 'card' ? !!accountId : cur === 'you' ? youOk : cur === 'delivery' ? shipOk : valid
  const dirty = !!(name || label || billing.line1 || first || last)
  useClosingConfirmation(dirty && !m.isPending)
  const back = () => { if (m.isPending) return; if (step === 0) onClose(); else setStep(step - 1) }
  useBackButton(back)
  const next = () => { if (last_) { if (valid && !m.isPending) m.mutate() } else setStep(step + 1) }
  const cta = last_ ? (type === 'physical' ? 'Order physical card' : 'Issue virtual card') : 'Continue'
  const native = useMainButton({ text: cta, onClick: next, enabled: stepOk, loading: m.isPending })
  useEffect(() => { document.getElementById('issue-scroll')?.scrollTo({ top: 0 }) }, [step])
  const off = m.isError && isNotAvailable(m.error)

  return createPortal(
    <div className="bk fixed inset-0 z-[65] flex flex-col max-w-xl mx-auto bk-overlay" style={{ paddingTop: SAFE_TOP }}>
      <header className="shrink-0 flex items-center gap-1 px-2 min-h-[48px]">
        <button type="button" aria-label={step === 0 ? 'Close' : 'Back'} onClick={back} className="bk-focus w-11 h-11 grid place-items-center"><Icon name={step === 0 ? 'cross' : 'back'} /></button>
        <h2 className="text-[15px] leading-5 font-semibold">Issue a card</h2>
      </header>
      <div className="shrink-0 pb-3"><Stepper step={Math.min(step, steps.length - 1) + 1} total={steps.length} title={{ card: 'Card', you: 'Cardholder', delivery: 'Delivery', review: 'Review' }[cur]} /></div>
      <div id="issue-scroll" className="flex-1 overflow-y-auto overscroll-contain pb-8">
        <div className="px-4 space-y-5">
          {cur === 'card' && (
            <>
              <H note="A virtual card works online right away. A physical card is posted to you.">Choose a card</H>
              <Segmented label="Card type" value={type} onChange={setType} options={[{ id: 'virtual', label: 'Virtual' }, { id: 'physical', label: 'Physical' }]} />
              <AccountSelect label="Spends from" accounts={accounts.data ?? []} value={accountId} onChange={setAccountId} />
              <T label="Name (optional)" hint="For example Ads or Travel. Only you see it." value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} />
            </>
          )}
          {cur === 'you' && (
            <>
              <H note="The card issuer requires these details. They are used to issue the card.">Who is the cardholder</H>
              <T label="Full name" value={name} maxLength={100} autoComplete="name" onChange={(e) => setName(e.target.value)} />
              <T label="Email (optional)" type="email" value={email} autoComplete="email" onChange={(e) => setEmail(e.target.value)} />
              <T label="Phone (optional)" type="tel" value={phone} maxLength={32} autoComplete="tel" onChange={(e) => setPhone(e.target.value)} />
              <H>Billing address</H>
              <AddrFields v={billing} set={setBilling} />
              <H note="Some issuers ask for this. Fill in all three or leave them empty.">Identity</H>
              <div className="grid grid-cols-2 gap-3">
                <T label="First name" value={first} maxLength={60} onChange={(e) => setFirst(e.target.value)} />
                <T label="Last name" value={last} maxLength={60} onChange={(e) => setLast(e.target.value)} />
              </div>
              <T label="Date of birth" type="date" value={dob} onChange={(e) => setDob(e.target.value)} />
              {!individualOk && <p className="text-[13px] leading-[18px] text-[var(--bk-fail)]">Give first name, last name and date of birth together, or leave all three empty.</p>}
            </>
          )}
          {cur === 'delivery' && (
            <>
              <H note="Where should we post the card?">Delivery</H>
              <T label="Recipient name" value={shipName} maxLength={100} onChange={(e) => setShipName(e.target.value)} />
              <AddrFields v={ship} set={setShip} />
              <div><span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">Delivery speed</span>
                <Segmented label="Delivery speed" value={speed} onChange={setSpeed} options={[{ id: 'standard', label: 'Standard' }, { id: 'express', label: 'Express' }, { id: 'priority', label: 'Priority' }]} /></div>
            </>
          )}
          {cur === 'review' && (
            <>
              <H note="Check the details, then accept the issuer terms.">Review</H>
              <div className="-mx-4 px-4">
                <ReviewRow label="Card" value={type === 'physical' ? 'Physical' : 'Virtual'} />
                <ReviewRow label="Spends from" value={(() => { const a = accounts.data?.find((x) => x.id === accountId); return a ? (a.label || (a.kind === 'savings' ? 'Savings' : 'Spending')) : '--' })()} />
                {label.trim() && <ReviewRow label="Name" value={label.trim()} />}
                <ReviewRow label="Cardholder" value={name.trim()} />
                <ReviewRow label="Billing address" value={addrLine(billing)} />
                {type === 'physical' && <ReviewRow label="Posted to" value={`${shipName.trim()}, ${addrLine(ship)}`} />}
                {type === 'physical' && <ReviewRow label="Delivery" value={speed.charAt(0).toUpperCase() + speed.slice(1)} />}
              </div>
              <label className="flex items-start gap-3 min-h-[44px] py-1 text-[15px] leading-5">
                <input type="checkbox" className="mt-0.5 w-5 h-5 accent-[var(--bk-accent)] shrink-0" checked={terms} onChange={(e) => setTerms(e.target.checked)} />
                <span>I accept the card issuer terms.</span>
              </label>
              {off ? (
                <div className="flex gap-3" role="alert">
                  <Icon name="card" size={20} className="shrink-0 mt-0.5 text-[var(--bk-ink-3)]" />
                  <div><p className="text-[15px] leading-5 font-semibold">Cards aren&apos;t available yet</p><p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">We can&apos;t issue cards right now. Nothing was charged. Try again later.</p></div>
                </div>
              ) : m.isError ? <ErrorBox error={m.error} /> : null}
            </>
          )}
        </div>
      </div>
      {!native && <StickyAction><Button block disabled={!stepOk} loading={m.isPending} onClick={next}>{cta}</Button></StickyAction>}
    </div>,
    document.body,
  )
}
