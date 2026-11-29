import { useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { bank, cmpMinor, parseToMinor, type Escrow, type EscrowMilestone } from '../../lib/bankApi'
import { useBankAssets } from '../../hooks/bank/useBankCore'
import { useEscrow } from '../../hooks/bank/useBankDomains'
import { AmountInput } from './Amount'
import { MoneyAction } from './MoneyAction'
import { TransferLine } from './TransferLine'
import { escrowLine } from './getPaidKit'
import { longDate } from './format'
import { Timeline, type TimelineStep } from './ui'
import { AmountDisplay, Button, ErrorState, ReviewRow, Sheet, Skeleton, amountParts, inputClass, useMainButton } from './ui'

type Role = 'payer' | 'payee' | 'arbiter'
type ActKind = 'deliver' | 'confirm' | 'dispute' | 'resolve' | 'refund'
type Act = { seq: number; a: ActKind; amount: string; step: 'input' | 'review' }

const ROLE_TEXT: Record<Role, string> = { payer: 'Buyer', payee: 'Seller', arbiter: 'Arbiter' }
const HOLDER: Record<string, string> = {
  funded: 'Held by escrow. Neither side can spend it until it is released or refunded.',
  delivered: 'Held by escrow until the buyer releases it.',
  disputed: 'Held by escrow while an arbiter decides.',
  released: 'Paid out to the seller.',
  refunded: 'Returned to the buyer.',
}
const TITLE: Record<ActKind, string> = { deliver: 'Mark as delivered', confirm: 'Release funds to the seller', dispute: 'Open a dispute', resolve: 'Resolve dispute', refund: 'Refund the buyer' }
const CONFIRM: Record<ActKind, string> = { deliver: 'Mark delivered', confirm: 'Release funds', dispute: 'Open dispute', resolve: 'Resolve', refund: 'Refund buyer' }
const SUCCESS: Record<ActKind, string> = { deliver: 'Marked as delivered. The buyer can release the money now.', confirm: 'Released. The seller has the money.', dispute: 'Dispute opened. The arbiter will decide.', resolve: 'Resolved. The money has been split as decided.', refund: 'Refunded. The buyer has the money back.' }

/** Text form of an amount for button labels ("$100.00"). */
function txt(minor: string, decimals: number | null, asset: string): string {
  const p = amountParts(minor, decimals, asset)
  return p ? `${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''}${p.code ? ' ' + p.code : ''}` : ''
}

function InputStep({ title, hint, ready, onReview, onClose, children }: { title: string; hint?: string; ready: boolean; onReview: () => void; onClose: () => void; children: React.ReactNode }) {
  const native = useMainButton({ text: 'Review', enabled: ready, onClick: onReview })
  return (
    <Sheet title={title} onClose={onClose} footer={!native ? <Button block disabled={!ready} onClick={onReview}>Review</Button> : undefined}>
      {hint && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mb-3">{hint}</p>}
      <div className="space-y-3">{children}</div>
    </Sheet>
  )
}

/** Role-aware escrow detail as a timeline of who holds the money and what releases it. Role rules mirror BankEscrowService (deliver: payee; confirm: payer; dispute: payer or payee; resolve: arbiter; refund: payee). The server enforces them too. */
export function EscrowDetail({ e, onClose }: { e: Escrow; onClose: () => void }) {
  const d = useEscrow(e.id)
  const assets = useBankAssets()
  const roleQs = useQueries({ queries: (['payer', 'payee', 'arbiter'] as Role[]).map((r) => ({ queryKey: ['bank', 'escrows', r], queryFn: async () => (await bank.escrows(r)).escrows, staleTime: 30_000 })) })
  const roles = (['payer', 'payee', 'arbiter'] as Role[]).filter((_, i) => roleQs[i]?.data?.some((x) => x.id === e.id))
  const decs = assets.data?.find((a) => a.symbol === e.asset && a.chain === e.chain)?.decimals ?? null
  const [act, setAct] = useState<Act | null>(null)
  const [text, setText] = useState('')
  const [release, setRelease] = useState('')
  const view = d.data
  const ms: EscrowMilestone[] = view?.milestones ?? []
  const has = (r: Role) => roles.includes(r)
  const hasArbiter = !!view?.escrow.arbiterOwnerId
  const status = view?.escrow.status ?? e.status
  const releaseMinor = act?.a === 'resolve' ? decs === null ? null : (parseToMinor(release, decs) ?? (/^0(\.0+)?$/.test(release.trim()) ? '0' : null)) : null
  const validRelease = releaseMinor !== null && act ? cmpMinor(releaseMinor, act.amount) <= 0 : false
  const close = () => { setAct(null); setText(''); setRelease(''); void d.refetch() }
  const money = (m: string) => <AmountDisplay size="row" minor={m} decimals={decs} asset={e.asset} />
  const amt = (m: string) => txt(m, decs, e.asset)
  const ready = !!act && decs !== null && (act.a === 'confirm' || act.a === 'refund' || (act.a === 'resolve' ? validRelease : text.trim().length > 0))
  const start = (m: EscrowMilestone, a: ActKind) => setAct({ seq: m.seq, a, amount: m.amountMinor, step: a === 'confirm' || a === 'refund' ? 'review' : 'input' })

  const can = (m: EscrowMilestone) => ({
    deliver: has('payee') && m.status === 'funded',
    confirm: has('payer') && (m.status === 'delivered' || (!hasArbiter && (m.status === 'funded' || m.status === 'disputed'))),
    dispute: hasArbiter && ((has('payer') && ['funded', 'delivered'].includes(m.status)) || (has('payee') && m.status === 'delivered')),
    resolve: has('arbiter') && m.status === 'disputed',
    refund: has('payee') && ['funded', 'delivered', 'disputed'].includes(m.status),
  })
  const primaryKind = (m: EscrowMilestone): ActKind | null => { const c = can(m); return c.deliver ? 'deliver' : c.confirm ? 'confirm' : c.resolve ? 'resolve' : null }
  const primaries = ms.map((m) => ({ m, k: primaryKind(m) })).filter((x): x is { m: EscrowMilestone; k: ActKind } => x.k !== null)
  const single = primaries.length === 1 ? primaries[0] : null
  const primaryLabel = (m: EscrowMilestone, k: ActKind) => (k === 'confirm' ? `Release ${amt(m.amountMinor)}` : TITLE[k])
  const native = useMainButton(single && !act ? { text: primaryLabel(single.m, single.k), onClick: () => start(single.m, single.k) } : null)

  const stepsFor = (m: EscrowMilestone): TimelineStep[] => {
    const s = m.status
    const transfers = (view?.transfers ?? []).filter((t) => t.milestoneSeq === m.seq)
    const paidLines = transfers.map((t) => <TransferLine key={t.transferId} label={`${t.kind === 'refund' ? 'Refund' : 'Release'} ${amt(t.amountMinor)}`} transferId={t.transferId} />)
    const delivered: TimelineStep = s === 'funded'
      ? { title: 'Delivery', detail: 'Waiting for the seller to deliver.', state: 'current' }
      : { title: 'Delivered', detail: <>{m.deliveredAt ? longDate(m.deliveredAt) : 'The seller marked it delivered.'}{m.deliveryProof && <span className="block mt-0.5 text-[var(--bk-ink)]">Proof: {m.deliveryProof}</span>}</>, state: s === 'refunded' && !m.deliveredAt && !m.deliveryProof ? 'todo' : 'done' }
    const last: TimelineStep = s === 'released' ? { title: 'Released to the seller', detail: <>{HOLDER.released}{paidLines}</>, state: 'done' }
      : s === 'refunded' ? { title: 'Refunded to the buyer', detail: <>{HOLDER.refunded}{paidLines}</>, state: 'done' }
        : s === 'disputed' ? { title: 'Dispute open', detail: 'The arbiter decides how the money is split.', state: 'alert' }
          : s === 'delivered' ? { title: 'Release', detail: m.autoReleaseAt ? `Waiting for the buyer. It releases by itself on ${longDate(m.autoReleaseAt)}.` : 'Waiting for the buyer to release it.', state: 'current' }
            : { title: 'Release', detail: 'Paid out when the buyer confirms delivery.', state: 'todo' }
    const steps: TimelineStep[] = [{ title: 'Funded', detail: `${amt(m.amountMinor)} put in escrow by the buyer.`, state: 'done' }]
    if (s === 'refunded' && !m.deliveredAt && !m.deliveryProof) return [...steps, last]
    return [...steps, delivered, last]
  }

  const title = e.description?.trim() || 'Escrow'
  return (
    <>
      <Sheet title={title} onClose={onClose}>
        <div>
          <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{escrowLine(status)}</p>
          <div className="mt-1"><AmountDisplay size="lg" minor={e.amountMinor} decimals={decs} asset={e.asset} /></div>
          <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{HOLDER[status] ?? ''}</p>
          {roles.length > 0 && <div className="mt-3"><ReviewRow label="Your role" value={roles.map((r) => ROLE_TEXT[r]).join(', ')} /></div>}
          {view?.fundingTransferId && <div className="mt-2"><TransferLine label="Funding transfer" transferId={view.fundingTransferId} /></div>}

          {d.isLoading && <div className="mt-5 space-y-3"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-3.5 w-2/3" /><Skeleton className="h-3.5 w-1/2" /></div>}
          {d.isError && <ErrorState what="Couldn't load this escrow's progress." error={d.error} onRetry={() => void d.refetch()} />}

          {ms.map((m) => {
            const c = can(m)
            const pk = primaryKind(m)
            return (
              <div key={m.id} className="mt-6 pt-4 border-t border-[var(--bk-line)]">
                {ms.length > 1 && (
                  <div className="flex items-baseline justify-between gap-3 mb-3">
                    <p className="text-[15px] leading-5 font-semibold min-w-0 break-words">Part {m.seq}{m.description ? `: ${m.description}` : ''}</p>
                    <span className="shrink-0">{money(m.amountMinor)}</span>
                  </div>
                )}
                <Timeline steps={stepsFor(m)} />
                {(pk || c.dispute || c.refund) && (
                  <div className="flex flex-col gap-1">
                    {pk && !(native && single && single.m.id === m.id) && <Button block onClick={() => start(m, pk)}>{primaryLabel(m, pk)}</Button>}
                    <div className="flex flex-wrap -ml-2">
                      {c.dispute && <Button variant="text" className="!text-[var(--bk-ink-2)]" onClick={() => start(m, 'dispute')}>Open a dispute</Button>}
                      {c.refund && <Button variant="destructive" onClick={() => start(m, 'refund')}>Refund the buyer</Button>}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
          {!d.isLoading && !d.isError && roles.length === 0 && !roleQs.some((q) => q.isLoading) && <p className="mt-5 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">You can follow this escrow here. There is nothing for your account to do on it.</p>}
          {native && <div aria-hidden className="h-16" />}
        </div>
      </Sheet>

      {act?.step === 'input' && act.a === 'deliver' && (
        <InputStep title="Proof of delivery" hint="A link or short description the buyer can check." ready={ready} onReview={() => setAct({ ...act, step: 'review' })} onClose={close}>
          <input aria-label="Proof of delivery" className={inputClass} maxLength={4000} value={text} onChange={(x) => setText(x.target.value)} autoComplete="off" />
        </InputStep>
      )}
      {act?.step === 'input' && act.a === 'dispute' && (
        <InputStep title="Why are you disputing?" hint="The arbiter reads this before deciding." ready={ready} onReview={() => setAct({ ...act, step: 'review' })} onClose={close}>
          <input aria-label="Reason for dispute" className={inputClass} maxLength={1000} value={text} onChange={(x) => setText(x.target.value)} autoComplete="off" />
        </InputStep>
      )}
      {act?.step === 'input' && act.a === 'resolve' && (
        <InputStep title="Resolve the dispute" hint={`Choose how much goes to the seller, up to ${amt(act.amount)}. The rest goes back to the buyer.`} ready={ready} onReview={() => setAct({ ...act, step: 'review' })} onClose={close}>
          <AmountInput ariaLabel="Amount to release to the seller" value={release} onChange={setRelease} symbol={e.asset} decimals={decs} />
          <input aria-label="Note" className={inputClass} placeholder="Note (optional)" maxLength={1000} value={text} onChange={(x) => setText(x.target.value)} autoComplete="off" />
        </InputStep>
      )}

      {act?.step === 'review' && ready && (
        <MoneyAction
          key={`${act.seq}-${act.a}`}
          intent={['escrow', e.id, act.seq, act.a, act.a === 'resolve' ? releaseMinor : null, act.a === 'deliver' || act.a === 'dispute' ? text : null]}
          title={TITLE[act.a]}
          lead={act.a === 'resolve' ? 'To the seller' : act.a === 'refund' ? 'Back to the buyer' : act.a === 'confirm' ? 'To the seller' : 'Amount in escrow'}
          amount={<AmountDisplay size="lg" minor={act.a === 'resolve' ? releaseMinor : act.amount} decimals={decs} asset={e.asset} />}
          rows={[
            ...(ms.length > 1 ? [{ label: 'Part', value: String(act.seq) }] : []),
            ...(act.a === 'resolve' && releaseMinor !== null ? [{ label: 'Back to the buyer', value: amt((BigInt(act.amount) - BigInt(releaseMinor)).toString()) }] : []),
            ...(act.a === 'deliver' ? [{ label: 'Proof', value: text }] : []),
            ...(act.a === 'dispute' ? [{ label: 'Reason', value: text }] : []),
            { label: 'Fee', value: 'None shown by the API' },
          ]}
          confirmLabel={CONFIRM[act.a]}
          destructive={act.a === 'refund'}
          successText={SUCCESS[act.a]}
          run={() => bank.escrowAction(e.id, act.seq, act.a, act.a === 'deliver' ? { proof: text } : act.a === 'dispute' ? { reason: text } : act.a === 'resolve' ? { releaseMinor: releaseMinor as string, ...(text.trim() ? { note: text } : {}) } : undefined)}
          onClose={close}
        />
      )}
    </>
  )
}
