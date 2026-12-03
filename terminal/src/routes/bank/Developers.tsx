import { useState } from 'react'
import { bankMode } from '../../lib/bankAuth'
import { OpenInTelegram } from '../../components/bank/ui'
import { BankShell } from '../../components/bank/BankShell'
import { useMutation, useQuery } from '@tanstack/react-query'
import { bank } from '../../lib/bankApi'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { useOrgs } from '../../hooks/bank/useBankDomains'
import { BankPage, ErrorBox, Field, Input, Sheet } from '../../components/bank/BankUI'
import { humanizeKey } from '../../components/bank/humanError'
import { Avatar, Button, EmptyState, ErrorState, ListRow, Section, Segmented, SkeletonList } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'
import { accountMeta, accountName } from '../../components/bank/format'
import { CheckRow, CopyRow, PagePrimary, SecretRow, ToggleRow } from '../../components/bank/ui'

const obj = (v: unknown): Array<[string, string]> => Object.entries((v ?? {}) as Record<string, unknown>).filter(([, x]) => ['string', 'number', 'boolean'].includes(typeof x)).map(([k, x]) => [k, String(x)])
const secretKey = (k: string) => /secret|token|apikey|api_key|private|password/i.test(k)

/** No owner-scoped GET exists for the published address, so the last published `handle@domain` is remembered on this device. */
const ADDR_KEY = 'bank.payAddress'

/** Payment address (handle): publishing requires choosing which accounts to advertise. */
function PaymentAddress() {
  const accounts = useBankAccounts()
  const [handle, setHandle] = useState(''); const [inst, setInst] = useState(''); const [domain, setDomain] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [editing, setEditing] = useState(false); const [done, setDone] = useState(() => { try { return localStorage.getItem(ADDR_KEY) ?? '' } catch { return '' } })
  const [kyc, setKyc] = useState<'none' | 'basic' | 'full'>('basic')
  const [tr, setTr] = useState(false); const [sanc, setSanc] = useState(false); const [jur, setJur] = useState('')
  const jurList = jur.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean)
  const jurOk = jurList.every((j) => /^[A-Z]{2}$/.test(j))
  const ok = handle.trim().length >= 2 && !!inst.trim() && picked.length > 0 && jurOk
  const m = useMutation({ mutationFn: () => bank.setNetworkAddress({ handle: handle.trim(), institutionName: inst.trim(), ...(domain.trim() ? { domain: domain.trim() } : {}), accountIds: picked, compliance: { kycLevel: kyc, travelRuleSupported: tr, sanctionsScreened: sanc, jurisdictions: jurList } }), onSuccess: (res) => { const dom = (res as { document?: { institution?: { domain?: string } } }).document?.institution?.domain; const full = dom ? `${handle.trim()}@${dom}` : handle.trim(); setDone(full); try { localStorage.setItem(ADDR_KEY, full) } catch { /* private mode */ } setEditing(false); a11yToast.success('Payment address published') } })
  if (!editing) return (
    <Section title="Payment address">
      {done ? (
        <>
          <CopyRow label="Your payment address" value={done} />
          <div className="px-2"><Button variant="text" onClick={() => setEditing(true)}>Change address</Button></div>
        </>
      ) : <EmptyState icon="bank" title="No payment address yet" body="Pick a handle so other banks and apps can pay you, like pay@yourname." action={<Button variant="text" onClick={() => setEditing(true)}>Choose a handle</Button>} />}
    </Section>
  )
  return (
    <>
      <Section title="Payment address">
        <div className="px-4 space-y-4">
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">A name other banks and apps can use to pay you, like pay@yourname.</p>
          <Field label="Handle"><Input value={handle} maxLength={63} onChange={(e) => setHandle(e.target.value)} /></Field>
          <Field label="Institution name"><Input value={inst} maxLength={120} onChange={(e) => setInst(e.target.value)} /></Field>
          <Field label="Domain (optional)"><Input value={domain} placeholder="example.com" onChange={(e) => setDomain(e.target.value)} /></Field>
        </div>
      </Section>
      <Section title="Accounts to show">
        {accounts.isLoading && <SkeletonList rows={2} />}
        {accounts.isError && <ErrorState what="Couldn't load your accounts." error={accounts.error} onRetry={() => void accounts.refetch()} />}
        {accounts.isSuccess && (accounts.data ?? []).length === 0 && <EmptyState icon="bank" title="No accounts yet" body="Open an account first. You choose which ones can be paid through this address." />}
        {(accounts.data ?? []).map((a) => <CheckRow key={a.id} leading={<Avatar text={accountName(a)} />} title={accountName(a)} meta={accountMeta(a)} checked={picked.includes(a.id)} onChange={(v) => setPicked(v ? [...picked, a.id] : picked.filter((x) => x !== a.id))} />)}
      </Section>
      <Section title="Compliance">
        <div className="px-4 pb-3 space-y-2">
          <p className="text-[13px] font-medium text-[var(--bk-ink-2)]">Identity checks you require</p>
          <Segmented label="Identity checks" value={kyc} onChange={setKyc} options={[{ id: 'none', label: 'None' }, { id: 'basic', label: 'Basic' }, { id: 'full', label: 'Full' }]} />
        </div>
        <ToggleRow title="Travel rule" meta="Share sender details on larger payments" checked={tr} onChange={setTr} />
        <ToggleRow title="Sanctions screening" meta="Check payments against sanctions lists" checked={sanc} onChange={setSanc} />
        <div className="px-4 pt-3 space-y-2">
          <Field label="Countries you serve" hint="Two-letter codes, separated by commas. For example US, GB."><Input value={jur} onChange={(e) => setJur(e.target.value)} /></Field>
          {jurList.length > 0 && <div className="flex flex-wrap gap-1.5">{jurList.map((j) => <span key={j} className={`inline-flex h-7 items-center px-2.5 rounded-[var(--bk-r-pill)] text-[13px] font-medium ${/^[A-Z]{2}$/.test(j) ? 'bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)]' : 'bg-[var(--bk-fail-wash)] text-[var(--bk-fail)]'}`}>{j}</span>)}</div>}
          {!jurOk && <p className="text-[12px] leading-4 text-[var(--bk-fail)]">Use two-letter country codes.</p>}
        </div>
      </Section>
      {m.isError && <div className="px-4"><ErrorBox error={m.error} /></div>}
      <PagePrimary spec={{ text: 'Publish address', onClick: () => m.mutate(), enabled: ok, loading: m.isPending }} />
    </>
  )
}

/** Partner config / customers / usage for an org the viewer owns or administers (?orgId=). */
function Partner({ orgId }: { orgId: string }) {
  const cfg = useQuery({ queryKey: ['bank', 'platform-config', orgId], queryFn: async () => (await bank.platformConfig(orgId)).partner, retry: 0 })
  const cust = useQuery({ queryKey: ['bank', 'platform-customers', orgId], queryFn: async () => (await bank.platformCustomers(orgId)).customers, retry: 0 })
  const usage = useQuery({ queryKey: ['bank', 'platform-usage', orgId], queryFn: async () => (await bank.platformUsage(orgId)).usage, retry: 0 })
  if (cfg.isLoading) return <SkeletonList rows={3} />
  if (cfg.isError) return <EmptyState icon="code" title="Platform features are off for this organization" body="Partner embed, customers and usage show up here once platform access is switched on for it." />
  return (
    <>
      <Section title="Partner embed">
        {obj(cfg.data).length === 0 && <EmptyState icon="code" title="Nothing set up yet" body="Your partner settings appear here once they exist." />}
        {obj(cfg.data).map(([k, v]) => secretKey(k) ? <SecretRow key={k} label={humanizeKey(k)} value={v} /> : <CopyRow key={k} label={humanizeKey(k)} value={v} mono={v.length > 16} />)}
      </Section>
      <Section title="Customers">
        {cust.isLoading && <SkeletonList rows={2} />}
        {cust.isError && <ErrorState what="Couldn't load customers." error={cust.error} onRetry={() => void cust.refetch()} />}
        {cust.isSuccess && (cust.data ?? []).length === 0 && <EmptyState icon="people" title="No customers yet" body="People you onboard through the API appear here." />}
        {(cust.data ?? []).map((c, i) => { const r = c as Record<string, unknown>; const n = String(r.displayName ?? r.externalRef ?? r.id ?? 'Customer'); return <ListRow key={i} leading={<Avatar text={n} />} title={n} /> })}
      </Section>
      <Section title="Usage, last 30 days">
        {usage.isLoading && <SkeletonList rows={2} />}
        {usage.isError && <ErrorState what="Couldn't load usage." error={usage.error} onRetry={() => void usage.refetch()} />}
        {usage.isSuccess && obj(usage.data).length === 0 && <p className="px-4 text-[13px] text-[var(--bk-ink-2)]">No usage yet.</p>}
        {obj(usage.data).map(([k, v]) => <div key={k} className="flex justify-between gap-4 px-4 py-2.5 text-[15px]"><span className="text-[var(--bk-ink-2)]">{humanizeKey(k)}</span><span className="bk-num font-medium">{v}</span></div>)}
      </Section>
      <p className="px-4 pt-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Fees, webhooks and adding customers need your organization API key, so they cannot be changed from the Telegram app.</p>
    </>
  )
}

/** API keys, webhook secrets and partner config are never shown to a browser session. */
export function Developers() {
  if (bankMode() === 'web') return <BankShell title="Developers"><OpenInTelegram what="Developer tools" /></BankShell>
  return <DevelopersInner />
}

function DevelopersInner() {
  const orgs = useOrgs()
  const admin = (orgs.data?.orgs ?? []).filter((o) => o.role === 'owner' || o.role === 'admin')
  const [sel, setSel] = useState('')
  const [pick, setPick] = useState(false)
  const orgId = sel || admin[0]?.id || ''
  const org = admin.find((o) => o.id === orgId)
  return (
    <BankPage title="Developers" flush>
      <PaymentAddress />
      {orgs.isError && <ErrorState what="Couldn't load your businesses." error={orgs.error} onRetry={() => void orgs.refetch()} />}
      <Section title="API keys">
        {orgs.isSuccess && admin.length === 0 ? (
          <EmptyState icon="code" title="API keys are for business owners" body="Owners and admins of a business can use the API. Create or join one under Business." />
        ) : (
          <>
            <p className="px-4 pb-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Keys are created and revoked through the API, not in this app.</p>
            <a href="https://api.suwappu.bot/docs" target="_blank" rel="noopener noreferrer" className="bk-focus inline-flex min-h-[44px] items-center px-4 text-[15px] font-semibold text-[var(--bk-accent)]">Open API docs</a>
          </>
        )}
      </Section>
      {orgId && (
        <>
          {admin.length > 1 && <Section title="Business"><ListRow onClick={() => setPick(true)} leading={<Avatar text={org?.name ?? '?'} />} title={org?.name ?? 'Choose'} meta="Tap to switch" chevron /></Section>}
          <div className="mt-8"><Partner orgId={orgId} /></div>
        </>
      )}
      {pick && <Sheet title="Choose a business" onClose={() => setPick(false)}><div className="-mx-5 pb-2">{admin.map((o) => <CheckRow key={o.id} title={o.name} checked={o.id === orgId} onChange={() => { setSel(o.id); setPick(false) }} />)}</div></Sheet>}
    </BankPage>
  )
}
