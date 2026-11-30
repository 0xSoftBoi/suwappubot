import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, isMinor, type AgentResource, type Mandate } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { useDirectory, useMandates, useMyResources } from '../../hooks/bank/useBankDomains'
import { BankPage, ErrorBox, QueryState, Sheet } from '../../components/bank/BankUI'
import { ConfirmSheet } from '../../components/bank/ConfirmSheet'
import { Money } from '../../components/bank/Amount'
import { Avatar, Button, EmptyState, Icon, ListRow, Section, Segmented, StatusPill, chainName } from '../../components/bank/ui'
import { RuleRow } from './BusinessExtra'
import { accountName, shortDate } from '../../components/bank/format'
import { CopyRow, Line } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'

/** What a permission restricts: services, else recipients, else nothing. */
const scopeWord = (m: { allowedHosts?: string[]; allowedPayees?: string[] }) => ((m.allowedHosts ?? []).length ? hostWord(m.allowedHosts ?? []) : (m.allowedPayees ?? []).length ? `Only chosen recipients (${(m.allowedPayees ?? []).length})` : 'Any service')
const hostWord = (hosts: string[]) => (hosts.length === 0 ? 'any service' : hosts.length === 1 ? hosts[0] : `${hosts[0]} and ${hosts.length - 1} more`)
const statusPill = (s: string): { status: string; label?: string } | null => (s === 'active' ? null : s === 'revoked' ? { status: 'cancelled', label: 'Revoked' } : s === 'expired' ? { status: 'expired' } : { status: 'paused' })

export function Agents() {
  const [tab, setTab] = useState<'mandates' | 'resources' | 'directory'>('mandates')
  const qc = useQueryClient()
  const mandates = useMandates()
  const resources = useMyResources()
  const directory = useDirectory()
  const accounts = useBankAccounts()
  const assets = useBankAssets()
  const [selM, setSelM] = useState<Mandate | null>(null)
  const [revoking, setRevoking] = useState(false)
  const [selR, setSelR] = useState<AgentResource | null>(null)
  const revoke = useMutation({ mutationFn: (id: string) => bank.revokeMandate(id), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'mandates'] }); setRevoking(false); setSelM(null); a11yToast.success('Permission revoked') } })
  const toggle = useMutation({ mutationFn: ({ id, a }: { id: string; a: 'enable' | 'disable' }) => bank.setResource(id, a), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'resources'] }); void qc.invalidateQueries({ queryKey: ['bank', 'directory'] }); setSelR(null) } })
  const acct = (id: string) => accounts.data?.find((a) => a.id === id)
  const dec = (r: AgentResource) => assets.data?.find((a) => a.symbol === r.asset && a.chain === r.chain)?.decimals ?? null
  const price = (r: AgentResource) => (isMinor(r.priceMinor) && dec(r) !== null ? <><Money minor={r.priceMinor} decimals={dec(r)} symbol={r.asset} full /> per call</> : null)
  const priceText = (r: AgentResource) => (isMinor(r.priceMinor) && dec(r) !== null ? <span className="bk-num text-[13px] text-[var(--bk-ink-2)]"><Money minor={r.priceMinor} decimals={dec(r)} symbol={r.asset} full /> per call</span> : undefined)
  return (
    <BankPage title="Agent payments" flush>
      <p className="px-4 pb-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Let AI agents pay for services from an account, within limits you set. A permission says where an agent may pay, in what currency, and until when.</p>
      <div className="px-4 pb-2"><Segmented label="Agent payments" value={tab} onChange={setTab} options={[{ id: 'mandates', label: 'Permissions' }, { id: 'resources', label: 'My resources' }, { id: 'directory', label: 'Directory' }]} /></div>

      {tab === 'mandates' && (
        <Section>
          <QueryState query={mandates} rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="agent" title="No agent permissions yet" body="A permission lets an agent spend from one of your accounts, only where and how you allow. Agents can ask for one from their own side." />}>
            {(l) => <>{l.map((m) => {
              const a = acct(m.accountId); const p = statusPill(m.status)
              return <RuleRow key={m.id} onClick={() => setSelM(m)} leading={<Avatar icon="agent" />} title={scopeWord(m)} trailing={<>{p && <span className="mr-1"><StatusPill status={p.status} label={p.label} /></span>}<Icon name="chevron" size={18} className="shrink-0 mr-4 text-[var(--bk-ink-3)]" /></>}>From {a ? accountName(a) : 'your account'}{m.expiresAt ? ` · Expires ${shortDate(m.expiresAt)}` : ''}</RuleRow>
            })}</>}
          </QueryState>
        </Section>
      )}
      {tab === 'resources' && (
        <Section>
          <QueryState query={resources} rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="code" title="Nothing priced yet" body="A resource is something you charge agents to use, like an API. Agents pay per call and the money lands in your account." />}>
            {(l) => <>{l.map((r) => <ListRow key={r.id} onClick={() => setSelR(r)} leading={<Avatar text={r.title} />} title={r.title} meta={`${r.asset} on ${chainName(r.chain)}`} trailing={<>{priceText(r)}{r.status !== 'active' && <StatusPill status="paused" label="Off" />}</>} />)}</>}
          </QueryState>
        </Section>
      )}
      {tab === 'directory' && (
        <Section>
          <QueryState query={directory} rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="search" title="Nothing listed yet" body="Services that accept agent payments show up here once their owners list them." />}>
            {(l) => <>{l.map((r) => <ListRow key={r.id} leading={<Avatar text={r.title} />} title={r.title} meta={r.description || `${r.asset} on ${chainName(r.chain)}`} trailing={priceText(r)} />)}</>}
          </QueryState>
        </Section>
      )}

      {selM && !revoking && (
        <Sheet title="Agent permission" onClose={() => setSelM(null)}>
          <p className="text-[13px] font-semibold text-[var(--bk-ink-2)] pb-1">What the agent can do</p>
          <ul className="text-[15px] leading-[22px] space-y-1.5 pb-3">
            <li>Spend from {acct(selM.accountId) ? accountName(acct(selM.accountId)!) : 'one of your accounts'}.</li>
            <li>{(selM.allowedHosts ?? []).length ? `Pay only these services: ${(selM.allowedHosts ?? []).join(', ')}.` : (selM.allowedPayees ?? []).length ? 'Pay any service, but only to the recipients below.' : 'Pay any service.'}</li>
            {(selM.allowedPayees ?? []).length > 0 && <li>Pay only these recipients: {(selM.allowedPayees ?? []).join(', ')}.</li>}
            <li>{(selM.allowedAssets ?? []).length ? `Pay in ${(selM.allowedAssets ?? []).join(', ')}.` : 'Pay in any currency.'}</li>
            <li>{selM.expiresAt ? `Stops working on ${shortDate(selM.expiresAt)}.` : 'Has no end date.'}</li>
          </ul>
          {statusPill(selM.status) && <Line label="Status" value={<StatusPill status={statusPill(selM.status)!.status} label={statusPill(selM.status)!.label} />} />}
          {selM.status === 'active' && <div className="pt-2"><Button variant="destructive" onClick={() => setRevoking(true)}>Revoke this permission</Button></div>}
        </Sheet>
      )}
      {selM && revoking && <ConfirmSheet title="Revoke this permission" destructive rows={[{ label: 'Spends from', value: acct(selM.accountId) ? accountName(acct(selM.accountId)!) : 'Your account' }, { label: 'Can pay', value: scopeWord(selM) }]} note="The agent can no longer spend. Payments already sent are not undone." confirmLabel="Revoke permission" pending={revoke.isPending} error={revoke.error} onConfirm={() => revoke.mutate(selM.id)} onClose={() => setRevoking(false)} editLabel="Keep" />}
      {selR && (
        <Sheet title={selR.title} onClose={() => setSelR(null)} dismissible={!toggle.isPending}>
          {selR.description && <p className="text-[15px] leading-[22px] pb-2">{selR.description}</p>}
          <Line label="Price" value={price(selR) ?? 'Not set'} />
          <Line label="Paid in" value={`${selR.asset} on ${chainName(selR.chain)}`} />
          <Line label="Status" value={selR.status === 'active' ? 'On' : 'Off'} />
          <div className="-mx-5"><CopyRow label="Address name" value={selR.slug} /></div>
          {toggle.isError && <ErrorBox error={toggle.error} />}
          <div className="pt-2"><Button block variant="secondary" loading={toggle.isPending} onClick={() => toggle.mutate({ id: selR.id, a: selR.status === 'active' ? 'disable' : 'enable' })}>{selR.status === 'active' ? 'Turn off' : 'Turn on'}</Button></div>
        </Sheet>
      )}
    </BankPage>
  )
}
