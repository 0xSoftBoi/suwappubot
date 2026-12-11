import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, formatMinor, isMinor, parseToMinor, type PayrollPreview, type PayrollRunExt } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { useIdempotencyKey } from '../../hooks/bank/useIdempotencyKey'
import { usePayees, usePayrollRun, usePayrollRuns, usePayrollSchedules } from '../../hooks/bank/useBankDomains'
import { BankPage, ErrorBox, Field, Input, QueryState, Sheet } from '../../components/bank/BankUI'
import { AmountInput } from '../../components/bank/Amount'
import { Money } from '../../components/bank/Amount'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { ConfirmSheet } from '../../components/bank/ConfirmSheet'
import { humanizeKey } from '../../components/bank/humanError'
import { AmountDisplay, Avatar, Button, EmptyState, ListRow, Section, Segmented, SkeletonList, Stepper, StatusPill, TabBar, chainName } from '../../components/bank/ui'
import { CreateSchedule, MyPayouts, cadence } from './PayrollExtra'
import { a11yToast } from '@/lib/a11yToast'
import { accountName, shortDate } from '../../components/bank/format'
import { Band, CheckRow, CopyRow, Line, PagePrimary, usePrimary } from '../../components/bank/ui'
import { AccountSelect } from '../../components/bank/AccountSelect'

const METHOD: Record<string, string> = { wallet: 'Crypto wallet' }
const KIND: Record<string, string> = { worker: 'Worker', contractor: 'Contractor' }
const money = (minor: string, decimals: number | null, asset: string) => {
  const t = formatMinor(minor, decimals, { maxFrac: decimals ?? 2, minFrac: 2 })
  return /^(USD|USDC|USDT|DAI)$/.test(asset) ? `$${t}` : `${t} ${asset}`
}

/* -------------------------------------------------------------------------------------------- People */

function People() {
  const qc = useQueryClient()
  const payees = usePayees()
  const [adding, setAdding] = useState(false)
  const [sel, setSel] = useState<{ id: string; name: string; kind: string; method: string; currency: string; status: string; address?: string | null; chain?: string | null } | null>(null)
  const [archiving, setArchiving] = useState(false)
  const [name, setName] = useState('')
  const [kind, setKind] = useState<'worker' | 'contractor'>('contractor')
  const [address, setAddress] = useState('')
  const [chain, setChain] = useState('base')
  const [currency, setCurrency] = useState('USD')
  const add = useMutation({
    mutationFn: () => bank.createPayee({ kind, name: name.trim(), method: 'wallet', address: address.trim(), chain, currency }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'payees'] }); a11yToast.success('Person added'); setAdding(false); setName(''); setAddress('') },
  })
  const archive = useMutation({ mutationFn: (id: string) => bank.archivePayee(id), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'payees'] }); setArchiving(false); setSel(null) } })
  const valid = !!name.trim() && address.trim().length >= 20 && currency.length === 3
  const primary = usePrimary(adding ? { text: 'Add person', onClick: () => add.mutate(), enabled: valid, loading: add.isPending } : null)
  return (
    <>
      <Section title="People you pay">
        <QueryState query={payees} rows={4} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="people" title="No one to pay yet" body="Add the workers and contractors you pay. Each gets paid to their own wallet." action={<Button variant="text" onClick={() => setAdding(true)}>Add a person</Button>} />}>
          {(l) => <>{l.map((p) => <ListRow key={p.id} onClick={() => setSel(p)} leading={<Avatar text={p.name} />} title={p.name} meta={`${KIND[p.kind] ?? humanizeKey(p.kind)} · ${METHOD[p.method] ?? humanizeKey(p.method)} · ${p.currency}`} trailing={p.status !== 'active' ? <StatusPill status="paused" label={p.status === 'archived' ? 'Archived' : undefined} /> : undefined} chevron />)}</>}
        </QueryState>
      </Section>
      <PagePrimary spec={adding || sel ? null : { text: 'Add person', onClick: () => setAdding(true) }} />
      {sel && !archiving && (
        <Sheet title={sel.name} onClose={() => setSel(null)}>
          <Line label="Type" value={KIND[sel.kind] ?? humanizeKey(sel.kind)} />
          <Line label="Paid by" value={METHOD[sel.method] ?? humanizeKey(sel.method)} />
          <Line label="Currency" value={sel.currency} />
          {sel.chain && <Line label="Network" value={chainName(sel.chain)} />}
          {sel.address && <div className="-mx-5"><CopyRow label="Wallet address" value={sel.address} /></div>}
          {sel.status === 'active' && <div className="pt-2"><Button variant="destructive" onClick={() => setArchiving(true)}>Archive this person</Button></div>}
        </Sheet>
      )}
      {sel && archiving && <ConfirmSheet title="Archive this person" destructive rows={[{ label: 'Person', value: sel.name }]} note="They are left out of new payroll runs. Past payouts stay in your history." confirmLabel={`Archive ${sel.name}`} pending={archive.isPending} error={archive.error} onConfirm={() => archive.mutate(sel.id)} onClose={() => setArchiving(false)} editLabel="Keep" />}
      {adding && (
        <Sheet title="Add a person" onClose={() => setAdding(false)} dismissible={!add.isPending} footer={primary ?? undefined}>
          <div className="space-y-4">
            <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Segmented label="Type" options={[{ id: 'contractor', label: 'Contractor' }, { id: 'worker', label: 'Worker' }]} value={kind} onChange={setKind} />
            <Field label="Wallet address"><Input className="bk-mono" value={address} placeholder="0x…" onChange={(e) => setAddress(e.target.value)} /></Field>
            <div className="grid grid-cols-2 gap-3"><Field label="Network"><Input value={chain} onChange={(e) => setChain(e.target.value.toLowerCase())} /></Field><Field label="Currency"><Input value={currency} maxLength={3} onChange={(e) => setCurrency(e.target.value.toUpperCase())} /></Field></div>
            {add.isError && <ErrorBox error={add.error} />}
          </div>
        </Sheet>
      )}
    </>
  )
}

/* -------------------------------------------------------------------------------------------- Run detail */

const runPill = (s: string): { status: string; label?: string } | null =>
  s === 'draft' ? { status: 'draft' } : s === 'pending_approval' || s === 'awaiting_approval' ? { status: 'needs_approval', label: 'Needs approval' } : s === 'approved' ? { status: 'needs_approval', label: 'Ready to pay' } : s === 'partial' ? { status: 'partial' } : s === 'executing' ? { status: 'executing' } : s === 'failed' ? { status: 'failed' } : s === 'scheduled' ? { status: 'scheduled' } : null

function RunDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const q = usePayrollRun(id)
  const assets = useBankAssets()
  const accounts = useBankAccounts()
  const [step, setStep] = useState<'approve' | 'execute' | 'retry' | null>(null)
  const [tok, setTok] = useState('')
  const pv = q.data as PayrollPreview | undefined
  const run = pv?.run
  const items = Array.isArray(pv?.items) ? pv.items : []
  const dRaw = run ? assets.data?.find((a) => a.symbol === run.asset && a.chain === run.chain)?.decimals : undefined
  const d = typeof dRaw === 'number' && Number.isInteger(dRaw) ? dRaw : null
  const sum = (xs: typeof items) => xs.reduce((s, x) => (isMinor(x.item.amountMinor) ? s + BigInt(x.item.amountMinor) : s), 0n).toString()
  const failed = items.filter((x) => x.item.status === 'failed')
  const total = isMinor(pv?.totalMinor) ? pv.totalMinor : sum(items)
  const stepItems = step === 'retry' ? failed : items
  const stepTotal = step === 'retry' ? sum(failed) : total
  const fund = accounts.data?.find((a) => a.id === run?.fundingAccountId)
  const needsToken = run?.status === 'draft' && pv?.approvalRequired === true
  const act = run?.status === 'draft' ? 'approve' : run?.status === 'approved' ? 'execute' : run && ['partial', 'failed'].includes(run.status) && failed.length > 0 ? 'retry' : null
  const verb = act === 'approve' ? 'Approve' : act === 'execute' ? 'Pay' : 'Retry failed'
  const primary = usePrimary(run && act && !step ? { text: act === 'retry' ? `Retry ${failed.length} failed` : `${verb} ${money(total, d, run.asset)}`, onClick: () => setStep(act), enabled: d !== null && !(needsToken && !tok) } : null)
  const pill = run ? runPill(run.status) : null
  const itemPill = (x: (typeof items)[number]): string | null => (x.item.status === 'paid' ? null : x.item.status === 'failed' ? 'failed' : x.item.status === 'converting' ? 'processing' : run && ['draft', 'approved'].includes(run.status) ? null : 'pending')
  const rows = run ? [
    { label: 'People', value: String(stepItems.length) },
    { label: 'Paid from', value: fund ? accountName(fund) : `${run.asset} on ${chainName(run.chain)}` },
    ...(pv?.usesPool ? [{ label: 'Source', value: 'Instant payout pool' }] : []),
    ...stepItems.map((x, i) => ({ label: `${x.payee.name}${stepItems.filter((y) => y.payee.name === x.payee.name).length > 1 ? ` (${i + 1})` : ''}`, value: <Money minor={x.item.amountMinor} decimals={d} symbol={run.asset} /> })),
    { label: 'Fee', value: 'None listed' },
  ] : []
  return (
    <Sheet title={run?.label || 'Payroll run'} onClose={onClose} footer={primary ?? undefined}>
      {q.isLoading && <SkeletonList rows={3} />}
      {q.isError && <ErrorBox error={q.error} onRetry={() => void q.refetch()} />}
      {run && (
        <>
          <div className="flex items-end justify-between gap-3 pb-1">
            <AmountDisplay size="lg" minor={total} decimals={d} asset={run.asset} />
            {pill && <StatusPill status={pill.status} label={pill.label} />}
          </div>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{items.length} {items.length === 1 ? 'person' : 'people'} · {run.createdAt ? `Created ${shortDate(run.createdAt)}` : chainName(run.chain)}</p>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pt-1">
            {pv?.usesPool ? 'Paid from the instant payout pool' : <>Paid from {fund ? accountName(fund) : `${run.asset} on ${chainName(run.chain)}`}</>}
            {isMinor(pv?.fundingBalanceMinor) && <> · <Money minor={pv.fundingBalanceMinor} decimals={d} symbol={run.asset} /> available</>}
          </p>
          <div className="space-y-2 pt-3">
            {pv && !pv.sufficientFunds && <Band>The account may not cover everything still to be paid. Add money before you pay.</Band>}
            {assets.isSuccess && d === null && <Band>Amounts can't be shown because this currency's precision is unknown, so payment is switched off.</Band>}
          </div>
          <div className="-mx-5 pt-2">
            {items.map((x) => {
              const ip = itemPill(x)
              return (
                <ListRow key={x.item.id} leading={<Avatar text={x.payee.name} />} title={x.payee.name}
                  meta={x.item.status === 'failed' ? 'Payment did not go through' : !x.routable ? "Can't be paid yet. Check their payout details." : x.conversion?.needed ? `Converted to ${x.conversion.to ?? x.payee.currency}` : x.issue ? 'Needs a look before paying' : undefined}
                  trailing={<><AmountDisplay minor={x.item.amountMinor} decimals={d} asset={run.asset} />{ip && <StatusPill status={ip} />}</>} />
              )
            })}
          </div>
          {needsToken && (
            <div className="pt-3 space-y-2">
              <Band>This run needs sign-off first. Ask for approval under Business, then Approvals. Paste the token you receive.</Band>
              <Field label="Approval token"><Input className="bk-mono" value={tok} onChange={(e) => setTok(e.target.value.trim())} autoComplete="off" /></Field>
            </div>
          )}
        </>
      )}
      {step && run && d !== null && (
        <MoneyAction
          intent={['payroll-run', step, id, step === 'approve' ? !!tok : null]}
          title={step === 'approve' ? 'Review payroll' : step === 'execute' ? 'Review payroll payment' : 'Retry failed payouts'}
          lead={step === 'approve' ? 'You approve' : 'You pay'}
          amount={<AmountDisplay size="lg" minor={stepTotal} decimals={d} asset={run.asset} />}
          rows={rows}
          confirmLabel={step === 'approve' ? `Approve ${money(stepTotal, d, run.asset)}` : step === 'execute' ? `Pay ${money(stepTotal, d, run.asset)}` : `Retry ${money(stepTotal, d, run.asset)}`}
          note={step === 'execute' || step === 'retry' ? 'This sends real money to everyone listed.' : 'Approving does not send money. You pay the run in the next step.'}
          successText={step === 'approve' ? 'Approved. You can pay the run now.' : 'Payroll is on its way.'}
          run={() => (step === 'approve' ? bank.approveRun(id, tok || undefined) : step === 'execute' ? bank.executeRun(id) : bank.retryRun(id))}
          trackId={undefined}
          renderResult={(r) => (r && Array.isArray(r.items) ? <p className="px-4 text-[13px] text-[var(--bk-ink-2)]">{r.items.filter((i: { status: string }) => i.status === 'paid').length} paid, {r.items.filter((i: { status: string }) => i.status === 'failed').length} failed of {r.items.length}</p> : null)}
          onClose={() => { setStep(null); void q.refetch() }}
        />
      )}
    </Sheet>
  )
}

/* -------------------------------------------------------------------------------------------- New run (steps) */

function NewRun({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const accounts = useBankAccounts()
  const payees = usePayees()
  const qc = useQueryClient()
  const [stepN, setStepN] = useState(1)
  const [fund, setFund] = useState('')
  const [label, setLabel] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const fa = accounts.data?.find((a) => a.id === fund)
  const active = (payees.data ?? []).filter((p) => p.status === 'active')
  const chosen = active.filter((p) => picked.includes(p.id))
  const items = chosen.map((p) => ({ payeeId: p.id, amountMinor: fa?.decimals != null ? parseToMinor(amounts[p.id] ?? '', fa.decimals) : null }))
  const amountsOk = !!fa && items.length > 0 && items.every((i) => i.amountMinor)
  const total = items.reduce((s, i) => s + (i.amountMinor ? BigInt(i.amountMinor) : 0n), 0n).toString()
  // MONEY-PATH: one key per run-creation intent, reused on retry so a lost response cannot create a second draft run.
  const idem = useIdempotencyKey(['payroll-create', fund, label.trim(), ...items.map((i) => `${i.payeeId}:${i.amountMinor}`)].join('|'))
  const create = useMutation({
    mutationFn: () => bank.createRun({ fundingAccountId: fund, label: label.trim() || undefined, items }, idem.current()),
    onError: (e) => idem.settle(e),
    onSuccess: (r) => { idem.reset(); void qc.invalidateQueries({ queryKey: ['bank', 'payroll-runs'] }); const id = (r as Record<string, any>).run?.id; onClose(); if (id) onCreated(id) }, // eslint-disable-line @typescript-eslint/no-explicit-any
  })
  const primary = usePrimary(stepN === 1 ? { text: 'Next', onClick: () => setStepN(2), enabled: !!fa && picked.length > 0 } : stepN === 2 ? { text: 'Review', onClick: () => setStepN(3), enabled: amountsOk } : { text: 'Create run', onClick: () => create.mutate(), loading: create.isPending })
  return (
    <Sheet title="New payroll run" onClose={onClose} dismissible={!create.isPending} footer={primary ?? undefined}>
      <div className="-mx-4 pb-4"><Stepper step={stepN} total={3} title={stepN === 1 ? 'Who' : stepN === 2 ? 'Amounts' : 'Review'} /></div>
      {stepN === 1 && (
        <div className="space-y-4">
          <Field label="Pay from"><AccountSelect accounts={accounts.data ?? []} value={fund} onChange={setFund} title="Pay from" /></Field>
          <Field label="Name this run (optional)"><Input value={label} maxLength={80} placeholder="November payroll" onChange={(e) => setLabel(e.target.value)} /></Field>
          <div>
            <p className="text-[13px] font-medium text-[var(--bk-ink-2)] mb-1">Who gets paid</p>
            {payees.isLoading && <SkeletonList rows={3} />}
            {payees.isSuccess && active.length === 0 && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] py-2">No one to pay yet. Add people in the People tab, then come back.</p>}
            <div className="-mx-5">{active.map((p) => <CheckRow key={p.id} leading={<Avatar text={p.name} />} title={p.name} meta={`${KIND[p.kind] ?? p.kind} · ${p.currency}`} checked={picked.includes(p.id)} onChange={(v) => setPicked(v ? [...picked, p.id] : picked.filter((x) => x !== p.id))} />)}</div>
          </div>
        </div>
      )}
      {stepN === 2 && (
        <div className="space-y-4">
          {chosen.map((p) => (
            <Field key={p.id} label={p.name}><AmountInput value={amounts[p.id] ?? ''} onChange={(v) => setAmounts({ ...amounts, [p.id]: v })} symbol={fa?.asset} decimals={fa?.decimals ?? null} ariaLabel={`Amount for ${p.name}`} /></Field>
          ))}
          <Button variant="text" onClick={() => setStepN(1)}>Back</Button>
        </div>
      )}
      {stepN === 3 && fa && (
        <div>
          <AmountDisplay size="lg" minor={total} decimals={fa.decimals} asset={fa.asset} />
          <p className="text-[13px] text-[var(--bk-ink-2)] pt-1 pb-2">{items.length} {items.length === 1 ? 'person' : 'people'} · from {accountName(fa)}{label.trim() ? ` · ${label.trim()}` : ''}</p>
          <div className="-mx-5">{chosen.map((p, i) => <ListRow key={p.id} leading={<Avatar text={p.name} />} title={p.name} trailing={<AmountDisplay minor={items[i].amountMinor} decimals={fa.decimals} asset={fa.asset} />} />)}</div>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pt-3">Creating a run does not move money. You review, approve and pay it next.</p>
          {create.isError && <ErrorBox error={create.error} />}
          <Button variant="text" onClick={() => setStepN(2)}>Back</Button>
        </div>
      )}
    </Sheet>
  )
}

function Runs() {
  const runs = usePayrollRuns()
  const assets = useBankAssets()
  const [open, setOpen] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const dec = (r: { asset: string; chain: string }) => assets.data?.find((a) => a.symbol === r.asset && a.chain === r.chain)?.decimals ?? null
  return (
    <>
      <Section title="Payroll runs">
        <QueryState query={runs} rows={4} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="people" title="No payroll runs yet" body="A run pays everyone in one go: choose who, set the amounts, review, then pay. You can also set a repeating schedule." action={<Button variant="text" onClick={() => setCreating(true)}>Start a run</Button>} />}>
          {(l) => <>{l.map((r) => {
            const x = r as PayrollRunExt
            const t = x.totalMinor
            const p = runPill(r.status)
            return <ListRow key={r.id} onClick={() => setOpen(r.id)} leading={<Avatar icon="people" />} title={r.label || 'Payroll run'} meta={x.executedAt ? `Paid ${shortDate(x.executedAt)}` : r.createdAt ? `Created ${shortDate(r.createdAt)}` : `${r.asset} on ${chainName(r.chain)}`} trailing={<>{isMinor(t) && <AmountDisplay minor={t} decimals={dec(r)} asset={r.asset} />}{p && <StatusPill status={p.status} label={p.label} />}</>} chevron={!isMinor(t)} />
          })}</>}
        </QueryState>
      </Section>
      <PagePrimary spec={creating || open ? null : { text: 'New payroll run', onClick: () => setCreating(true) }} />
      {open && <RunDetail id={open} onClose={() => setOpen(null)} />}
      {creating && <NewRun onClose={() => setCreating(false)} onCreated={setOpen} />}
    </>
  )
}

/* -------------------------------------------------------------------------------------------- Schedules */

function Schedules() {
  const [creating, setCreating] = useState(false)
  const [sel, setSel] = useState<string | null>(null)
  const q = usePayrollSchedules()
  const accounts = useBankAccounts()
  const qc = useQueryClient()
  const set = useMutation({ mutationFn: ({ id, s }: { id: string; s: string }) => bank.setScheduleStatus(id, s), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'payroll-schedules'] }); setSel(null) } })
  const s = (q.data ?? []).find((x) => x.id === sel)
  const fund = accounts.data?.find((a) => a.id === s?.fundingAccountId)
  return (
    <>
      <Section title="Repeating payroll">
        <QueryState query={q} rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="clock" title="No schedules yet" body="Set it once and payroll is prepared every week or month. You can have each run wait for your approval." action={<Button variant="text" onClick={() => setCreating(true)}>Create a schedule</Button>} />}>
          {(l) => <>{l.map((x) => <ListRow key={x.id} onClick={() => setSel(x.id)} leading={<Avatar icon="clock" />} title={x.name} meta={cadence(x)} trailing={x.status !== 'active' ? <StatusPill status="paused" /> : undefined} chevron />)}</>}
        </QueryState>
      </Section>
      <PagePrimary spec={creating || sel ? null : { text: 'New schedule', onClick: () => setCreating(true) }} />
      {creating && <CreateSchedule onClose={() => setCreating(false)} />}
      {s && (
        <Sheet title={s.name} onClose={() => setSel(null)} dismissible={!set.isPending}>
          <Line label="When" value={cadence(s)} />
          <Line label="Paid from" value={fund ? accountName(fund) : 'Your account'} />
          <Line label="Each run" value={s.autoApprove ? 'Pays on its own' : 'Waits for your approval'} />
          <Line label="Status" value={s.status === 'active' ? 'Running' : 'Paused'} />
          {set.isError && <ErrorBox error={set.error} />}
          <div className="pt-3"><Button block variant="secondary" loading={set.isPending} onClick={() => set.mutate({ id: s.id, s: s.status === 'active' ? 'paused' : 'active' })}>{s.status === 'active' ? 'Pause schedule' : 'Resume schedule'}</Button></div>
        </Sheet>
      )}
    </>
  )
}

export function Payroll() {
  const [tab, setTab] = useState<'runs' | 'payees' | 'sched' | 'mine'>('runs')
  return (
    <BankPage title="Payroll" flush>
      <TabBar label="Payroll sections" value={tab} onChange={setTab} tabs={[{ id: 'runs', label: 'Runs' }, { id: 'payees', label: 'People' }, { id: 'sched', label: 'Schedules' }, { id: 'mine', label: 'My pay' }]} />
      <div className="pt-5">
        {tab === 'runs' && <Runs />}{tab === 'payees' && <People />}{tab === 'sched' && <Schedules />}{tab === 'mine' && <MyPayouts />}
      </div>
    </BankPage>
  )
}

