import { ChoiceSelect } from '../../components/bank/AccountSelect'
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { bank, formatMinor, isMinor, parseToMinor, transferIdOf, type PayrollSchedule } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { usePayees } from '../../hooks/bank/useBankDomains'
import { ErrorBox, Field, Input, QueryState, Sheet } from '../../components/bank/BankUI'
import { AmountInput } from '../../components/bank/Amount'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { AmountDisplay, Button, EmptyState, Section, Segmented, SkeletonList, TransactionRow, chainName } from '../../components/bank/ui'
import { accountName } from '../../components/bank/format'
import { Band, Line, PagePrimary, ToggleRow, usePrimary } from '../../components/bank/ui'
import { AccountSelect } from '../../components/bank/AccountSelect'

const FREQ = ['weekly', 'biweekly', 'monthly'] as const
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const FREQ_LABEL: Record<(typeof FREQ)[number], string> = { weekly: 'Weekly', biweekly: 'Every 2 weeks', monthly: 'Monthly' }
const ord = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`

/** "Monthly on the 1st at 09:00". */
export function cadence(s: Pick<PayrollSchedule, 'frequency' | 'dayOfMonth' | 'dayOfWeek' | 'localTime'>): string {
  const f = s.frequency as (typeof FREQ)[number]
  const base = f === 'monthly' ? `Monthly${s.dayOfMonth ? ` on the ${ord(s.dayOfMonth)}` : ''}` : `${f === 'biweekly' ? 'Every 2 weeks' : 'Weekly'}${typeof s.dayOfWeek === 'number' ? ` on ${DAYS[s.dayOfWeek]}` : ''}`
  return `${base}${s.localTime ? ` at ${s.localTime}` : ''}`
}

type PayLine = { payeeId: string; amount: string; ewa: string }

export function CreateSchedule({ onClose }: { onClose: () => void }) {
  const accounts = useBankAccounts()
  const payees = usePayees()
  const [funding, setFunding] = useState('')
  const [name, setName] = useState('')
  const [freq, setFreq] = useState<(typeof FREQ)[number]>('monthly')
  const [tz, setTz] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [dow, setDow] = useState(1)
  const [dom, setDom] = useState('1')
  const [time, setTime] = useState('09:00')
  const [auto, setAuto] = useState(false)
  const [lines, setLines] = useState<PayLine[]>([{ payeeId: '', amount: '', ewa: '' }])
  const [review, setReview] = useState(false)
  const a = accounts.data?.find((x) => x.id === funding)
  const d = typeof a?.decimals === 'number' && Number.isInteger(a.decimals) ? a.decimals : null
  const items = lines.map((l) => ({ l, m: d !== null ? parseToMinor(l.amount, d) : null, ewaN: l.ewa.trim() ? Number(l.ewa) : undefined }))
  const domN = Number(dom)
  const ok = !!a && !!name.trim() && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) && items.length > 0 && items.every((i) => i.l.payeeId && i.m && (i.ewaN === undefined || (Number.isInteger(i.ewaN) && i.ewaN >= 1 && i.ewaN <= 10000))) && (freq === 'monthly' ? Number.isInteger(domN) && domN >= 1 && domN <= 31 : true)
  const total = items.reduce((t, i) => t + (i.m ? BigInt(i.m) : 0n), 0n).toString()
  const setLine = (i: number, p: Partial<PayLine>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...p } : l)))
  const primary = usePrimary(!review ? { text: 'Review', onClick: () => setReview(true), enabled: ok } : null)
  const when = `${cadence({ frequency: freq, dayOfMonth: freq === 'monthly' ? domN : null, dayOfWeek: freq === 'monthly' ? null : dow, localTime: time })} (${tz})`
  if (review && a) {
    return (
      <MoneyAction
        intent={['payroll-schedule', funding, name.trim(), freq, tz, time, freq === 'monthly' ? domN : dow, auto, items.map((i) => [i.l.payeeId, i.m, i.ewaN ?? null])]}
        title="Review payroll schedule"
        lead="Each run pays"
        amount={<AmountDisplay size="lg" minor={total} decimals={d} asset={a.asset} />}
        rows={[
          { label: 'Name', value: name.trim() }, { label: 'Paid from', value: accountName(a) },
          { label: 'When', value: when },
          { label: 'People', value: String(items.length) },
          { label: 'Each run', value: auto ? 'Pays on its own' : 'Waits for your approval' }, { label: 'Fee', value: 'None listed' },
        ]}
        confirmLabel="Create schedule"
        note={auto ? 'Automatic runs send real money on schedule.' : undefined}
        successText="Schedule created."
        run={(k) => bank.createSchedule({ fundingAccountId: funding, name: name.trim(), frequency: freq, timezone: tz, localTime: time, ...(freq === 'monthly' ? { dayOfMonth: domN } : { dayOfWeek: dow }), autoApprove: auto, items: items.map((i) => ({ payeeId: i.l.payeeId, amountMinor: i.m, ...(i.ewaN ? { ewaBps: i.ewaN } : {}) })) }, k)}
        onClose={onClose}
      />
    )
  }
  return (
    <Sheet title="New payroll schedule" onClose={onClose} footer={primary ?? undefined}>
      <div className="space-y-4">
        <Field label="Name"><Input value={name} maxLength={120} placeholder="Monthly payroll" onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Paid from"><AccountSelect accounts={accounts.data ?? []} value={funding} onChange={setFunding} title="Paid from" /></Field>
        <Segmented label="How often" options={FREQ.map((f) => ({ id: f, label: FREQ_LABEL[f] }))} value={freq} onChange={setFreq} />
        {freq === 'monthly' ? <Field label="Day of the month (1 to 31)"><Input inputMode="numeric" value={dom} onChange={(e) => setDom(e.target.value)} /></Field> : <Field label="Day of the week"><ChoiceSelect label="Day of the week" value={String(dow)} onChange={(v) => setDow(Number(v))} options={DAYS.map((x, i) => ({ id: String(i), title: x }))} /></Field>}
        <div className="grid grid-cols-2 gap-3"><Field label="Time (24 hour)"><Input value={time} maxLength={5} onChange={(e) => setTime(e.target.value)} /></Field><Field label="Time zone"><Input value={tz} onChange={(e) => setTz(e.target.value)} /></Field></div>
        <div>
          <p className="text-[13px] font-medium text-[var(--bk-ink-2)] mb-1">Who gets paid</p>
          <div className="space-y-4">
            {lines.map((l, i) => (
              <div key={i} className="space-y-2 pb-3 border-b border-[var(--bk-line)] last:border-b-0">
                <ChoiceSelect label="Person" placeholder="Choose a person" value={l.payeeId} onChange={(v) => setLine(i, { payeeId: v })} options={(payees.data ?? []).filter((p) => p.status !== 'archived').map((p) => ({ id: p.id, title: p.name, meta: p.currency }))} />
                <AmountInput value={l.amount} onChange={(v) => setLine(i, { amount: v })} symbol={a?.asset} decimals={d} ariaLabel="Amount" />
                <Field label="Early pay limit (optional)" hint="How much of their accrued pay they can take early, in basis points. 5000 is 50%."><Input inputMode="numeric" value={l.ewa} onChange={(e) => setLine(i, { ewa: e.target.value })} /></Field>
                {lines.length > 1 && <Button variant="destructive" onClick={() => setLines(lines.filter((_, k) => k !== i))}>Remove this person</Button>}
              </div>
            ))}
          </div>
          <Button variant="text" onClick={() => setLines([...lines, { payeeId: '', amount: '', ewa: '' }])}>Add another person</Button>
        </div>
        <div className="-mx-5"><ToggleRow title="Pay without waiting for approval" meta="Each run goes out on its own at the set time." checked={auto} onChange={setAuto} /></div>
      </div>
    </Sheet>
  )
}

/** Worker side: payouts made to me, plus earned-wage access against a schedule I am a payee on. */
export function MyPayouts() {
  const qc = useQueryClient()
  const assets = useBankAssets()
  const q = useQuery({ queryKey: ['bank', 'my-payouts'], queryFn: async () => (await bank.myPayouts()).payouts, retry: 1 })
  const [pairKey, setPairKey] = useState('')
  const [amt, setAmt] = useState('')
  const pairs = Array.from(new Map((q.data ?? []).filter((r) => r.scheduleId && r.payeeId).map((r) => [`${r.scheduleId}|${r.payeeId}`, { sid: r.scheduleId as string, pid: r.payeeId as string, name: r.payee }] as const)).values())
  const check = pairs.find((p) => `${p.sid}|${p.pid}` === pairKey) ?? pairs[0] ?? null
  const [review, setReview] = useState(false)
  const avail = useQuery({ queryKey: ['bank', 'ewa', check?.sid, check?.pid], queryFn: () => bank.scheduleAdvanceAvailable(check!.sid, check!.pid), enabled: !!check, retry: 0 })
  const ad = avail.data && typeof avail.data.decimals === 'number' && Number.isInteger(avail.data.decimals) && avail.data.asset ? { symbol: avail.data.asset, decimals: avail.data.decimals } : null
  const m = ad ? parseToMinor(amt, ad.decimals) : null
  const cappedAt = avail.data && isMinor(avail.data.availableMinor) ? BigInt(avail.data.availableMinor) : null
  const valid = !!m && cappedAt !== null && BigInt(m) <= cappedAt
  const showAdvance = !!ad && !!avail.data
  return (
    <>
      <Section title="Paid to me">
        <QueryState query={q} rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="inbox" title="No payouts yet" body="When an employer pays you through payroll, each payment shows up here." />}>
          {(list) => <>{list.map((r) => { const dd = assets.data?.find((x) => x.symbol === (r.paidAsset ?? r.asset))?.decimals ?? null; return (
            <TransactionRow key={r.itemId} title="Payroll payout" meta={r.payee} minor={r.paidAmountMinor ?? r.amountMinor} decimals={dd} asset={r.paidAsset ?? r.asset} direction="in" status={r.status} icon="people" />
          )})}</>}
        </QueryState>
      </Section>
      <Section title="Get paid early">
        {q.isLoading && <SkeletonList rows={1} />}
        {q.isSuccess && !check && <EmptyState icon="clock" title="Early pay is not set up" body="If your employer allows it, you can take part of your accrued pay before payday. It appears here once you are on a payroll schedule." />}
        {check && (
          <div className="px-4 space-y-3">
            <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Take part of the pay you have already earned before payday.</p>
            {pairs.length > 1 && <Field label="Payroll"><ChoiceSelect label="Payroll" value={`${check.sid}|${check.pid}`} onChange={setPairKey} options={pairs.map((p) => ({ id: `${p.sid}|${p.pid}`, title: p.name }))} /></Field>}
            {avail.isLoading && <SkeletonList rows={2} />}
            {avail.isError && <ErrorBox error={avail.error} onRetry={() => void avail.refetch()} />}
            {avail.data && !ad && <Band>Early pay is unavailable right now because the pay-out currency could not be determined. Nothing was sent.</Band>}
            {avail.data && ad && (
              <>
                <div className="-mx-4">
                  <div className="px-4 pb-1"><p className="text-[13px] text-[var(--bk-ink-2)]">You can take</p><AmountDisplay size="lg" minor={avail.data.availableMinor} decimals={ad.decimals} asset={ad.symbol} /></div>
                  <div className="px-4"><Line label="Earned so far" value={formatMinor(avail.data.accruedMinor, ad.decimals, { maxFrac: 2, minFrac: 2 })} /><Line label="Already taken" value={formatMinor(avail.data.advancedMinor, ad.decimals, { maxFrac: 2, minFrac: 2 })} /></div>
                </div>
                <Field label="How much"><AmountInput value={amt} onChange={setAmt} symbol={ad.symbol} decimals={ad.decimals} ariaLabel="Amount to take" /></Field>
                {m && !valid && <p className="text-[12px] leading-4 text-[var(--bk-fail)]">That is more than you can take right now.</p>}
              </>
            )}
          </div>
        )}
      </Section>
      {showAdvance && <PagePrimary spec={review ? null : { text: 'Review', onClick: () => setReview(true), enabled: valid }} />}
      {review && check && ad && m && (
        <MoneyAction
          intent={['payroll-advance', check.sid, check.pid, m]}
          title="Review early pay"
          lead="You take"
          amount={<AmountDisplay size="lg" minor={m} decimals={ad.decimals} asset={ad.symbol} />}
          rows={[...(avail.data?.chain ? [{ label: 'Network', value: chainName(avail.data.chain) }] : []), { label: 'Payroll', value: check.name }, { label: 'Fee', value: 'None listed' }]}
          confirmLabel={`Take ${/^(USD|USDC|USDT|DAI)$/.test(ad.symbol) ? '$' : ''}${formatMinor(m, ad.decimals, { maxFrac: ad.decimals, minFrac: 2 })}${/^(USD|USDC|USDT|DAI)$/.test(ad.symbol) ? '' : ` ${ad.symbol}`}`}
          trackId={transferIdOf.ewa}
          successText="Your early pay has arrived."
          run={(k) => bank.scheduleAdvance(check.sid, check.pid, m, k)}
          onClose={() => { setReview(false); setAmt(''); void avail.refetch(); void qc.invalidateQueries({ queryKey: ['bank'] }) }}
        />
      )}
    </>
  )
}

