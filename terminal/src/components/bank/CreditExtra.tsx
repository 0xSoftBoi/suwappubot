import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { bank, type Invoice } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { useCreditScore, useInvoices } from '../../hooks/bank/useBankDomains'
import { MoneyAction } from './MoneyAction'
import { QState } from './GrowSpend'
import { accountName, moneyText, shortDate } from './format'
import { AccountSelect } from './AccountSelect'
import { AmountDisplay, Avatar, Button, EmptyState, ReviewRow, Section, Sheet, StatusPill, chainName, useMainButton } from './ui'

/** Unsecured line: score first, then request. Only one unsecured line per asset/chain; the server says so if one exists. */
export function UnsecuredLine({ asset, chain }: { asset: string; chain: string }) {
  const accounts = useBankAccounts()
  const score = useCreditScore(asset, chain)
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [review, setReview] = useState(false)
  const [acct, setAcct] = useState('')
  const eligible = (accounts.data ?? []).filter((a) => a.asset === asset && a.chain === chain)
  const a = eligible.find((x) => x.id === acct)
  const native = useMainButton(open && !review ? { text: 'Review', onClick: () => setReview(true), enabled: !!a } : null)
  const close = () => { setOpen(false); setReview(false); setAcct('') }
  return (
    <Section title="Credit with no collateral">
      <div className="px-4">
        <p className="text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Borrow {asset} on {chainName(chain)} without putting anything up. The limit and rate come from your score.</p>
        <QState query={score} what="Couldn't load your score." rows={1}>
          {(s) => <div className="mt-2"><ReviewRow label="Your score" value={s.score} /><ReviewRow label="Tier" value={s.tier.charAt(0).toUpperCase() + s.tier.slice(1)} />{s.aprBps != null && <ReviewRow label="Indicative rate" value={`${(s.aprBps / 100).toFixed(2)}% a year`} />}</div>}
        </QState>
        <div className="mt-3"><Button block variant="secondary" onClick={() => setOpen(true)}>Request a line</Button></div>
      </div>
      {open && !review && (
        <Sheet title="Request a credit line" onClose={close} footer={native ? undefined : <Button block disabled={!a} onClick={() => setReview(true)}>Review</Button>}>
          {eligible.length === 0
            ? <p className="text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Open a {asset} account on {chainName(chain)} first. Borrowed money is paid into it.</p>
            : <AccountSelect label="Borrowed money is paid into" accounts={eligible} value={acct} onChange={setAcct} />}
        </Sheet>
      )}
      {open && review && a && (
        <MoneyAction
          intent={['credit-unsecured', a.id, asset, chain]}
          title="Review credit line"
          lead="You request a line in"
          amount={<span className="bk-num text-[36px] leading-[40px] font-medium tracking-[-0.02em]">{asset}</span>}
          rows={[
            { label: 'Network', value: chainName(chain) },
            { label: 'Paid into', value: accountName(a) },
            { label: 'Limit', value: 'Set by your score, shown after approval' },
            { label: 'Fees', value: 'Shown on the line after approval' },
          ]}
          confirmLabel="Request line"
          run={(k) => bank.unsecuredLine({ accountId: a.id }, k)}
          successText="Request sent. Your limit shows on My lines once it is approved."
          onClose={() => { close(); void qc.invalidateQueries({ queryKey: ['bank'] }) }}
        />
      )}
    </Section>
  )
}

const FINANCEABLE = ['open', 'overdue', 'partially_paid']

/** Receivables financing: advance against an invoice you issued. The payer must have accepted it. */
export function Receivables() {
  const invoices = useInvoices('payee')
  const accounts = useBankAccounts()
  const assets = useBankAssets()
  const qc = useQueryClient()
  const [inv, setInv] = useState<Invoice | null>(null)
  const [review, setReview] = useState(false)
  const [acct, setAcct] = useState('')
  const dec = (i: Invoice) => assets.data?.find((a) => a.symbol === i.asset && a.chain === i.chain)?.decimals ?? null
  const eligible = inv ? (accounts.data ?? []).filter((a) => a.id === inv.payeeAccountId) : []
  const a = eligible.find((x) => x.id === acct) ?? (eligible.length === 1 ? eligible[0] : undefined)
  const can = (i: Invoice) => FINANCEABLE.includes(i.status) && !!i.acceptance?.acceptedAt
  const close = () => { setInv(null); setReview(false); setAcct('') }
  const native = useMainButton(inv && !review && can(inv) ? { text: 'Review', onClick: () => setReview(true), enabled: !!a } : null)
  const why = (i: Invoice) => i.acceptance?.required
    ? i.acceptance.acceptedAt ? `Accepted by the payer on ${shortDate(i.acceptance.acceptedAt)}` : 'Waiting for the payer to accept. Financing is refused until they do.'
    : 'This invoice has no named payer, so it cannot be accepted or financed.'
  const list = (d: Invoice[]) => d.filter((i) => i.status !== 'draft')
  return (
    <div className="pt-5">
      <p className="px-4 pb-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Get an advance on an invoice you sent. Financing is only offered once the payer has accepted it.</p>
      <QState query={invoices} what="Couldn't load your invoices." rows={3} isEmpty={(d) => list(d).length === 0} empty={<EmptyState icon="invoice" title="No invoices to finance" body="Invoices you send will show here once they are out." />}>
        {(d) => <Section>{list(d).map((i) => (
          <button key={i.id} type="button" onClick={() => setInv(i)} className="bk-focus group w-full text-left flex items-center gap-3 min-h-[60px] px-4 active:bg-[var(--bk-accent-wash)]">
            <Avatar icon="invoice" />
            <span className="flex-1 min-w-0 flex items-center gap-3 self-stretch py-2.5 border-b border-[var(--bk-line)] group-last:border-b-0">
              <span className="flex-1 min-w-0"><span className="block truncate text-[15px] leading-5 font-medium">{i.memo || i.reference || 'Invoice'}</span><span className="block truncate text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{can(i) ? 'Ready to finance' : i.acceptance?.acceptedAt ? 'Accepted' : 'Not accepted yet'}{i.dueAt ? ` · Due ${shortDate(i.dueAt)}` : ''}</span></span>
              <span className="shrink-0 flex flex-col items-end gap-1"><AmountDisplay minor={i.amountMinor} decimals={dec(i)} asset={i.asset} />{i.status !== 'open' && <StatusPill status={i.status === 'partially_paid' ? 'partial' : i.status} />}</span>
            </span>
          </button>
        ))}</Section>}
      </QState>

      {inv && !review && (
        <Sheet title="Finance this invoice" onClose={close} footer={can(inv) ? (native ? undefined : <Button block disabled={!a} onClick={() => setReview(true)}>Review</Button>) : undefined}>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] break-words">{inv.memo || inv.reference || 'Invoice'}</p>
          <div className="mt-1"><AmountDisplay size="lg" minor={inv.amountMinor} decimals={dec(inv)} asset={inv.asset} /></div>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-3">{why(inv)}</p>
          {can(inv) && (
            <div className="mt-4">
              {eligible.length > 1 || !a ? <AccountSelect label="The advance is paid into" accounts={eligible} value={acct} onChange={setAcct} /> : <ReviewRow label="The advance is paid into" value={accountName(a)} />}
            </div>
          )}
        </Sheet>
      )}
      {inv && review && a && (
        <MoneyAction
          intent={['credit-finance', a.id, inv.id]}
          title="Review advance"
          lead="Invoice you finance"
          amount={<AmountDisplay size="lg" minor={inv.amountMinor} decimals={dec(inv)} asset={inv.asset} />}
          rows={[
            { label: 'Advance paid into', value: accountName(a) },
            { label: 'Advance amount', value: 'Set by the lender, shown after approval' },
            { label: 'Fees', value: 'Shown after approval' },
          ]}
          confirmLabel="Request advance"
          run={(k) => bank.financeReceivable({ accountId: a.id, invoiceId: inv.id }, k)}
          renderResult={(r) => (r?.advanceMinor ? <p className="px-4 text-[15px]">Advance: {moneyText(r.advanceMinor, dec(inv), inv.asset)}</p> : null)}
          successText="Advance requested."
          onClose={() => { close(); void qc.invalidateQueries({ queryKey: ['bank'] }) }}
        />
      )}
    </div>
  )
}
