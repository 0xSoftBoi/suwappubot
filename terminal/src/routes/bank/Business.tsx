import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, isMinor, type Json } from '../../lib/bankApi'
import { useOrgData, useOrgs } from '../../hooks/bank/useBankDomains'
import { BankPage, ErrorBox, Field, Input, QueryState, Sheet } from '../../components/bank/BankUI'
import { Money } from '../../components/bank/Amount'
import { humanizeKey } from '../../components/bank/humanError'
import { AmountDisplay, Avatar, BalanceHero, Button, EmptyState, ErrorState, Icon, ListRow, Section, SkeletonList, TabBar, chainName } from '../../components/bank/ui'
import { ApprovalsInbox, BillsPanel, CardBudgets, OrgTransfer, PoliciesEditor, VendorsPanel } from './BusinessExtra'
import { a11yToast } from '@/lib/a11yToast'
import { isEmailLike, isTelegramId } from '../../lib/bankValidate'
import { CheckRow, PagePrimary, SecretRow, usePrimary } from '../../components/bank/ui'

type Tab = 'treasury' | 'transfer' | 'approvals' | 'members' | 'bills' | 'vendors' | 'policies' | 'cards'
const ROLES: Array<{ id: string; blurb: string }> = [
  { id: 'admin', blurb: 'Manages people, rules and settings' },
  { id: 'approver', blurb: 'Signs off on payments' },
  { id: 'accountant', blurb: 'Sees the books and pays bills' },
  { id: 'member', blurb: 'Spends within their budget' },
  { id: 'viewer', blurb: 'Can look, not change' },
]
const arr = (v: unknown): Array<Record<string, any>> => (Array.isArray(v) ? v : []) // eslint-disable-line @typescript-eslint/no-explicit-any
/** Reporting-currency minor decimals; mirrors api-ts currencyDecimals (the FX/runway responses carry the currency but not the decimals). */
const curDecimals = (cur: string): number => ({ JPY: 0, KRW: 0, CLP: 0, BHD: 3, KWD: 3 } as Record<string, number>)[cur.toUpperCase()] ?? 2
const rd = (v: unknown, cur: string): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : curDecimals(cur))
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const minorOf = (v: unknown): string | null => (typeof v === 'string' && isMinor(v) ? v : null)

function Members({ orgId }: { orgId: string }) {
  const qc = useQueryClient()
  const q = useOrgData('members', orgId, bank.members)
  const [inviting, setInviting] = useState(false)
  const [role, setRole] = useState('member')
  const [email, setEmail] = useState('')
  const [tg, setTg] = useState('')
  const inv = useMutation({ mutationFn: () => bank.invite(orgId, { role, ...(email.trim() ? { email: email.trim() } : { telegramId: Number(tg) }) }), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'org', orgId] }); a11yToast.success('Invite created') } })
  const token = (inv.data as Json | undefined)?.token ?? ((inv.data as Json | undefined)?.invite as Json | undefined)?.token
  const valid = email.trim() ? isEmailLike(email) : isTelegramId(tg)
  const done = typeof token === 'string'
  const primary = usePrimary(inviting ? (done ? { text: 'Done', onClick: () => { setInviting(false); inv.reset(); setEmail(''); setTg('') } } : { text: 'Create invite', onClick: () => inv.mutate(), enabled: valid, loading: inv.isPending }) : null)
  return (
    <>
      <Section title="People with access" action={<Button variant="text" onClick={() => setInviting(true)}>Invite</Button>}>
        <QueryState query={q} rows={3} isEmpty={(d) => arr(d.members).length === 0} empty={<EmptyState icon="people" title="Just you so far" body="Invite teammates and give each a role that matches what they should be able to do." action={<Button variant="text" onClick={() => setInviting(true)}>Invite someone</Button>} />}>
          {(d) => <>{arr(d.members).map((m) => <ListRow key={String(m.userId)} leading={<Avatar text={`U${String(m.userId).slice(-2)}`} />} title={`Member ${String(m.userId)}`} meta={m.team ? `Team ${String(m.team)}` : undefined} trailing={<span className="text-[13px] text-[var(--bk-ink-2)]">{humanizeKey(String(m.role))}</span>} />)}</>}
        </QueryState>
      </Section>
      {inviting && (
        <Sheet title="Invite someone" onClose={() => { setInviting(false); inv.reset() }} dismissible={!inv.isPending} footer={primary ?? undefined}>
          {done ? (
            <div className="-mx-5">
              <p className="px-5 pb-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Send this invite code to them. It works once.</p>
              <SecretRow label="Invite code" value={token as string} />
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <p className="text-[13px] font-medium text-[var(--bk-ink-2)] mb-1">Role</p>
                <div className="-mx-5">{ROLES.map((r) => <CheckRow key={r.id} title={humanizeKey(r.id)} meta={r.blurb} checked={role === r.id} onChange={() => setRole(r.id)} />)}</div>
              </div>
              <Field label="Their email"><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
              <Field label="Or their Telegram id" hint="The number from Telegram, not the username. Use email or Telegram id, not both."><Input inputMode="numeric" value={tg} disabled={!!email.trim()} onChange={(e) => setTg(e.target.value.replace(/\D/g, ''))} /></Field>
              {inv.isError && <ErrorBox error={inv.error} />}
            </div>
          )}
        </Sheet>
      )}
    </>
  )
}

function Treasury({ orgId }: { orgId: string }) {
  const t = useOrgData('treasury', orgId, bank.treasury)
  const r = useOrgData('runway', orgId, bank.runway)
  const x = useOrgData('fx', orgId, bank.fxExposure)
  const [open, setOpen] = useState<string | null>(null)
  const td = t.data as Json | undefined
  // Each query is independent: take the reporting currency from whichever response carries it, never assume a default.
  const curRaw = td?.reportingCurrency ?? (r.data as Json | undefined)?.reportingCurrency ?? (x.data as Json | undefined)?.reportingCurrency
  const cur = typeof curRaw === 'string' && curRaw ? curRaw : ''
  const rdec = rd(td?.reportingDecimals, cur)
  return (
    <>
      {t.isLoading && <BalanceHero label="Total across the business" loading />}
      {t.isError && <><BalanceHero label="Total across the business" error={<span aria-hidden> </span>} /><ErrorState what="Couldn't load the treasury." error={t.error} onRetry={() => void t.refetch()} /></>}
      {t.data && (() => {
        const hold = arr(t.data.holdings)
        const groups = new Map<string, Array<Record<string, any>>>() // eslint-disable-line @typescript-eslint/no-explicit-any
        for (const h of hold) groups.set(String(h.asset), [...(groups.get(String(h.asset)) ?? []), h])
        const sumOf = (hs: Array<Record<string, any>>) => (hs.every((h) => minorOf(h.reportingMinor)) ? hs.reduce((s, h) => s + BigInt(h.reportingMinor), 0n).toString() : null) // eslint-disable-line @typescript-eslint/no-explicit-any
        return (
          <>
            <BalanceHero label={`Total across the business in ${cur}`} minor={minorOf(String(t.data.totalReportingMinor))} decimals={rdec} asset={cur} meta={`${hold.length} ${hold.length === 1 ? 'account' : 'accounts'}`} />
            <div className="mt-6" />
            {cur && <RunwayLine q={r} rdec={rdec} cur={cur} />}
            <Section title="Where it is held">
              {hold.length === 0 && <EmptyState icon="bank" title="No money held yet" body="Add money to a business account and its balance shows here." />}
              {[...groups.entries()].map(([asset, hs]) => {
                const total = sumOf(hs)
                const nets = new Set(hs.map((h) => String(h.chain)))
                const expanded = open === asset
                return (
                  <div key={asset}>
                    <ListRow onClick={() => setOpen(expanded ? null : asset)} leading={<Avatar text={asset} />} title={asset} meta={`${hs.length === 1 ? '1 account' : `${hs.length} accounts`} across ${nets.size === 1 ? chainName([...nets][0]) : `${nets.size} networks`}`}
                      trailing={total ? <AmountDisplay minor={total} decimals={rdec} asset={cur} /> : <span className="bk-num text-[15px] font-medium">{hs.length === 1 && typeof hs[0].balance === 'string' && hs[0].balance ? `${hs[0].balance} ${asset}` : 'Rate unavailable'}</span>} />
                    {expanded && hs.map((h, i) => (
                      <div key={i} className="flex justify-between gap-3 pl-[68px] pr-4 py-2 text-[13px] leading-[18px]">
                        <span className="text-[var(--bk-ink-2)] min-w-0 truncate">{String(h.label || chainName(String(h.chain)))} · {chainName(String(h.chain))}</span>
                        <span className="bk-num shrink-0">{minorOf(h.reportingMinor) ? <Money minor={h.reportingMinor} decimals={rdec} symbol={cur} /> : h.balance != null && h.balance !== '' ? `${String(h.balance)} ${asset}` : '--'}</span>
                      </div>
                    ))}
                  </div>
                )
              })}
            </Section>
          </>
        )
      })()}
      {cur ? <Fx q={x} rdec={rdec} cur={cur} /> : x.isError ? <Fx q={x} rdec={rdec} cur="" /> : null}
    </>
  )
}

function RunwayLine({ q, rdec, cur }: { q: { isLoading: boolean; isError: boolean; data: Json | undefined }; rdec: number; cur: string }) {
  if (q.isLoading || q.isError || !q.data) return null
  const d = q.data
  const days = num(d.runwayDays30) ?? num(d.runwayDays) ?? num(d.runwayDays90)
  const out30 = minorOf(d.netOutflow30Minor)
  const perDay = out30 && BigInt(out30) > 0n ? (BigInt(out30) / 30n).toString() : minorOf(d.burnMinor)
  let text: React.ReactNode = null
  if (days !== null) text = <>About {days.toLocaleString()} days of cash{perDay ? <> at <Money minor={perDay} decimals={rdec} symbol={cur} /> a day</> : null}.</>
  else if (d.status === 'not_burning') text = <>You took in at least as much as you spent lately, so there is no countdown.</>
  if (!text) return null
  return <p className="px-4 text-[15px] leading-[22px]">{text}</p>
}

function Fx({ q, rdec, cur }: { q: { isLoading: boolean; isError: boolean; error: unknown; data: Json | undefined; refetch: () => unknown }; rdec: number; cur: string }) {
  if (q.isLoading) return <SkeletonList rows={2} />
  if (q.isError) return <ErrorState what="Couldn't load currency exposure." error={q.error} onRetry={() => void q.refetch()} />
  if (!q.data) return null
  const d = q.data
  const rows = arr(d.byCurrency).length ? arr(d.byCurrency) : (Object.values(d).find(Array.isArray) as Array<Record<string, any>> | undefined) ?? [] // eslint-disable-line @typescript-eslint/no-explicit-any
  if (rows.length === 0) return null
  const amt = (e: Record<string, any>) => minorOf(e.reportingMinor) ?? minorOf(e.minor) // eslint-disable-line @typescript-eslint/no-explicit-any
  const total = rows.reduce((s, e) => s + (amt(e) ? BigInt(amt(e) as string) : 0n), 0n)
  const shown = rows.filter((e) => { const v = amt(e); return !v || BigInt(v) > 0n })
  if (shown.length === 0) return null
  return (
    <Section title="Currency mix">
      {shown.map((e, i) => {
        const a = amt(e)
        const pct = typeof e.shareBps === 'number' ? e.shareBps / 100 : a && total > 0n ? Number((BigInt(a) * 10000n) / total) / 100 : 0
        return (
          <div key={`${e.currency}${i}`} className="px-4 py-2.5">
            <div className="flex items-baseline justify-between gap-3"><span className="text-[15px] font-medium">{String(e.currency ?? e.key ?? '')}</span><span className="flex items-baseline gap-2"><span className="text-[13px] text-[var(--bk-ink-2)] bk-num">{pct.toFixed(pct < 10 ? 1 : 0)}%</span>{a && <AmountDisplay minor={a} decimals={rdec} asset={cur} />}</span></div>
            <div className="mt-2 h-1 rounded-full bg-[var(--bk-sunk)] overflow-hidden" aria-hidden><div className="h-full rounded-full bg-[var(--bk-ink-2)]" style={{ width: `${Math.min(100, Math.max(1, pct))}%` }} /></div>
          </div>
        )
      })}
    </Section>
  )
}

export function Business() {
  const orgs = useOrgs()
  const qc = useQueryClient()
  const [orgId, setOrgId] = useState('')
  const [switching, setSwitching] = useState(false)
  const [tab, setTab] = useState<Tab>('treasury')
  const [name, setName] = useState('')
  const list = arr((orgs.data as Json | undefined)?.orgs)
  const active = orgId || (list[0]?.id as string | undefined) || ''
  const org = list.find((o) => String(o.id) === active)
  const cur = String(org?.reportingCurrency ?? 'USD')
  const create = useMutation({ mutationFn: () => bank.createOrg({ name: name.trim() }), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'orgs'] }); setName('') } })
  const none = orgs.isSuccess && list.length === 0
  return (
    <BankPage title="Business" flush>
      {orgs.isLoading && <SkeletonList rows={2} />}
      {orgs.isError && <ErrorState what="Couldn't load your businesses." error={orgs.error} onRetry={() => void orgs.refetch()} />}
      {none && (
        <>
          <EmptyState icon="business" title="Run a business from here" body="Create one to share accounts, set who can approve payments, pay vendors and run payroll." />
          <div className="px-4 pt-2 space-y-3">
            <Field label="Business name"><Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></Field>
            {create.isError && <ErrorBox error={create.error} />}
          </div>
          <PagePrimary spec={{ text: 'Create business', onClick: () => create.mutate(), enabled: !!name.trim(), loading: create.isPending }} />
        </>
      )}
      {list.length > 0 && (
        <>
          <div className="px-4 pt-1 pb-3">
            <button type="button" disabled={list.length < 2} onClick={() => setSwitching(true)} aria-haspopup="dialog" className="bk-focus bk-press inline-flex items-baseline gap-2 min-h-[44px] max-w-full items-center -ml-1 px-1">
              <span className="min-w-0 truncate text-[15px] leading-5 font-semibold">{String(org?.name)}</span>
              <span className="shrink-0 text-[13px] text-[var(--bk-ink-2)]">{humanizeKey(String(org?.role ?? 'member'))}</span>
              {list.length > 1 && <Icon name="down" size={16} className="shrink-0 text-[var(--bk-ink-3)]" />}
            </button>
          </div>
          <TabBar label="Business sections" value={tab} onChange={setTab} tabs={[{ id: 'treasury', label: 'Treasury' }, { id: 'approvals', label: 'Approvals' }, { id: 'transfer', label: 'Send' }, { id: 'members', label: 'Members' }, { id: 'bills', label: 'Bills' }, { id: 'vendors', label: 'Vendors' }, { id: 'policies', label: 'Policies' }, { id: 'cards', label: 'Card budgets' }]} />
          <div className="pt-5" key={active}>
            {tab === 'treasury' && <Treasury orgId={active} />}
            {tab === 'transfer' && <OrgTransfer orgId={active} currency={cur} />}
            {tab === 'approvals' && <ApprovalsInbox orgId={active} />}
            {tab === 'members' && <Members orgId={active} />}
            {tab === 'bills' && <BillsPanel orgId={active} />}
            {tab === 'vendors' && <VendorsPanel orgId={active} />}
            {tab === 'policies' && <PoliciesEditor orgId={active} currency={cur} />}
            {tab === 'cards' && <CardBudgets orgId={active} currency={cur} />}
          </div>
        </>
      )}
      {switching && (
        <Sheet title="Switch business" onClose={() => setSwitching(false)}>
          <div className="-mx-5 pb-2">{list.map((o) => <CheckRow key={String(o.id)} leading={<Avatar text={String(o.name)} />} title={String(o.name)} meta={humanizeKey(String(o.role ?? 'member'))} checked={String(o.id) === active} onChange={() => { setOrgId(String(o.id)); setSwitching(false) }} />)}</div>
        </Sheet>
      )}
    </BankPage>
  )
}
