import { ChoiceSelect } from '../../components/bank/AccountSelect'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { bank, transferIdOf, fiatDecimals, formatMinor, parseToMinor, type ApprovalPolicy, type ApprovalRequest, type Bill, type CardBudget } from '../../lib/bankApi'
import { useBankAssets } from '../../hooks/bank/useBankCore'
import { useOrgData, usePayrollRuns } from '../../hooks/bank/useBankDomains'
import { ErrorBox, Field, Input, QueryState, Sheet } from '../../components/bank/BankUI'
import { AmountInput } from '../../components/bank/Amount'
import { Money } from '../../components/bank/Amount'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { ConfirmSheet } from '../../components/bank/ConfirmSheet'
import { humanizeKey } from '../../components/bank/humanError'
import { AmountDisplay, Avatar, Button, EmptyState, ListRow, Section, Segmented, SkeletonList, StatusPill, ErrorState, Icon, chainName } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'
import { accountMeta, accountName, inDays, shortDate } from '../../components/bank/format'
import { Band, CheckRow, Details, Line, PagePrimary, SecretRow, usePrimary } from '../../components/bank/ui'
import { AccountSelect } from '../../components/bank/AccountSelect'

const RULES: Array<{ id: ApprovalPolicy['ruleType']; label: string }> = [{ id: 'transfer_over', label: 'Transfer over' }, { id: 'new_payee', label: 'New payee' }, { id: 'payroll_run', label: 'Payroll run' }]
const APPROVER_ROLES = ['owner', 'admin', 'approver'] as const
const ROLE_WORD: Record<string, string> = { owner: 'owners', admin: 'admins', approver: 'approvers' }
const list = (xs: string[]) => (xs.length <= 1 ? xs[0] ?? '' : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`)
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`

/** A wrapping row for readable rules: title plus a sentence that may take two lines. */
export function RuleRow({ title, children, onClick, trailing, leading }: { title: React.ReactNode; children?: React.ReactNode; onClick?: () => void; trailing?: React.ReactNode; leading?: React.ReactNode }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick} className={`bk-focus w-full text-left flex items-center gap-3 min-h-[60px] px-4 ${onClick ? 'active:bg-[var(--bk-accent-wash)]' : ''}`}>
      {leading}
      <span className="flex-1 min-w-0 py-3 border-b border-[var(--bk-line)]">
        <span className="block text-[15px] leading-5 font-medium">{title}</span>
        {children && <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{children}</span>}
      </span>
      {trailing}
    </Tag>
  )
}

/* ------------------------------------------------------------------------------------------------ Policies */

/** Policies editor: thresholds are in reporting-currency minor units (BankApprovalService.createPolicy). Shown as readable rules. */
export function PoliciesEditor({ orgId, currency }: { orgId: string; currency: string }) {
  const qc = useQueryClient()
  const q = useOrgData('policies', orgId, bank.policies)
  const dec = fiatDecimals(currency)
  const [adding, setAdding] = useState(false)
  const [sel, setSel] = useState<ApprovalPolicy | null>(null)
  const [removing, setRemoving] = useState(false)
  const [rule, setRule] = useState<ApprovalPolicy['ruleType']>('transfer_over')
  const [threshold, setThreshold] = useState('')
  const [needed, setNeeded] = useState('1')
  const [roles, setRoles] = useState<string[]>(['approver'])
  const [hours, setHours] = useState('72')
  const thr = rule === 'transfer_over' && dec !== null ? parseToMinor(threshold, dec) : undefined
  const n = Number(needed), h = Number(hours)
  const valid = roles.length > 0 && Number.isInteger(n) && n >= 1 && n <= 10 && Number.isInteger(h) && h >= 1 && h <= 720 && (rule !== 'transfer_over' || !!thr)
  const inv = () => void qc.invalidateQueries({ queryKey: ['bank', 'org', orgId] })
  const add = useMutation({ mutationFn: () => bank.createPolicy(orgId, { ruleType: rule, ...(thr ? { thresholdMinor: thr } : {}), requiredApprovals: n, approverRoles: roles, expiryHours: h }), onSuccess: () => { inv(); setThreshold(''); setAdding(false); a11yToast.success('Rule added') } })
  const del = useMutation({ mutationFn: (id: string) => bank.deletePolicy(orgId, id), onSuccess: () => { inv(); setRemoving(false); setSel(null) } })
  const sentence = (p: ApprovalPolicy) => {
    const money = p.thresholdMinor ? <Money minor={p.thresholdMinor} decimals={p.thresholdDecimals ?? dec} symbol={p.thresholdCurrency ?? currency} /> : null
    const who = list(p.approverRoles.map((r) => ROLE_WORD[r] ?? r))
    const head = p.ruleType === 'transfer_over' ? <>Transfers over {money} need</> : p.ruleType === 'new_payee' ? <>Paying someone new needs</> : <>Every payroll run needs</>
    return <>{head} {plural(p.requiredApprovals, 'approval')} from {who}. Requests expire after {plural(p.expiryHours, 'hour')}.</>
  }
  const title = (p: ApprovalPolicy) => (p.ruleType === 'transfer_over' ? 'Large transfers' : p.ruleType === 'new_payee' ? 'New payees' : 'Payroll runs')
  const primary = usePrimary(adding ? { text: 'Add rule', onClick: () => add.mutate(), enabled: valid, loading: add.isPending } : null)
  return (
    <>
      <Section title="Approval rules" action={<Button variant="text" onClick={() => setAdding(true)}>Add rule</Button>}>
        <QueryState query={q} rows={2} isEmpty={(d) => d.policies.length === 0} empty={<EmptyState icon="lock" title="Nothing needs approval yet" body="Add a rule and matching payments wait for a teammate to sign off before money moves." action={<Button variant="text" onClick={() => setAdding(true)}>Add a rule</Button>} />}>
          {(d) => <>{d.policies.map((p) => <RuleRow key={p.id} title={title(p)} onClick={() => setSel(p)} leading={<Avatar icon="lock" />} trailing={<Icon name="chevron" size={18} className="shrink-0 mr-4 text-[var(--bk-ink-3)]" />}>{sentence(p)}</RuleRow>)}</>}
        </QueryState>
      </Section>
      {sel && !removing && (
        <Sheet title={title(sel)} onClose={() => setSel(null)}>
          <p className="text-[15px] leading-[22px] pb-2">{sentence(sel)}</p>
          <Line label="Approvals needed" value={sel.requiredApprovals} />
          <Line label="Who can approve" value={sel.approverRoles.map((r) => humanizeKey(r)).join(', ')} />
          <Line label="Expires after" value={plural(sel.expiryHours, 'hour')} />
          <div className="pt-2"><Button variant="destructive" onClick={() => setRemoving(true)}>Remove this rule</Button></div>
          <p className="text-[12px] leading-4 text-[var(--bk-ink-2)] pt-1">Without a rule, matching payments no longer wait for approval.</p>
        </Sheet>
      )}
      {sel && removing && <ConfirmSheet title="Remove this rule" destructive rows={[{ label: 'Rule', value: title(sel) }]} note="Matching payments will no longer need approval." confirmLabel={`Remove rule`} pending={del.isPending} error={del.error} onConfirm={() => del.mutate(sel.id)} onClose={() => setRemoving(false)} editLabel="Keep rule" />}
      {adding && (
        <Sheet title="Add an approval rule" onClose={() => setAdding(false)} dismissible={!add.isPending} footer={primary ?? undefined}>
          <div className="space-y-4">
            <Segmented label="Rule" options={RULES} value={rule} onChange={setRule} />
            {rule === 'transfer_over' && <Field label={`Larger than (${currency})`}><Input inputMode="decimal" placeholder="1,000.00" value={threshold} onChange={(e) => setThreshold(e.target.value)} /></Field>}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Approvals needed"><Input inputMode="numeric" value={needed} onChange={(e) => setNeeded(e.target.value)} /></Field>
              <Field label="Expires after (hours)"><Input inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value)} /></Field>
            </div>
            <div>
              <p className="text-[13px] font-medium text-[var(--bk-ink-2)] mb-1">Who can approve</p>
              <div className="-mx-5">{APPROVER_ROLES.map((r) => <CheckRow key={r} title={humanizeKey(r)} checked={roles.includes(r)} onChange={(v) => setRoles(v ? [...roles, r] : roles.filter((x) => x !== r))} />)}</div>
            </div>
            {add.isError && <ErrorBox error={add.error} />}
          </div>
        </Sheet>
      )}
    </>
  )
}

/* ------------------------------------------------------------------------------------------------ Approvals */

type Decorated = { r: ApprovalRequest & { decisions?: Array<{ decision?: string }> }; title: string; amount: { minor: string; decimals: number | null; asset: string } | null }

/** Inbox: the amount is the anchor. Approve and decline live in the detail sheet; decline and cancel ask first. */
export function ApprovalsInbox({ orgId }: { orgId: string }) {
  const qc = useQueryClient()
  const q = useOrgData('approvals-all', orgId, (id) => bank.approvals(id))
  const runs = usePayrollRuns()
  const assets = useBankAssets()
  const accts = useQuery({ queryKey: ['bank', 'org', orgId, 'accounts'], queryFn: async () => (await bank.orgAccounts(orgId)).accounts ?? [], retry: 1 })
  const [open, setOpen] = useState<string | null>(null)
  const [ask, setAsk] = useState<null | 'reject' | 'cancel'>(null)
  const [comment, setComment] = useState('')
  const [requesting, setRequesting] = useState(false)
  const [runId, setRunId] = useState('')
  const inv = () => void qc.invalidateQueries({ queryKey: ['bank', 'org', orgId] })
  const close = () => { setOpen(null); setAsk(null); setComment('') }
  const decide = useMutation({ mutationFn: ({ id, ok }: { id: string; ok: boolean }) => (ok ? bank.approve(id, comment.trim() || undefined) : bank.reject(id, comment.trim() || undefined)), onSuccess: (_d, v) => { inv(); close(); a11yToast.success(v.ok ? 'Approved' : 'Declined') } })
  const cancel = useMutation({ mutationFn: (id: string) => bank.cancelApproval(id), onSuccess: () => { inv(); close(); a11yToast.success('Request cancelled') } })
  const token = useMutation({ mutationFn: (id: string) => bank.approvalToken(id) })
  const request = useMutation({
    mutationFn: async () => {
      const p = await bank.previewRun(runId)
      return bank.requestApproval(orgId, { action: 'payroll_run', payload: { runId, totalMinor: p.totalMinor } })
    },
    onSuccess: () => { inv(); a11yToast.success('Approval requested'); setRequesting(false); setRunId('') },
  })
  const reqs = (q.data?.requests ?? []) as unknown as Array<ApprovalRequest & { decisions?: Array<{ decision?: string }> }>
  const decimalsOf = (asset?: string, chain?: string) => assets.data?.find((a) => a.symbol === asset && (!chain || a.chain === chain))?.decimals ?? null
  const decorate = (r: (typeof reqs)[number]): Decorated => {
    const p = (r.payload ?? {}) as Record<string, unknown>
    if (r.action === 'payroll_run') {
      const run = (runs.data ?? []).find((x) => x.id === p.runId)
      const m = typeof p.totalMinor === 'string' ? p.totalMinor : null
      return { r, title: run?.label ? `Payroll: ${run.label}` : 'Payroll run', amount: m && run ? { minor: m, decimals: decimalsOf(run.asset, run.chain), asset: run.asset } : null }
    }
    const from = (accts.data ?? []).find((a) => a.id === p.from)
    const m = typeof p.amountMinor === 'string' ? p.amountMinor : null
    if (m && from) return { r, title: p.external ? 'Payment to an outside address' : 'Transfer between accounts', amount: { minor: m, decimals: from.decimals, asset: from.asset } }
    return { r, title: humanizeKey(r.action), amount: null }
  }
  const items = reqs.map(decorate)
  const waiting = items.filter((x) => x.r.status === 'pending')
  const earlier = items.filter((x) => x.r.status !== 'pending')
  const sel = items.find((x) => x.r.id === open) ?? null
  const approvals = (x: Decorated) => (x.r.decisions ?? []).filter((d) => d.decision === 'approve').length
  const row = (x: Decorated) => (
    <ListRow key={x.r.id} onClick={() => { setOpen(x.r.id); token.reset() }} leading={<Avatar icon="invoice" />} title={x.title}
      meta={x.r.status === 'pending' ? `${approvals(x)} of ${x.r.requiredApprovals} approvals${x.r.expiresAt ? ` · expires ${inDays(x.r.expiresAt)}` : ''}` : x.r.createdAt ? shortDate(x.r.createdAt) : undefined}
      trailing={<>{x.amount && <AmountDisplay minor={x.amount.minor} decimals={x.amount.decimals} asset={x.amount.asset} />}<StatusPill status={x.r.status === 'pending' ? 'needs_approval' : x.r.status} /></>} chevron={!x.amount} />
  )
  const pending = sel?.r.status === 'pending'
  const primary = usePrimary(sel && pending && !ask ? { text: sel.amount ? `Approve ${amountText(sel.amount)}` : 'Approve', onClick: () => decide.mutate({ id: sel.r.id, ok: true }), loading: decide.isPending } : requesting ? { text: 'Request approval', onClick: () => request.mutate(), enabled: !!runId, loading: request.isPending } : null)
  return (
    <>
      {q.isLoading && <SkeletonList rows={3} />}
      {q.isError && <ErrorState what="Couldn't load your approvals." error={q.error} onRetry={() => void q.refetch()} />}
      {q.isSuccess && reqs.length === 0 && <EmptyState icon="check" title="Nothing waiting for you" body="When a payment or payroll run needs a second pair of eyes, it lands here with the amount up front." />}
      {waiting.length > 0 && <Section title="Waiting for approval">{waiting.map(row)}</Section>}
      {earlier.length > 0 && <Section title="Earlier">{earlier.map(row)}</Section>}
      <Section title="Ask for approval"><ListRow onClick={() => setRequesting(true)} leading={<Avatar icon="people" />} title="Request approval for a payroll run" meta="Needed when a rule requires sign-off" chevron /></Section>
      {sel && !ask && (
        <Sheet title={sel.title} onClose={close} dismissible={!decide.isPending} footer={pending ? primary ?? undefined : undefined}>
          {sel.amount && <div className="pb-3"><AmountDisplay size="lg" minor={sel.amount.minor} decimals={sel.amount.decimals} asset={sel.amount.asset} /></div>}
          <Line label="Approvals" value={`${approvals(sel)} of ${sel.r.requiredApprovals}`} />
          {sel.r.createdAt && <Line label="Requested" value={shortDate(sel.r.createdAt)} />}
          {sel.r.expiresAt && pending && <Line label="Expires" value={inDays(sel.r.expiresAt)} />}
          {!pending && <Line label="Status" value={sel.r.status === 'approved' ? 'Approved' : sel.r.status === 'rejected' ? 'Declined' : humanizeKey(sel.r.status)} />}
          {pending && (
            <div className="pt-3 space-y-1">
              <Field label="Note for the requester (optional)"><Input value={comment} maxLength={280} onChange={(e) => setComment(e.target.value)} /></Field>
              {(decide.isError || cancel.isError) && <ErrorBox error={decide.error ?? cancel.error} />}
              <div className="flex flex-wrap gap-x-2 pt-1">
                <Button variant="destructive" onClick={() => setAsk('reject')}>Decline</Button>
                <Button variant="destructive" onClick={() => setAsk('cancel')}>Cancel request</Button>
              </div>
            </div>
          )}
          {sel.r.status === 'approved' && (
            <div className="pt-3 -mx-5">
              {token.data ? (
                <>
                  <SecretRow label="Approval token" value={token.data.token} hint={`Valid for ${Math.max(1, Math.round(token.data.expiresInSeconds / 60))} minutes. Paste it where the action asks for it.`} />
                </>
              ) : (
                <div className="px-5"><Button variant="secondary" block loading={token.isPending} onClick={() => token.mutate(sel.r.id)}>Get approval token</Button><p className="text-[12px] leading-4 text-[var(--bk-ink-2)] pt-1.5">Only the person who asked can get the token.</p>{token.isError && <ErrorBox error={token.error} />}</div>
              )}
            </div>
          )}
          <Details>Action: {sel.r.action}. Request {sel.r.id}.</Details>
        </Sheet>
      )}
      {sel && ask === 'reject' && <ConfirmSheet title="Decline this request" destructive rows={[{ label: 'Request', value: sel.title }, ...(sel.amount ? [{ label: 'Amount', value: <Money minor={sel.amount.minor} decimals={sel.amount.decimals} symbol={sel.amount.asset} /> }] : [])]} note="The requester is told it was declined. Nothing is sent." confirmLabel="Decline" pending={decide.isPending} error={decide.error} onConfirm={() => decide.mutate({ id: sel.r.id, ok: false })} onClose={() => setAsk(null)} editLabel="Back" />}
      {sel && ask === 'cancel' && <ConfirmSheet title="Cancel this request" destructive rows={[{ label: 'Request', value: sel.title }]} note="It will no longer wait for approval." confirmLabel="Cancel request" pending={cancel.isPending} error={cancel.error} onConfirm={() => cancel.mutate(sel.r.id)} onClose={() => setAsk(null)} editLabel="Back" />}
      {requesting && (
        <Sheet title="Request approval" onClose={() => setRequesting(false)} dismissible={!request.isPending} footer={primary ?? undefined}>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] pb-2">Choose the payroll run you want signed off.</p>
          <div className="-mx-5 max-h-[40dvh] overflow-y-auto">
            {(runs.data ?? []).length === 0 && <p className="px-5 py-3 text-[13px] text-[var(--bk-ink-2)]">No payroll runs yet. Create one under Payroll first.</p>}
            {(runs.data ?? []).map((r) => <CheckRow key={r.id} title={r.label || 'Payroll run'} meta={`${shortDate(r.createdAt)}${r.createdAt ? ' · ' : ''}${r.status === 'draft' ? 'Draft' : humanizeKey(r.status)}`} checked={runId === r.id} onChange={() => setRunId(r.id)} />)}
          </div>
          {request.isError && <ErrorBox error={request.error} />}
          {request.data && !request.data.required && <Band tone="plain">No rule matches this run, so no approval is needed.</Band>}
        </Sheet>
      )}
    </>
  )
}

const amountText = (a: { minor: string; decimals: number | null; asset: string }) => {
  const t = formatMinor(a.minor, a.decimals, { maxFrac: a.decimals ?? 2, minFrac: 2 })
  return /^(USD|USDC|USDT|DAI)$/.test(a.asset) ? `$${t}` : `${t} ${a.asset}`
}

/* ------------------------------------------------------------------------------------------------ Bills */

const billPill = (b: Bill, overdue: boolean): string | null => (b.status === 'unpaid' ? (overdue ? 'overdue' : null) : b.status === 'pending_approval' ? 'needs_approval' : b.status === 'paying' ? 'processing' : b.status === 'paid' ? null : b.status)
const isOverdue = (b: Bill) => b.status === 'unpaid' && new Date(b.dueDate).getTime() < Date.now() - 86_400_000

/** Bills (decimals come from /assets by asset+chain). Tap a bill for details; schedule and cancel live there. */
export function BillsPanel({ orgId }: { orgId: string }) {
  const qc = useQueryClient()
  const assets = useBankAssets()
  const vendors = useOrgData('vendors', orgId, bank.vendors)
  const bills = useOrgData('bills', orgId, (id) => bank.bills(id))
  const accts = useQuery({ queryKey: ['bank', 'org', orgId, 'accounts'], queryFn: async () => (await bank.orgAccounts(orgId)).accounts ?? [] })
  const inv = () => void qc.invalidateQueries({ queryKey: ['bank', 'org', orgId] })
  const dec = (b: { asset: string; chain: string }) => assets.data?.find((a) => a.symbol === b.asset && a.chain === b.chain)?.decimals ?? null
  const vendorName = (id: string) => vendors.data?.vendors.find((v) => v.id === id)?.name ?? 'Vendor'
  const [creating, setCreating] = useState(false)
  const [vendorId, setVendorId] = useState(''); const [ref, setRef] = useState(''); const [amount, setAmount] = useState(''); const [pair, setPair] = useState(''); const [due, setDue] = useState('')
  const a = assets.data?.find((x) => `${x.symbol}|${x.chain}` === pair)
  const minor = a ? parseToMinor(amount, a.decimals) : null
  const addB = useMutation({ mutationFn: () => bank.createBill(orgId, { vendorId, ...(ref.trim() ? { reference: ref.trim() } : {}), amountMinor: minor as string, asset: (a as NonNullable<typeof a>).symbol, chain: (a as NonNullable<typeof a>).chain, dueDate: new Date(`${due}T00:00:00`).toISOString() }), onSuccess: () => { inv(); setAmount(''); setRef(''); setCreating(false); a11yToast.success('Bill added') } })
  const cancel = useMutation({ mutationFn: (id: string) => bank.cancelBill(orgId, id), onSuccess: () => { inv(); setSel(null); setCancelling(false) } })
  const [sel, setSel] = useState<Bill | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [sched, setSched] = useState<Bill | null>(null)
  const [from, setFrom] = useState(''); const [when, setWhen] = useState(''); const [review, setReview] = useState(false)
  const fromAcct = accts.data?.find((x) => x.id === from)
  const csv = useMutation({
    mutationFn: () => bank.booksCsv(orgId),
    onSuccess: (text) => { const el = document.createElement('a'); el.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' })); el.download = 'books.csv'; el.click(); URL.revokeObjectURL(el.href) },
  })
  const open = (bills.data?.bills ?? []).filter((b) => !['paid', 'cancelled'].includes(b.status))
  const closed = (bills.data?.bills ?? []).filter((b) => ['paid', 'cancelled'].includes(b.status))
  const canAct = (b: Bill) => ['unpaid', 'failed', 'scheduled', 'pending_approval'].includes(b.status)
  const canSched = (b: Bill) => ['unpaid', 'failed'].includes(b.status)
  const primary = usePrimary(creating ? { text: 'Add bill', onClick: () => addB.mutate(), enabled: !!vendorId && !!minor && !!due, loading: addB.isPending } : sched && !review ? { text: 'Review', onClick: () => setReview(true), enabled: !!fromAcct && !!when } : null)
  const row = (b: Bill) => {
    const pill = billPill(b, isOverdue(b))
    return (
      <ListRow key={b.id} onClick={() => setSel(b)} leading={<Avatar text={vendorName(b.vendorId)} />} title={vendorName(b.vendorId)}
        meta={`${b.status === 'scheduled' && b.scheduledFor ? `Pays ${shortDate(b.scheduledFor)}` : `Due ${shortDate(b.dueDate)}`}${b.reference ? ` · ${b.reference}` : ''}`}
        trailing={<><AmountDisplay minor={b.amountMinor} decimals={dec(b)} asset={b.asset} />{pill && <StatusPill status={pill} />}</>} />
    )
  }
  return (
    <>
      <Section title="Bills" action={<Button variant="text" onClick={() => setCreating(true)}>New bill</Button>}>
        <QueryState query={bills} rows={3} isEmpty={(d) => d.bills.length === 0} empty={<EmptyState icon="invoice" title="No bills yet" body="Add what you owe a vendor, schedule the payment, and it goes out on the day." action={<Button variant="text" onClick={() => setCreating(true)}>Add a bill</Button>} />}>
          {() => <>{open.map(row)}{open.length === 0 && <p className="px-4 py-3 text-[13px] text-[var(--bk-ink-2)]">Nothing to pay right now.</p>}</>}
        </QueryState>
      </Section>
      {closed.length > 0 && <Section title="Paid and cancelled">{closed.slice(0, 10).map(row)}</Section>}
      <Section title="Books"><ListRow onClick={csv.isPending ? undefined : () => csv.mutate()} leading={<Avatar icon="download" />} title={csv.isPending ? 'Preparing…' : 'Export books'} meta="Every booked entry as a CSV file" />{csv.isError && <ErrorBox error={csv.error} />}</Section>
      {sel && !sched && !cancelling && (
        <Sheet title={vendorName(sel.vendorId)} onClose={() => setSel(null)} footer={canSched(sel) ? undefined : undefined}>
          <div className="pb-3"><AmountDisplay size="lg" minor={sel.amountMinor} decimals={dec(sel)} asset={sel.asset} /></div>
          <Line label="Due" value={shortDate(sel.dueDate)} />
          {sel.scheduledFor && <Line label="Pays on" value={shortDate(sel.scheduledFor)} />}
          {sel.reference && <Line label="Reference" value={sel.reference} />}
          <Line label="Network" value={accountMeta({ asset: sel.asset, chain: sel.chain })} />
          {billPill(sel, isOverdue(sel)) && <Line label="Status" value={<StatusPill status={billPill(sel, isOverdue(sel)) as string} />} />}
          {sel.lastError && <div className="pt-2"><Band tone="fail">The last payment attempt did not go through. You can schedule it again.</Band></div>}
          {canAct(sel) && (
            <div className="pt-3 space-y-1">
              {canSched(sel) && <Button block onClick={() => { setSched(sel); setFrom(''); setWhen(''); setReview(false) }}>Schedule payment</Button>}
              <Button variant="destructive" onClick={() => setCancelling(true)}>Cancel this bill</Button>
            </div>
          )}
        </Sheet>
      )}
      {sel && cancelling && <ConfirmSheet title="Cancel this bill" destructive rows={[{ label: 'Vendor', value: vendorName(sel.vendorId) }, { label: 'Amount', value: <Money minor={sel.amountMinor} decimals={dec(sel)} symbol={sel.asset} /> }]} note="It will not be paid. Nothing is sent." confirmLabel="Cancel bill" pending={cancel.isPending} error={cancel.error} onConfirm={() => cancel.mutate(sel.id)} onClose={() => setCancelling(false)} editLabel="Keep bill" />}
      {sched && !review && (
        <Sheet title="Schedule payment" onClose={() => setSched(null)} footer={primary ?? undefined}>
          <div className="pb-3"><AmountDisplay size="lg" minor={sched.amountMinor} decimals={dec(sched)} asset={sched.asset} /><p className="text-[13px] text-[var(--bk-ink-2)] mt-1">to {vendorName(sched.vendorId)}</p></div>
          <div className="space-y-4">
            <Field label="Pay from"><AccountSelect accounts={(accts.data ?? []).filter((x) => x.asset === sched.asset && x.chain === sched.chain)} value={from} onChange={setFrom} title="Pay from" /></Field>
            <Field label="Pay on"><Input type="date" min={new Date().toISOString().slice(0, 10)} value={when} onChange={(e) => setWhen(e.target.value)} /></Field>
          </div>
        </Sheet>
      )}
      {sched && review && fromAcct && when && (
        <MoneyAction
          intent={['bill-schedule', orgId, sched.id, from, when]}
          title="Review scheduled payment"
          lead="You pay"
          amount={<AmountDisplay size="lg" minor={sched.amountMinor} decimals={dec(sched)} asset={sched.asset} />}
          rows={[
            { label: 'To', value: vendorName(sched.vendorId) },
            { label: 'From', value: accountName(fromAcct) },
            { label: 'On', value: shortDate(new Date(`${when}T00:00:00`).toISOString()) },
            { label: 'Fee', value: 'None listed' },
          ]}
          confirmLabel={`Schedule ${amountText({ minor: sched.amountMinor, decimals: dec(sched), asset: sched.asset })}`}
          note="The payment goes out on that date, or waits for approval first if a rule requires it."
          successText={`Scheduled for ${shortDate(new Date(`${when}T00:00:00`).toISOString())}.`}
          run={() => bank.scheduleBill(orgId, sched.id, { payFromAccountId: from, scheduledFor: new Date(`${when}T00:00:00`).toISOString() })}
          renderResult={(r) => (r?.approvalRequired ? <p className="text-[13px] text-[var(--bk-ink-2)] px-4">This bill needs approval before it is paid.</p> : null)}
          onClose={() => { setSched(null); setSel(null); setReview(false); inv() }}
        />
      )}
      {creating && (
        <Sheet title="New bill" onClose={() => setCreating(false)} dismissible={!addB.isPending} footer={primary ?? undefined}>
          <div className="space-y-4">
            <Field label="Vendor"><ChoiceSelect label="Vendor" placeholder="Choose a vendor" value={vendorId} onChange={setVendorId} options={(vendors.data?.vendors ?? []).map((v) => ({ id: v.id, title: v.name }))} /></Field>
            {vendors.isSuccess && vendors.data.vendors.length === 0 && <p className="text-[13px] text-[var(--bk-ink-2)]">Add a vendor first, under the Vendors tab.</p>}
            <Field label="Currency and network"><ChoiceSelect label="Currency and network" value={pair} onChange={setPair} options={(assets.data ?? []).map((x) => ({ id: `${x.symbol}|${x.chain}`, title: `${x.symbol} on ${chainName(x.chain)}` }))} /></Field>
            <Field label="Amount"><AmountInput value={amount} onChange={setAmount} symbol={a?.symbol} decimals={a?.decimals ?? null} /></Field>
            <Field label="Reference (optional)"><Input value={ref} maxLength={120} onChange={(e) => setRef(e.target.value)} /></Field>
            <Field label="Due date"><Input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
            {addB.isError && <ErrorBox error={addB.error} />}
          </div>
        </Sheet>
      )}
    </>
  )
}

/* ------------------------------------------------------------------------------------------------ Vendors */

export function VendorsPanel({ orgId }: { orgId: string }) {
  const qc = useQueryClient()
  const vendors = useOrgData('vendors', orgId, bank.vendors)
  const [adding, setAdding] = useState(false)
  const [vn, setVn] = useState(''); const [ve, setVe] = useState(''); const [va, setVa] = useState(''); const [vc, setVc] = useState('')
  const addV = useMutation({ mutationFn: () => bank.createVendor(orgId, { name: vn.trim(), ...(ve.trim() ? { email: ve.trim() } : {}), ...(va.trim() ? { payAddress: va.trim(), payChain: vc.trim() || undefined } : {}) }), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'org', orgId] }); setVn(''); setVe(''); setVa(''); setVc(''); setAdding(false); a11yToast.success('Vendor added') } })
  const primary = usePrimary(adding ? { text: 'Add vendor', onClick: () => addV.mutate(), enabled: !!vn.trim(), loading: addV.isPending } : null)
  return (
    <>
      <Section title="Vendors" action={<Button variant="text" onClick={() => setAdding(true)}>Add vendor</Button>}>
        <QueryState query={vendors} rows={3} isEmpty={(d) => d.vendors.length === 0} empty={<EmptyState icon="people" title="No vendors yet" body="Save the people and companies you pay, then add their bills." action={<Button variant="text" onClick={() => setAdding(true)}>Add a vendor</Button>} />}>
          {(d) => <>{d.vendors.map((v) => <ListRow key={v.id} leading={<Avatar text={v.name} />} title={v.name} meta={v.payAddress ? `${v.payAddress.slice(0, 6)}…${v.payAddress.slice(-4)}${v.payChain ? ` · ${v.payChain}` : ''}` : v.email ?? 'No payment address'} />)}</>}
        </QueryState>
      </Section>
      {adding && (
        <Sheet title="Add a vendor" onClose={() => setAdding(false)} dismissible={!addV.isPending} footer={primary ?? undefined}>
          <div className="space-y-4">
            <Field label="Name"><Input value={vn} maxLength={200} onChange={(e) => setVn(e.target.value)} /></Field>
            <Field label="Email (optional)"><Input type="email" value={ve} onChange={(e) => setVe(e.target.value)} /></Field>
            <Field label="Payment address (optional)"><Input className="bk-mono" value={va} maxLength={128} onChange={(e) => setVa(e.target.value)} /></Field>
            {va.trim() && <Field label="Network of that address"><Input value={vc} maxLength={32} onChange={(e) => setVc(e.target.value)} /></Field>}
            {addV.isError && <ErrorBox error={addV.error} />}
          </div>
        </Sheet>
      )}
    </>
  )
}

/* ------------------------------------------------------------------------------------------------ Card budgets */

/** Card budgets per member/team. Caps are entered in the org reporting currency. */
export function CardBudgets({ orgId, currency }: { orgId: string; currency: string }) {
  const qc = useQueryClient()
  const q = useOrgData('card-budgets', orgId, bank.cardBudgets)
  const dec = fiatDecimals(currency)
  const [editing, setEditing] = useState(false)
  const [scope, setScope] = useState<'member' | 'team'>('member')
  const [scopeId, setScopeId] = useState('')
  // null = untouched (keep the saved value); a string = what the user typed (empty clears that cap).
  const [monthly, setMonthly] = useState<string | null>(null)
  const [perTx, setPerTx] = useState<string | null>(null)
  const existing = (q.data?.budgets ?? []).find((b) => b.scope === scope && b.scopeId === scopeId.trim())
  // Stored values round-trip exactly, including "0" (a zero cap blocks all spending; it is NOT "no cap"). Only an explicitly cleared box sends null.
  const keep = (v: string | null | undefined) => (typeof v === 'string' && /^\d+$/.test(v) ? v : null)
  const isZeroTyped = (t: string) => { const x = t.trim(); let dots = 0; let zeros = 0; for (const c of x) { if (c === '.') dots++; else if (c === '0') zeros++; else return false } return zeros > 0 && dots <= 1 }
  const typedMinor = (t: string) => (dec === null ? null : parseToMinor(t, dec) ?? (isZeroTyped(t) ? '0' : null))
  const resolve = (typed: string | null, saved: string | null | undefined) => (typed === null ? { ok: true, v: keep(saved) } : typed.trim() === '' ? { ok: true, v: null } : typedMinor(typed) !== null ? { ok: true, v: typedMinor(typed) } : { ok: false, v: null })
  const mR = resolve(monthly, existing?.monthlyCapMinor), pR = resolve(perTx, existing?.perTxCapMinor)
  const mM = mR.v, pM = pR.v
  const ok = !!scopeId.trim() && !!q.data && dec !== null && mR.ok && pR.ok && !!(mM || pM)
  const save = useMutation({ mutationFn: () => bank.setCardBudget(orgId, { scope, scopeId: scopeId.trim(), monthlyCapMinor: mM, perTxCapMinor: pM, ...(existing?.categoryBudgets && Object.keys(existing.categoryBudgets).length ? { categoryBudgets: existing.categoryBudgets } : {}) }), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'org', orgId] }); setMonthly(null); setPerTx(null); setEditing(false); a11yToast.success('Budget saved') } })
  const primary = usePrimary(editing ? { text: 'Save budget', onClick: () => save.mutate(), enabled: ok, loading: save.isPending } : null)
  const capText = (v: string | null | undefined) => (v === '0' ? 'Spending blocked' : v ? <Money minor={v} decimals={dec} symbol={currency} /> : 'No cap')
  const edit = (b?: CardBudget) => { setScope(b?.scope ?? 'member'); setScopeId(b?.scopeId ?? ''); setMonthly(null); setPerTx(null); setEditing(true) }
  return (
    <>
      <Section title="Card budgets" action={<Button variant="text" onClick={() => edit()}>Set budget</Button>}>
        <QueryState query={q} rows={2} isEmpty={(d) => d.budgets.length === 0} empty={<EmptyState icon="card" title="No card budgets yet" body="Cap what a teammate or team can spend on company cards each month or per purchase." action={<Button variant="text" onClick={() => edit()}>Set a budget</Button>} />}>
          {(d) => <>{d.budgets.map((b: CardBudget, i) => (
            <RuleRow key={b.id ?? i} title={`${b.scope === 'team' ? 'Team' : 'Member'} ${b.scopeId}`} onClick={() => edit(b)} leading={<Avatar icon="card" />}>Monthly {capText(b.monthlyCapMinor)} · Per purchase {capText(b.perTxCapMinor)}</RuleRow>
          ))}</>}
        </QueryState>
      </Section>
      {editing && (
        <Sheet title="Card budget" onClose={() => setEditing(false)} dismissible={!save.isPending} footer={primary ?? undefined}>
          <div className="space-y-4">
            <Segmented label="Applies to" options={[{ id: 'member', label: 'A member' }, { id: 'team', label: 'A team' }]} value={scope} onChange={(v) => { setScope(v); setMonthly(null); setPerTx(null) }} />
            <Field label={scope === 'member' ? 'Member user id' : 'Team name'}><Input value={scopeId} maxLength={64} onChange={(e) => { setScopeId(e.target.value); setMonthly(null); setPerTx(null) }} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={`Monthly (${currency})`}><Input inputMode="decimal" value={monthly ?? ''} placeholder={existing?.monthlyCapMinor ? `Now ${formatMinor(existing.monthlyCapMinor, dec)}` : 'No cap'} onChange={(e) => setMonthly(e.target.value)} /></Field>
              <Field label={`Per purchase (${currency})`}><Input inputMode="decimal" value={perTx ?? ''} placeholder={existing?.perTxCapMinor ? `Now ${formatMinor(existing.perTxCapMinor, dec)}` : 'No cap'} onChange={(e) => setPerTx(e.target.value)} /></Field>
            </div>
            {existing && <p className="text-[12px] leading-4 text-[var(--bk-ink-2)]">This one already has a budget. Leave a box alone to keep its cap. Clear a box to remove that cap. A cap of 0 blocks all spending. Category budgets are kept.</p>}
            {save.isError && <ErrorBox error={save.error} />}
          </div>
        </Sheet>
      )}
    </>
  )
}

/* ------------------------------------------------------------------------------------------------ Org transfer */

/** Org transfer. When a rule requires approval the API returns a request instead of moving money; once approved the requester gets a token (Approvals) and resubmits with it. */
export function OrgTransfer({ orgId, currency }: { orgId: string; currency: string }) {
  const accts = useQuery({ queryKey: ['bank', 'org', orgId, 'accounts'], queryFn: async () => (await bank.orgAccounts(orgId)).accounts ?? [], retry: 1 })
  const [from, setFrom] = useState('')
  const [mode, setMode] = useState<'account' | 'external'>('account')
  const [toAcct, setToAcct] = useState('')
  const [addr, setAddr] = useState('')
  const [amt, setAmt] = useState('')
  const [memo, setMemo] = useState('')
  const [tok, setTok] = useState('')
  const [hasTok, setHasTok] = useState(false)
  const [review, setReview] = useState(false)
  const l = accts.data ?? []
  const a = l.find((x) => x.id === from)
  const aDec = typeof a?.decimals === 'number' && Number.isInteger(a.decimals) ? a.decimals : null
  const minor = aDec !== null ? parseToMinor(amt, aDec) : null
  const destOk = mode === 'account' ? !!toAcct && toAcct !== from : addr.trim().length >= 20
  const toAccount = l.find((x) => x.id === toAcct)
  const ready = !!a && !!minor && minor !== '0' && destOk
  const sendLabel = a && minor ? `Send ${amountText({ minor, decimals: aDec, asset: a.asset })}` : 'Send'
  return (
    <>
      <div className="px-4 pb-1"><p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Move money from a business account. Transfers over your approval limit (set in {currency}) wait for sign-off first.</p></div>
      {accts.isLoading && <SkeletonList rows={2} />}
      {accts.isError && <ErrorState what="Couldn't load your business accounts." error={accts.error} onRetry={() => void accts.refetch()} />}
      {accts.isSuccess && l.length === 0 && <EmptyState icon="bank" title="No business accounts yet" body="Open an account for this business and you can send from it here." />}
      {l.length > 0 && (
        <div className="px-4 space-y-5 pt-3">
          <Field label="From"><AccountSelect accounts={l} value={from} onChange={(v) => { setFrom(v); setToAcct('') }} title="Send from" /></Field>
          {a && aDec === null && <Band>This account's precision is not available, so amounts cannot be entered safely. Nothing was sent.</Band>}
          <Segmented label="Send to" options={[{ id: 'account', label: 'Our account' }, { id: 'external', label: 'Outside address' }]} value={mode} onChange={setMode} />
          {mode === 'account'
            ? <Field label="To"><AccountSelect accounts={l.filter((x) => !a || (x.asset === a.asset && x.chain === a.chain))} value={toAcct} onChange={setToAcct} exclude={from} title="Send to" placeholder="Choose a business account" /></Field>
            : <Field label="Address"><Input className="bk-mono" value={addr} maxLength={128} placeholder="0x…" onChange={(e) => setAddr(e.target.value.trim())} /></Field>}
          <Field label="Amount">{a ? <AmountInput value={amt} onChange={setAmt} symbol={a.asset} decimals={aDec} /> : <p className="text-[13px] text-[var(--bk-ink-2)]">Pick the account to send from first.</p>}</Field>
          <Field label="Memo (optional)"><Input value={memo} maxLength={140} onChange={(e) => setMemo(e.target.value)} /></Field>
          {hasTok ? <Field label="Approval token" hint="Paste the token you got after this transfer was approved."><Input className="bk-mono" value={tok} autoComplete="off" onChange={(e) => setTok(e.target.value.trim())} /></Field> : <Button variant="text" onClick={() => setHasTok(true)}>I have an approval token</Button>}
        </div>
      )}
      {l.length > 0 && <PagePrimary spec={{ text: 'Review', onClick: () => setReview(true), enabled: ready }} />}
      {review && a && aDec !== null && minor && (
        <MoneyAction
          key={tok}
          intent={['org-transfer', orgId, a.id, mode === 'account' ? toAcct : null, mode === 'external' ? addr.toLowerCase() : null, minor, memo.trim(), !!tok]}
          title="Review transfer"
          lead="You send"
          amount={<AmountDisplay size="lg" minor={minor} decimals={aDec} asset={a.asset} />}
          rows={[
            { label: 'From', value: accountName(a) },
            { label: 'To', value: mode === 'account' ? (toAccount ? accountName(toAccount) : toAcct) : `${addr.slice(0, 6)}…${addr.slice(-4)}`, mono: false },
            { label: 'Network', value: chainName(a.chain) },
            ...(memo.trim() ? [{ label: 'Memo', value: memo.trim() }] : []),
            { label: 'Approval', value: tok ? 'Approval token attached' : 'Waits for approval if a rule requires it' },
            { label: 'Fee', value: 'None listed' },
          ]}
          confirmLabel={sendLabel}
          trackId={transferIdOf.orgTransfer}
          run={(k) => bank.orgTransfer(orgId, { fromAccountId: a.id, ...(mode === 'account' ? { toAccountId: toAcct } : { toExternal: { address: addr } }), amountMinor: minor, ...(memo.trim() ? { memo: memo.trim() } : {}), ...(tok ? { approvalToken: tok } : {}) }, k)}
          renderResult={(r) => (r?.approvalRequired ? <div className="px-4 space-y-1"><p className="text-[15px] font-semibold">Needs approval. Nothing was sent.</p><p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Ask an approver to sign off in Approvals. Then get the token there and send again.</p></div> : null)}
          onClose={() => { setReview(false); void accts.refetch() }}
        />
      )}
    </>
  )
}

