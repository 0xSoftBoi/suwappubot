import { useEffect, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { QRCodeSVG } from '../../lib/QRCodeSVG'
import { bank, BankApiError, transferIdOf, currencyDecimals, formatMinor, parseToMinor, type BankAccount, type ExternalAccount, type PayoutRequest, type RoutedQuotes } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { useExternalAccounts, useKyc, useProviders, useRails, useRampTransfers, useVirtualAccounts } from '../../hooks/bank/useBankDomains'
import { useIdempotencyKey } from '../../hooks/bank/useIdempotencyKey'
import { useTransferPoll, isTerminalTransfer } from '../../hooks/bank/useTransferPoll'
import { BankShell } from '../../components/bank/BankShell'
import { ConfirmSheet } from '../../components/bank/ConfirmSheet'
import { TransferTracker } from '../../components/bank/TransferTracker'
import { humanError, humanizeKey } from '../../components/bank/humanError'
import {
  AmountDisplay, AmountInput, Avatar, Button, EmptyState, ErrorState, Field, Icon, ListRow, ResultView, Section, Segmented, SkeletonList, Sheet, StatusPill, StickyAction,
  chainName, dateGroup, inputClass, moneyState, rowTime, useMainButton, type IconName,
} from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'
import { isEmailLike } from '../../lib/bankValidate'

type Mode = 'add' | 'out'
type View = 'main' | 'kyc' | 'banks' | 'rails' | 'qr'
const TITLES: Record<View, string> = { main: '', kyc: 'Identity verification', banks: 'Linked banks', rails: 'Supported currencies', qr: 'Pay a QR code' }
const CURRENCIES: Array<{ id: 'usd' | 'eur' | 'mxn' | 'brl' | 'cop' | 'gbp'; name: string }> = [
  { id: 'usd', name: 'US dollar' }, { id: 'eur', name: 'Euro' }, { id: 'mxn', name: 'Mexican peso' }, { id: 'brl', name: 'Brazilian real' }, { id: 'cop', name: 'Colombian peso' }, { id: 'gbp', name: 'British pound' },
]
const currencyName = (c: string) => CURRENCIES.find((x) => x.id === c.toLowerCase())?.name ?? c.toUpperCase()
const providerName = (p: string) => p.charAt(0).toUpperCase() + p.slice(1)
const railName = (r: string) => r.toUpperCase()
const copy = (t: string, what = 'Copied') => navigator.clipboard.writeText(t).then(() => a11yToast.success(what), () => a11yToast.error('Could not copy'))
const bankTail = (e: ExternalAccount) => {
  const d = e.details as Record<string, unknown> | null | undefined
  const l = d && typeof d.last4 === 'string' ? d.last4 : null
  return l ? ` ····${l}` : ''
}
const bankTitle = (e: ExternalAccount) => e.label || `${railName(e.rail)} bank account`

/** Provider-not-configured is a normal state, not an error. */
function NotAvailable({ title = 'Not available yet', body, onReceive }: { title?: string; body: string; onReceive?: () => void }) {
  return (
    <EmptyState
      icon="bank"
      title={title}
      body={body}
      action={onReceive ? <Button variant="text" onClick={onReceive}>Receive crypto instead</Button> : undefined}
    />
  )
}

/** Account chip row that opens a picker sheet (no native select). */
function AccountPicker({ accounts, value, onChange, label }: { accounts: BankAccount[]; value: string; onChange: (id: string) => void; label: string }) {
  const [open, setOpen] = useState(false)
  const sel = accounts.find((a) => a.id === value)
  return (
    <>
      <ListRow
        onClick={() => setOpen(true)}
        leading={<Avatar icon="bank" />}
        title={sel ? sel.label || `${sel.asset} account` : 'Choose an account'}
        meta={sel ? `${sel.asset} on ${chainName(sel.chain)}` : label}
        trailing={sel ? <AmountDisplay minor={sel.balanceMinor} decimals={sel.decimals} asset={sel.asset} /> : undefined}
        chevron
      />
      {open && (
        <Sheet title={label} onClose={() => setOpen(false)}>
          <div className="-mx-4">
            {accounts.map((a) => (
              <ListRow
                key={a.id}
                onClick={() => { onChange(a.id); setOpen(false) }}
                leading={<Avatar icon="bank" />}
                title={a.label || `${a.asset} account`}
                meta={`${a.asset} on ${chainName(a.chain)}`}
                trailing={<AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} />}
              />
            ))}
          </div>
        </Sheet>
      )}
    </>
  )
}

function Kyc({ onBack }: { onBack: () => void }) {
  const [provider, setProvider] = useState<'bridge' | 'due'>('bridge')
  const providers = useProviders()
  const kyc = useKyc(provider)
  const qc = useQueryClient()
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [type, setType] = useState<'individual' | 'business'>('individual')
  const start = useMutation({ mutationFn: () => bank.startKyc({ provider, email: email.trim(), fullName: name.trim(), type }), onSuccess: () => void qc.invalidateQueries({ queryKey: ['bank', 'kyc'] }) })
  const customer = kyc.data ?? start.data?.customer
  const link = customer?.kycLink
  const tos = customer?.tosLink
  const off = providers.data && !providers.data.find((p) => p.id === provider)?.configured
  const hardError = kyc.isError && !(kyc.error instanceof BankApiError && kyc.error.status < 500)
  const ready = !!name.trim() && isEmailLike(email) && !start.isPending
  const native = useMainButton(!off && !customer && !kyc.isLoading && !hardError ? { text: start.isPending ? 'Starting' : 'Start verification', enabled: ready, loading: start.isPending, onClick: () => start.mutate() } : null)
  return (
    <div>
      <div className="px-4"><Segmented label="Bank partner" options={[{ id: 'bridge' as const, label: 'Bridge' }, { id: 'due' as const, label: 'Due' }]} value={provider} onChange={setProvider} /></div>
      {off ? (
        <NotAvailable body={`${providerName(provider)} bank transfers aren't switched on yet. Nothing is wrong with your account. Try the other partner, or check back soon.`} />
      ) : kyc.isLoading ? (
        <SkeletonList rows={2} />
      ) : hardError ? (
        <ErrorState what="Couldn't check your verification." error={kyc.error} onRetry={() => void kyc.refetch()} />
      ) : customer ? (
        <div className="mt-6">
          <ListRow
            leading={<Avatar icon={moneyState(customer.kycStatus) === 'done' ? 'check' : 'user'} />}
            title={moneyState(customer.kycStatus) === 'done' ? 'Identity verified' : 'Verification in progress'}
            meta={`With ${providerName(provider)}`}
            trailing={<StatusPill status={customer.kycStatus} />}
          />
          {tos && <ListRow onClick={() => window.open(tos, '_blank', 'noreferrer')} leading={<Avatar icon="invoice" />} title="Accept terms of service" meta="Opens in your browser" chevron />}
          {link && <ListRow onClick={() => window.open(link, '_blank', 'noreferrer')} leading={<Avatar icon="user" />} title="Continue identity verification" meta="Opens in your browser" chevron />}
          <div className="px-4 mt-3"><Button variant="secondary" block onClick={() => void kyc.refetch()}>Refresh status</Button></div>
        </div>
      ) : (
        <div className="mt-6 space-y-4">
          <div className="px-4">
            <p className="text-[17px] leading-6 font-semibold">Verify your identity</p>
            <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Our bank partner needs this before it can give you bank details. It takes about 3 minutes.</p>
          </div>
          <Field label="Full legal name"><input className={inputClass} value={name} autoComplete="name" onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Email"><input className={inputClass} type="email" value={email} autoComplete="email" onChange={(e) => setEmail(e.target.value)} /></Field>
          <div className="px-4"><Segmented label="Account type" options={[{ id: 'individual' as const, label: 'Individual' }, { id: 'business' as const, label: 'Business' }]} value={type} onChange={setType} /></div>
          {start.isError && <ErrorState what="Couldn't start verification." error={start.error} />}
          {!native && <div className="px-4"><Button block loading={start.isPending} disabled={!ready} onClick={() => start.mutate()}>Start verification</Button></div>}
        </div>
      )}
      <div className="px-2 mt-4"><Button variant="text" onClick={onBack}>Back to bank transfers</Button></div>
    </div>
  )
}

const validAba = (v: string) => /^\d{9}$/.test(v) && (3 * (+v[0]! + +v[3]! + +v[6]!) + 7 * (+v[1]! + +v[4]! + +v[7]!) + (+v[2]! + +v[5]! + +v[8]!)) % 10 === 0
const validIban = (v: string) => {
  const s = v.toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false
  const r = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55))
  return BigInt(r) % 97n === 1n
}
const validClabe = (v: string) => /^\d{18}$/.test(v) && (10 - (Array.from(v.slice(0, 17)).reduce((a, d, i) => a + ((+d * [3, 7, 1][i % 3]!) % 10), 0) % 10)) % 10 === +v[17]!

function Banks() {
  const ext = useExternalAccounts()
  const providers = useProviders()
  const qc = useQueryClient()
  const [type, setType] = useState<'us' | 'iban' | 'clabe'>('us')
  const [owner, setOwner] = useState('')
  const [f1, setF1] = useState('')
  const [f2, setF2] = useState('')
  const [country, setCountry] = useState('')
  const [bic, setBic] = useState('')
  const [label, setLabel] = useState('')
  const n1 = f1.replace(/[\s-]/g, '')
  const err: string | null = type === 'us'
    ? (!/^\d{4,17}$/.test(n1) ? 'Account number is 4 to 17 digits.' : !validAba(f2) ? 'Routing number must be a valid 9-digit ABA number.' : null)
    : type === 'iban'
      ? (!validIban(n1) ? 'That IBAN does not look valid.' : !/^[A-Za-z]{3}$/.test(country) ? 'Country is the 3-letter code, e.g. DEU.' : !/^[A-Za-z]{4}[A-Za-z]{2}[A-Za-z0-9]{2}([A-Za-z0-9]{3})?$/.test(bic.trim()) ? 'BIC is 8 or 11 characters.' : null)
      : (!validClabe(n1) ? 'CLABE is 18 digits with a valid check digit.' : null)
  const account: Record<string, string> = type === 'us' ? { account_number: n1, routing_number: f2.trim() } : type === 'iban' ? { account_number: n1.toUpperCase(), country: country.toUpperCase(), bic: bic.trim().toUpperCase() } : { account_number: n1 }
  const add = useMutation({ mutationFn: () => bank.addExternalAccount({ provider: 'bridge', accountType: type, ownerName: owner.trim(), label: label.trim() || undefined, account }), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'external-accounts'] }); a11yToast.success('Bank account added'); setF1(''); setF2(''); setBic(''); setCountry('') } })
  const off = providers.data && !providers.data.find((p) => p.id === 'bridge')?.configured
  const ready = !!owner.trim() && !err && !add.isPending
  return (
    <div>
      <Section title="Your banks">
        {ext.isLoading ? <SkeletonList rows={2} /> : ext.isError ? <ErrorState what="Couldn't load your banks." error={ext.error} onRetry={() => void ext.refetch()} />
          : (ext.data ?? []).length === 0 ? <EmptyState icon="bank" title="No banks linked yet" body="Add a bank account below to cash out to it." />
            : (ext.data ?? []).map((e) => <ListRow key={e.id} leading={<Avatar icon="bank" />} title={`${bankTitle(e)}${bankTail(e)}`} meta={`${railName(e.rail)} · ${e.currency.toUpperCase()}`} />)}
      </Section>
      <Section title="Add a bank account">
        {off ? (
          <NotAvailable body="Linking a bank isn't available yet. We're still setting up our bank partner." />
        ) : (
          <div className="space-y-4 pt-1">
            <div className="px-4"><Segmented label="Account type" options={[{ id: 'us' as const, label: 'US' }, { id: 'iban' as const, label: 'IBAN' }, { id: 'clabe' as const, label: 'Mexico' }]} value={type} onChange={setType} /></div>
            <Field label="Account holder name"><input className={inputClass} value={owner} autoComplete="name" onChange={(e) => setOwner(e.target.value)} /></Field>
            <Field label={type === 'us' ? 'Account number' : type === 'iban' ? 'IBAN (SEPA)' : 'CLABE (SPEI)'} error={f1 && err && type !== 'us' ? err : f1 && type === 'us' && !/^\d{4,17}$/.test(n1) ? err : null}>
              <input className={`${inputClass} bk-mono`} value={f1} inputMode={type === 'iban' ? 'text' : 'numeric'} autoComplete="off" onChange={(e) => setF1(e.target.value)} />
            </Field>
            {type === 'us' && <Field label="Routing number (ACH)" error={f2 && err ? err : null}><input className={`${inputClass} bk-mono`} value={f2} inputMode="numeric" maxLength={9} onChange={(e) => setF2(e.target.value.replace(/\D/g, ''))} /></Field>}
            {type === 'iban' && (
              <div className="grid grid-cols-2 gap-3">
                <Field label="BIC / SWIFT"><input className={`${inputClass} bk-mono`} value={bic} maxLength={11} onChange={(e) => setBic(e.target.value)} /></Field>
                <Field label="Country (3 letters)"><input className={`${inputClass} bk-mono`} value={country} maxLength={3} onChange={(e) => setCountry(e.target.value)} /></Field>
              </div>
            )}
            <Field label="Label (optional)"><input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} /></Field>
            {add.isError && <p role="alert" className="px-4 text-[13px] leading-[18px] text-[var(--bk-fail)]">{humanError(add.error)}</p>}
            <div className="px-4"><Button block loading={add.isPending} disabled={!ready} onClick={() => add.mutate()}>Save bank account</Button></div>
          </div>
        )}
      </Section>
    </div>
  )
}

const ACRONYMS = new Set(['iban', 'bic', 'aba', 'swift', 'ach', 'sepa', 'clabe', 'pix'])
const fieldLabel = (k: string) => humanizeKey(k).split(' ').map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w)).join(' ')
/** Snake_case codes from the bank partner (ach_push) read as words. */
const fieldValue = (v: string) => (/^[a-z]+(_[a-z]+)+$/.test(v) ? humanizeKey(v).split(' ').map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w)).join(' ') : v)
const shorten = (t: string, n = 20) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)

function CopyRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 pl-4 pr-2 min-h-[60px] border-b border-[var(--bk-line)] last:border-b-0">
      <div className="flex-1 min-w-0 py-2.5">
        <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{label}</p>
        <p className="bk-mono text-[15px] leading-5 break-all">{value}</p>
      </div>
      <button type="button" aria-label={`Copy ${label.toLowerCase()}`} onClick={() => void copy(value, `${label} copied`)} className="bk-focus bk-press grid place-items-center w-11 h-11 rounded-[12px] text-[var(--bk-ink-2)]"><Icon name="copy" size={20} /></button>
    </div>
  )
}

function AddMoney({ go }: { go: (v: View) => void }) {
  const nav = useNavigate()
  const accounts = useBankAccounts()
  const va = useVirtualAccounts()
  const providers = useProviders()
  const kyc = useKyc('bridge')
  const qc = useQueryClient()
  const [pick, setPick] = useState('')
  const [cur, setCur] = useState<(typeof CURRENCIES)[number]['id']>('usd')
  const accountId = pick || accounts.data?.[0]?.id || ''
  const create = useMutation({ mutationFn: () => bank.createVirtualAccount({ provider: 'bridge', accountId, sourceCurrency: cur }), onSuccess: () => void qc.invalidateQueries({ queryKey: ['bank', 'virtual-accounts'] }) })
  const off = providers.data && !providers.data.find((p) => p.id === 'bridge')?.configured
  const needsKyc = !off && !kyc.isLoading && (!kyc.data || moneyState(kyc.data.kycStatus) !== 'done')
  const acctLabel = (id: string) => { const a = accounts.data?.find((x) => x.id === id); return a ? a.label || `${a.asset} account` : 'your account' }
  if (providers.isLoading || va.isLoading) return <SkeletonList rows={3} />
  if (off) return <NotAvailable title="Bank deposits aren't available yet" body="We're still setting up our bank partner, so there are no bank details to give you. You can add money from crypto in the meantime." onReceive={() => nav('/bank/receive')} />
  return (
    <div>
      {needsKyc && (
        <button type="button" onClick={() => go('kyc')} className="bk-focus bk-press mx-4 mb-6 flex w-[calc(100%-2rem)] items-center gap-3 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] px-4 py-3 text-left min-h-[60px]">
          <Icon name="user" size={20} className="shrink-0 text-[var(--bk-pending)]" />
          <span className="flex-1 min-w-0"><span className="block text-[15px] leading-5 font-semibold">Verify your identity</span><span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Needed to get bank details. Takes about 3 minutes.</span></span>
          <Icon name="chevron" size={18} className="shrink-0 text-[var(--bk-ink-3)]" />
        </button>
      )}
      {va.isError ? (
        <ErrorState what="Couldn't load your bank details." error={va.error} onRetry={() => void va.refetch()} />
      ) : (va.data ?? []).length === 0 ? (
        <EmptyState icon="addMoney" title="No bank details yet" body="Get an account number and routing details. A transfer to them lands in your Suwappu account." />
      ) : (
        (va.data ?? []).map((v) => {
          const rows = v.instructions ? Object.entries(v.instructions).filter(([, x]) => typeof x === 'string' || typeof x === 'number') : []
          return (
            <Section key={v.id} title={`${currencyName(v.sourceCurrency)} bank details`} action={<StatusPill status={v.status} />}>
              {rows.map(([k, x]) => <CopyRow key={k} label={fieldLabel(k)} value={fieldValue(String(x))} />)}
              <p className="px-4 pt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Transfers to these details arrive in {acctLabel(v.destAccountId)}.</p>
            </Section>
          )
        })
      )}
      <Section title={(va.data ?? []).length ? 'Add another currency' : 'Get bank details'}>
        <div className="pt-1 space-y-4">
          <div>
            <p className="px-4 mb-1.5 text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">Deposit into</p>
            <AccountPicker accounts={accounts.data ?? []} value={accountId} onChange={setPick} label="Deposit into" />
          </div>
          <div className="px-4">
            <p className="mb-1.5 text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">Bank currency</p>
            <div role="radiogroup" aria-label="Bank currency" className="grid grid-cols-3 gap-2">
              {CURRENCIES.map((c) => (
                <button key={c.id} type="button" role="radio" aria-checked={c.id === cur} onClick={() => setCur(c.id)} className={`bk-focus bk-press h-11 rounded-[12px] border text-[13px] font-semibold ${c.id === cur ? 'border-[var(--bk-accent)] bg-[var(--bk-accent-wash)] text-[var(--bk-ink)]' : 'border-[var(--bk-line-strong)] bg-[var(--bk-sunk)] text-[var(--bk-ink-2)]'}`}>{c.id.toUpperCase()}</button>
              ))}
            </div>
            <p className="mt-1.5 text-[12px] leading-4 text-[var(--bk-ink-2)]">{currencyName(cur)} bank details</p>
          </div>
          {create.isError && <ErrorState what="Couldn't create bank details." error={create.error} />}
          <div className="px-4"><Button block loading={create.isPending} disabled={!accountId} onClick={() => create.mutate()}>Create bank details</Button></div>
        </div>
      </Section>
      <div className="px-2 mt-2"><Button variant="text" onClick={() => nav('/bank/receive')}>Receive crypto instead</Button></div>
    </div>
  )
}

const STAGE: Record<string, string> = { funded: 'Funds sent to the bank partner.', awaiting_funding: 'Waiting for your funds to reach the bank partner.' }

function CashOutResult({ tid, stage, status, bankName, send, onDone }: { tid: string | null; stage?: string; status: string; bankName: string; send: ReactNode; onDone: () => void }) {
  const poll = useTransferPoll(tid).data?.status
  const failed = poll === 'failed' || poll === 'reversed' || stage === 'failed' || (!tid && moneyState(status) === 'failed')
  const outcome = failed ? 'failed' : tid && isTerminalTransfer(poll) ? 'done' : !tid && moneyState(status) === 'done' ? 'done' : 'pending'
  const sentence = failed ? "This didn't go through. Check your balance before trying again." : outcome === 'done' ? `Sent to ${bankName}.` : `On its way to ${bankName}. You can close this and it keeps going.`
  return (
    <ResultView
      outcome={outcome}
      amount={send}
      sentence={sentence}
      tracker={tid ? <TransferTracker transferId={tid} onDone={onDone} bare /> : <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{STAGE[stage ?? ''] ?? ''}</p>}
      onDone={onDone}
    />
  )
}

function CashOut({ go, onResult }: { go: (v: View) => void; onResult: (shown: boolean) => void }) {
  const nav = useNavigate()
  const accounts = useBankAccounts()
  const assets = useBankAssets()
  const ext = useExternalAccounts()
  const providers = useProviders()
  const transfers = useRampTransfers()
  const qc = useQueryClient()
  const [pickFrom, setFrom] = useState('')
  const [dest, setDest] = useState('')
  const [amount, setAmount] = useState('')
  const [open, setOpen] = useState(false)
  const [pickOpen, setPickOpen] = useState(false)
  const from = pickFrom || accounts.data?.[0]?.id || ''
  const a = accounts.data?.find((x) => x.id === from)
  const e = ext.data?.find((x) => x.id === dest)
  const minor = a?.decimals != null ? parseToMinor(amount, a.decimals) : null
  const key = useIdempotencyKey(JSON.stringify(['offramp', from, dest, a?.asset, minor]))
  const quote = useMutation({
    mutationFn: () => bank.rampQuote({ direction: 'offramp', rail: (e as NonNullable<typeof e>).rail, asset: (a as NonNullable<typeof a>).asset, amountMinor: minor as string, externalAccountId: dest }),
    onSuccess: (r) => { if (r.routed.best && e && r.routed.best.provider === e.provider) setOpen(true) },
  })
  const goOut = useMutation({
    mutationFn: () => bank.offramp({ provider: e?.provider, fromAccountId: from, externalAccountId: dest, amountMinor: minor as string, minReceiveMinor: best?.receiveAmountMinor }, key.current()),
    onSuccess: () => { key.reset(); void qc.invalidateQueries({ queryKey: ['bank'] }) },
    onError: (er) => key.settle(er),
  })
  const routed: RoutedQuotes | undefined = quote.data?.routed
  // The quote shown must be the one the executing provider (the destination's) gave; otherwise block rather than show another provider's terms.
  const best = routed?.best && e && routed.best.provider === e.provider ? routed.best : undefined
  const mismatch = !!routed?.best && !!e && routed.best.provider !== e.provider
  const done = () => { key.reset(); setOpen(false); goOut.reset(); quote.reset(); setAmount('') }
  const tid = goOut.data ? transferIdOf.offramp(goOut.data) : null
  const ready = !!a && !!e && !!minor && !quote.isPending
  const off = providers.data && !providers.data.some((p) => p.configured)
  const showResult = !!goOut.data && !!best && !!a && !!e
  useEffect(() => { onResult(showResult); return () => onResult(false) }, [showResult, onResult])
  const native = useMainButton(!showResult && !off && (ext.data?.length ?? 0) > 0 ? { text: 'Review', enabled: ready && !open, loading: quote.isPending, onClick: () => quote.mutate() } : null)
  const decOf = (cur: string, hint?: number) => hint ?? currencyDecimals(cur, assets.data)
  const recvText = best ? `${formatMinor(best.receiveAmountMinor, decOf(best.destCurrency, best.decimals))} ${best.destCurrency}` : ''
  const feeText = best ? (best.feeMinor && a ? `${formatMinor(best.feeMinor, a.decimals)} ${a.asset}` : 'Included in rate') : ''
  const arrives = best ? (best.etaSeconds ? `About ${Math.max(1, Math.round(best.etaSeconds / 60))} min` : 'No estimate from the bank partner') : ''
  if (providers.isLoading || accounts.isLoading || ext.isLoading) return <SkeletonList rows={4} />
  if (off) return <NotAvailable title="Cash out isn't available yet" body="We're still setting up our bank partner. Your money stays in your Suwappu account, and you can still send it to anyone on Telegram." />
  if (showResult) {
    return (
      <CashOutResult
        tid={tid}
        stage={goOut.data?.stage}
        status={goOut.data?.rampTransfer.status ?? ''}
        bankName={bankTitle(e)}
        send={<AmountDisplay size="lg" minor={best.sendAmountMinor} decimals={a.decimals} asset={a.asset} />}
        onDone={done}
      />
    )
  }
  return (
    <div>
      {accounts.isError ? (
        <ErrorState what="Couldn't load your accounts." error={accounts.error} onRetry={() => void accounts.refetch()} />
      ) : (accounts.data ?? []).length === 0 ? (
        <EmptyState icon="cashOut" title="No account to cash out from" body="Open an account on the home screen first." />
      ) : (
        <>
          <AmountInput
            value={amount}
            onChange={(v) => { setAmount(v); quote.reset() }}
            asset={a?.asset ?? 'USDC'}
            decimals={a?.decimals ?? 6}
            availableMinor={a?.balanceMinor}
            account={{ label: shorten(a?.label || `${a?.asset ?? ''} account`), onPick: () => setPickOpen(true) }}
          />
          {pickOpen && (
            <Sheet title="Cash out from" onClose={() => setPickOpen(false)}>
              <div className="-mx-4">
                {(accounts.data ?? []).map((x) => (
                  <ListRow key={x.id} onClick={() => { setFrom(x.id); quote.reset(); setPickOpen(false) }} leading={<Avatar icon="bank" />} title={x.label || `${x.asset} account`} meta={`${x.asset} on ${chainName(x.chain)}`} trailing={<AmountDisplay minor={x.balanceMinor} decimals={x.decimals} asset={x.asset} />} />
                ))}
              </div>
            </Sheet>
          )}
          <Section title="To">
            {ext.isError ? (
              <ErrorState what="Couldn't load your banks." error={ext.error} onRetry={() => void ext.refetch()} />
            ) : (ext.data ?? []).length === 0 ? (
              <EmptyState icon="bank" title="Add a bank to cash out" body="Cash out sends money from your account to a bank account in your name." action={<Button variant="text" onClick={() => go('banks')}>Add a bank</Button>} />
            ) : (
              (ext.data ?? []).map((x) => (
                <ListRow
                  key={x.id}
                  onClick={() => { setDest(x.id); quote.reset() }}
                  leading={<Avatar icon="bank" />}
                  title={`${bankTitle(x)}${bankTail(x)}`}
                  meta={`${railName(x.rail)} · ${x.currency.toUpperCase()}`}
                  trailing={x.id === dest ? <Icon name="check" size={20} className="text-[var(--bk-accent)]" /> : undefined}
                />
              ))
            )}
          </Section>
          {quote.isError && <ErrorState what="Couldn't get a quote." error={quote.error} onRetry={() => quote.mutate()} />}
          {mismatch && <p role="alert" className="px-4 mt-3 text-[13px] leading-[18px] text-[var(--bk-fail)]">This bank is served by {providerName(e?.provider ?? 'another partner')}, which didn't give a quote for this amount. Try a different amount or bank.</p>}
          {!native && (ext.data?.length ?? 0) > 0 && <StickyAction><Button block disabled={!ready} loading={quote.isPending} onClick={() => quote.mutate()}>Review</Button></StickyAction>}
        </>
      )}
      {open && best && a && e && (
        <ConfirmSheet
          title="Review cash out"
          lead="You send"
          amount={<AmountDisplay size="lg" minor={best.sendAmountMinor} decimals={a.decimals} asset={a.asset} />}
          rows={[
            { label: 'They get', value: recvText },
            { label: 'Fee', value: feeText },
            { label: 'Rate', value: best.rate },
            { label: 'To', value: `${bankTitle(e)}${bankTail(e)}` },
            { label: 'Arrives', value: arrives },
            { label: 'Via', value: providerName(best.provider) },
          ]}
          warning={best.indicative ? 'This rate is a guide. The final rate is set when your bank partner processes it.' : undefined}
          confirmLabel={`Cash out ${formatMinor(best.sendAmountMinor, a.decimals, { maxFrac: 2 })} ${a.asset}`}
          pending={goOut.isPending}
          error={goOut.error}
          onConfirm={() => goOut.mutate()}
          onClose={() => setOpen(false)}
        />
      )}
      <Section title="Bank transfers">
        {transfers.isLoading ? <SkeletonList rows={2} /> : transfers.isError ? <ErrorState what="Couldn't load your bank transfers." error={transfers.error} onRetry={() => void transfers.refetch()} />
          : (transfers.data ?? []).length === 0 ? <EmptyState icon="inbox" title="No bank transfers yet" body="Money you cash out or deposit by bank shows up here." action={<Button variant="text" onClick={() => nav('/bank/activity')}>See all activity</Button>} />
            : (transfers.data ?? []).map((t) => {
              const dec = assets.data?.find((x) => x.symbol === t.sourceCurrency)?.decimals
              const out = t.direction === 'offramp'
              return (
                <ListRow
                  key={t.id}
                  leading={<Avatar icon={out ? 'cashOut' : 'addMoney'} />}
                  title={out ? 'Cash out' : 'Bank deposit'}
                  meta={`${dateGroup(t.createdAt)} · ${rowTime(t.createdAt)}`}
                  trailing={<>{t.amountMinor && dec != null ? <AmountDisplay minor={t.amountMinor} decimals={dec} asset={t.sourceCurrency} direction={out ? 'out' : 'in'} state={moneyState(t.status)} /> : null}<StatusPill status={t.status} /></>}
                />
              )
            })}
      </Section>
    </div>
  )
}

function RailsView() {
  const rails = useRails()
  const providers = useProviders()
  const sorted = [...(rails.data ?? [])].sort((x, y) => Number(y.sourceProviders.length + y.destinationProviders.length > 0) - Number(x.sourceProviders.length + x.destinationProviders.length > 0))
  return (
    <div>
      <Section title="Where you can send and receive">
        {rails.isLoading ? <SkeletonList rows={3} /> : rails.isError ? <ErrorState what="Couldn't load supported currencies." error={rails.error} onRetry={() => void rails.refetch()} />
          : sorted.length === 0 ? <EmptyState icon="bank" title="Nothing listed yet" body="Supported currencies and bank networks will appear here once a bank partner is on." />
            : sorted.map((r) => {
              const live = r.sourceProviders.length + r.destinationProviders.length > 0
              return <ListRow key={`${r.rail}-${r.currency ?? ''}`} leading={<Avatar icon="bank" />} title={<span className={live ? '' : 'text-[var(--bk-ink-2)]'}>{railName(r.rail)}</span>} meta={`${r.currency ? currencyName(r.currency) : 'Bank transfers'}${live ? '' : ' · Not available yet'}`} />
            })}
      </Section>
      <Section title="Bank partners">
        {providers.isLoading ? <SkeletonList rows={1} /> : providers.isError ? <ErrorState what="Couldn't load bank partners." error={providers.error} onRetry={() => void providers.refetch()} />
          : (providers.data ?? []).map((p) => <ListRow key={p.id} leading={<Avatar text={providerName(p.id)} />} title={providerName(p.id)} meta={p.configured ? 'Ready' : 'Not available yet'} />)}
      </Section>
    </div>
  )
}

function Qr() {
  const assets = useBankAssets()
  const [text, setText] = useState('')
  const [out, setOut] = useState<PayoutRequest | null>(null)
  const m = useMutation({ mutationFn: () => bank.parseQr(text.trim()), onSuccess: (r) => setOut(r.payout) })
  const scan = () => {
    const tg = (window as unknown as { Telegram?: { WebApp?: { showScanQrPopup?: (p: { text?: string }, cb: (t: string) => boolean | void) => void } } }).Telegram?.WebApp
    if (!tg?.showScanQrPopup) { a11yToast.info('QR scanning is only available inside Telegram. Paste the code instead.'); return }
    tg.showScanQrPopup({ text: 'Scan a PIX, VietQR or UPI code' }, (t) => { setText(t); return true })
  }
  const rows: Array<[string, ReactNode]> = out ? [
    ['Network', railName(out.rail)], ['Currency', out.currency], ['Pay to', <span key="d" className="bk-mono text-[13px] break-all">{out.destination}</span>],
    ['Amount', out.amountMinor ? `${formatMinor(out.amountMinor, currencyDecimals(out.currency, assets.data))} ${out.currency}` : 'Not fixed by the code'],
    ...(out.payeeName ? [['Payee', out.payeeName] as [string, ReactNode]] : []), ...(out.reference ? [['Reference', out.reference] as [string, ReactNode]] : []),
  ] : []
  return (
    <div className="space-y-4 pt-2">
      <Field label="PIX, VietQR or UPI code" hint="Paste the code, or scan it inside Telegram.">
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} className={`${inputClass} !h-auto py-3 bk-mono text-[13px] resize-none`} />
      </Field>
      <div className="px-4 grid grid-cols-2 gap-2">
        <Button variant="secondary" icon={<Icon name="search" size={18} />} onClick={scan}>Scan</Button>
        <Button loading={m.isPending} disabled={text.trim().length < 8} onClick={() => m.mutate()}>Read code</Button>
      </div>
      {m.isError && <ErrorState what="Couldn't read that code." error={m.error} />}
      {out && (
        <div>
          <div className="px-4">{rows.map(([l, v]) => <div key={l} className="flex items-start justify-between gap-4 py-3 border-b border-[var(--bk-line)] last:border-b-0"><span className="text-[15px] leading-5 text-[var(--bk-ink-2)] shrink-0">{l}</span><span className="text-[15px] leading-5 font-medium text-right min-w-0 break-words">{v}</span></div>)}</div>
          <div className="mx-auto mt-4 w-36 h-36 p-2 rounded-[16px] bg-[var(--bk-cream)]"><QRCodeSVG value={text.trim()} size={128} /></div>
          <p className="px-4 mt-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Paying a code from your balance goes through Send, using a bank payout recipient on this network.</p>
        </div>
      )}
    </div>
  )
}

export function Ramps() {
  const loc = useLocation()
  const [mode, setMode] = useState<Mode>(loc.pathname.endsWith('cashout') ? 'out' : 'add')
  const [view, setView] = useState<View>('main')
  const [result, setResult] = useState(false)
  useEffect(() => { document.querySelector('.bk')?.scrollTo({ top: 0 }) }, [view])
  const kyc = useKyc('bridge')
  const ext = useExternalAccounts()
  const kycText = kyc.data ? (moneyState(kyc.data.kycStatus) === 'done' ? 'Verified' : 'In progress') : 'Not started'
  const nav: Array<{ v: View; icon: IconName; title: string; meta: string }> = [
    { v: 'kyc', icon: 'user', title: 'Identity verification', meta: kycText },
    { v: 'banks', icon: 'bank', title: 'Linked banks', meta: ext.data ? `${ext.data.length} linked` : 'Add or review' },
    { v: 'rails', icon: 'activity', title: 'Supported currencies', meta: 'Where bank transfers work' },
    { v: 'qr', icon: 'code', title: 'Pay a QR code', meta: 'PIX, VietQR or UPI' },
  ]
  return (
    <BankShell title={view === 'main' ? (mode === 'add' ? 'Add money' : 'Cash out') : TITLES[view]} onBack={view === 'main' ? undefined : () => setView('main')}>
      <div className="pt-2 pb-24 max-w-xl mx-auto w-full">
        {view === 'main' && (
          <>
            {!result && <div className="px-4 mb-6"><Segmented label="Direction" options={[{ id: 'add' as const, label: 'Add money' }, { id: 'out' as const, label: 'Cash out' }]} value={mode} onChange={setMode} /></div>}
            {mode === 'add' ? <AddMoney go={setView} /> : <CashOut go={setView} onResult={setResult} />}
            {!result && <Section title="Bank settings">
              {nav.map((n) => <ListRow key={n.v} onClick={() => setView(n.v)} leading={<Avatar icon={n.icon} />} title={n.title} meta={n.meta} chevron />)}
            </Section>}
          </>
        )}
        {view === 'kyc' && <Kyc onBack={() => setView('main')} />}
        {view === 'banks' && <Banks />}
        {view === 'rails' && <RailsView />}
        {view === 'qr' && <Qr />}
      </div>
    </BankShell>
  )
}
