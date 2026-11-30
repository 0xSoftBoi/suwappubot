import { parsePastedAmount } from '../../lib/bankValidate'
import { useEffect, useState } from 'react'
import { track } from '../../components/bank/track'
import { useSearchParams } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, cmpMinor, invoicePayLink, transferIdOf, isMinor, parseToMinor, type BankAccount, type RecipientAccountPublic, type CreateInvoiceBody, type Escrow, type Invoice } from '../../lib/bankApi'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { useSummary } from '../../hooks/bank/useBankData'
import { useEscrows, useInvoices } from '../../hooks/bank/useBankDomains'
import { clearIntentKey, intentKey } from '../../hooks/bank/intentKey'
import { BankPage } from '../../components/bank/BankUI'
import { Money } from '../../components/bank/Amount'
import { ConfirmSheet } from '../../components/bank/ConfirmSheet'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { humanError } from '../../components/bank/humanError'
import { StreamsPanel } from '../../components/bank/StreamsPanel'
import { EscrowDetail } from '../../components/bank/EscrowDetail'
import { escrowLine, FlowScreen, LinkQR, useDecimals } from '../../components/bank/getPaidKit'
import { shareLink } from '../../components/bank/share'
import { accountName, longDate, networkLine, shortDate } from '../../components/bank/format'
import { Details, Meter } from '../../components/bank/ui'
import { RecipientSearch } from '../../components/bank/RecipientSearch'
import { AccountSelect } from '../../components/bank/AccountSelect'
import {
  AmountDisplay, AmountInput, Avatar, Button, EmptyState, ErrorState, Icon, ListRow, Section, Segmented, Sheet, SkeletonList, StatusPill, TabBar, ReviewRow,
  chainName, fiatSymbol, inputClass, useMainButton, StickyAction, hasTelegramChrome,
} from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'

type Role = 'payee' | 'payer'
import { WebGate, TelegramOnlySheet } from '../../components/bank/TelegramOnly'
import { isWeb, TELEGRAM_ONLY_PAYMENT_TABS } from '../../lib/bankWebCapabilities'
type Tab = 'invoices' | 'escrow' | 'streams'

interface Item { description: string; quantity: number; unitAmountMinor: string }
const itemsOf = (i: Invoice): Item[] => (Array.isArray(i.lineItems) ? (i.lineItems as Item[]).filter((x) => x && typeof x.description === 'string') : [])
const titleOf = (i: Invoice) => (i.memo && i.memo.trim().length > 2 ? i.memo : i.reference || i.memo || 'Payment link')
const paidOf = (i: Invoice) => (isMinor(i.paidMinor) ? BigInt(i.paidMinor) : 0n)
/** Outstanding balance; a partly paid invoice only accepts up to this (server: amount - paid). */
const leftOf = (i: Invoice): bigint | null => (isMinor(i.amountMinor) ? BigInt(i.amountMinor) - paidOf(i) : null)

type Group = 'open' | 'draft' | 'paid' | 'closed'
const groupOf = (i: Invoice): Group => (['void', 'cancelled', 'canceled', 'expired'].includes(i.status) ? 'closed' : i.status === 'paid' ? 'paid' : i.status === 'draft' ? 'draft' : 'open')
/** Status shown as a pill: only the states a person must notice. */
function pillStatus(i: Invoice): string | undefined {
  const g = groupOf(i)
  if (g === 'closed') return i.status === 'expired' ? 'expired' : 'void'
  if (g !== 'open') return undefined
  if (i.dueAt && new Date(i.dueAt).getTime() < Date.now()) return 'overdue'
  if (i.status === 'partial' || i.status === 'partially_paid' || paidOf(i) > 0n) return 'partial'
  return i.status === 'overdue' ? 'overdue' : undefined
}

function InvoiceRow({ i, role, decimals, onOpen }: { i: Invoice; role: Role; decimals: number | null; onOpen: () => void }) {
  const g = groupOf(i)
  const left = leftOf(i)
  const shown = g === 'open' && left !== null && left > 0n ? left.toString() : i.amountMinor
  const ps = pillStatus(i)
  const meta = ps === 'partial' ? <><Money minor={i.paidMinor} decimals={decimals} symbol={i.asset} /> of <Money minor={i.amountMinor} decimals={decimals} symbol={i.asset} /> paid</>
    : i.dueAt && g === 'open' ? `Due ${shortDate(i.dueAt)}` : i.createdAt ? `${g === 'draft' ? 'Draft from' : g === 'paid' ? 'Paid' : 'Created'} ${shortDate(i.createdAt)}` : networkLine(i.asset, i.chain)
  return (
    <ListRow
      onClick={onOpen}
      leading={<Avatar icon="invoice" />}
      title={titleOf(i)}
      meta={meta}
      trailing={<><AmountDisplay minor={shown} decimals={decimals} asset={i.asset} direction={g === 'paid' ? (role === 'payee' ? 'in' : 'out') : undefined} state={g === 'closed' ? 'failed' : 'done'} /><StatusPill status={ps} /></>}
    />
  )
}

/** Outstanding total across open invoices, per currency (never added across currencies). */
function Outstanding({ list, role, dec }: { list: Invoice[]; role: Role; dec: (a?: string, c?: string) => number | null }) {
  const sums = new Map<string, { asset: string; decimals: number; total: bigint; n: number }>()
  for (const i of list) {
    if (groupOf(i) !== 'open') continue
    const d = dec(i.asset, i.chain)
    const left = leftOf(i)
    if (d === null || left === null || left <= 0n) continue
    const k = `${fiatSymbol(i.asset) ?? i.asset}:${d}`
    const e = sums.get(k) ?? { asset: i.asset, decimals: d, total: 0n, n: 0 }
    e.total += left; e.n += 1; sums.set(k, e)
  }
  const rows = [...sums.values()]
  if (!rows.length) return null
  return (
    <div className="px-4 pt-5 pb-1">
      <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{role === 'payee' ? 'Outstanding' : 'You owe'}</p>
      {rows.map((r, idx) => (
        <div key={idx} className="mt-1">
          <AmountDisplay size={idx === 0 ? 'lg' : 'md'} minor={r.total.toString()} decimals={r.decimals} asset={r.asset} />
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">across {r.n} {r.n === 1 ? 'invoice' : 'invoices'}</p>
        </div>
      ))}
    </div>
  )
}

/* ---------------------------------- create ---------------------------------- */

interface Draft { d: string; q: string; u: string }
const blankItem = (): Draft => ({ d: '', q: '1', u: '' })

/** Highest-balance active account, so pickers open on a sensible choice instead of a dead end. */
const bestAccount = (list: BankAccount[]): BankAccount | undefined => [...list].filter((a) => a.status === 'active').sort((x, y) => Number(x.kind === 'savings') - Number(y.kind === 'savings') || cmpMinor(y.balanceMinor, x.balanceMinor))[0] ?? [...list].sort((x, y) => cmpMinor(y.balanceMinor, x.balanceMinor))[0] ?? list[0]

const ISSUER_KEY = 'suwappu.bank.issuerName'
const readIssuer = () => { try { return localStorage.getItem(ISSUER_KEY) ?? '' } catch { return '' } }
const saveIssuer = (v: string) => { try { if (v) localStorage.setItem(ISSUER_KEY, v); else localStorage.removeItem(ISSUER_KEY) } catch { /* private mode */ } }

function CreateInvoice({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const accounts = useBankAccounts()
  const [step, setStep] = useState(1)
  const [acctSel, setAcctSel] = useState('')
  const [issuer, setIssuer] = useState(readIssuer)
  const [memo, setMemo] = useState('')
  const [mode, setMode] = useState<'single' | 'items'>('single')
  const [amount, setAmount] = useState('')
  const [items, setItems] = useState<Draft[]>([blankItem()])
  const acct = acctSel || bestAccount(accounts.data ?? [])?.id || ''
  const a = accounts.data?.find((x) => x.id === acct)
  const d = a?.decimals ?? null

  const used = items.filter((x) => x.d.trim() || x.u.trim())
  const parsed = used.map((x) => {
    const unit = d !== null ? parseToMinor(x.u, d) : null
    const qty = /^[1-9]\d{0,6}$/.test(x.q) ? Number(x.q) : null
    return { description: x.d.trim(), quantity: qty, unit }
  })
  const itemsOk = parsed.length > 0 && parsed.every((x) => x.description && x.quantity !== null && x.unit)
  const itemsTotal = itemsOk ? parsed.reduce((s, x) => s + BigInt(x.unit as string) * BigInt(x.quantity as number), 0n) : null
  const single = d !== null ? parseToMinor(amount, d) : null
  const minor = mode === 'single' ? single : itemsTotal !== null && itemsTotal > 0n ? itemsTotal.toString() : null
  const lineItems = mode === 'items' && itemsOk ? parsed.map((x) => ({ description: x.description, quantity: x.quantity as number, unitAmountMinor: x.unit as string })) : undefined

  const issuerName = issuer.trim().slice(0, 80)
  useEffect(() => { track({ e: 'bank_getpaid_link_started' }) }, [])
  const fp = `newinv:${acct}:${minor}:${memo.trim()}:${JSON.stringify(lineItems ?? [])}:${issuerName}`
  const m = useMutation({
    mutationFn: () => bank.createInvoice({ payeeAccountId: acct, amountMinor: minor, memo: memo.trim() || undefined, ...(lineItems ? { lineItems } : {}), ...(issuerName ? { issuerName } : {}), publish: true } satisfies CreateInvoiceBody, intentKey(fp)),
    onSuccess: () => { track({ e: 'bank_getpaid_link_created' }); saveIssuer(issuerName); clearIntentKey(fp); void qc.invalidateQueries({ queryKey: ['bank', 'invoices'] }) },
  })
  const made = m.data?.invoice
  const slug = made?.slug ?? null

  if (m.isSuccess) {
    // Everything on this screen is the server's response: amount, networks the pay page accepts, due date, link.
    const r = m.data
    const net = r?.paymentRequest?.chain ?? made?.chain
    const sym = made?.asset ?? a?.asset
    const shareText = `${issuerName ? issuerName + ': ' : ''}${memo.trim() || 'Payment request'}`
    return (
      <FlowScreen step={3} heading="Your link is ready" onBack={onClose} action={slug ? { label: 'Share', enabled: true, onClick: () => { track({ e: 'bank_getpaid_link_shared' }); shareLink(invoicePayLink(slug), shareText) } } : { label: 'Done', enabled: true, onClick: onClose }} secondary={slug ? { label: 'Done', onClick: onClose } : undefined}>
        <div className="px-4">
          <AmountDisplay size="lg" minor={made?.amountMinor ?? minor} decimals={d} asset={sym} />
          <p className="mt-1 text-[15px] leading-[22px] text-[var(--bk-ink)] break-words">{[issuerName, made?.memo ?? memo.trim()].filter(Boolean).join(' · ') || 'Payment request'}</p>
          {made?.dueAt && <p className="mt-0.5 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Due {longDate(made.dueAt)}</p>}
          <p className="mt-4 text-[15px] leading-[22px] text-[var(--bk-ink-2)] max-w-[40ch]">Share it in any chat. They can pay from Suwappu{net && sym ? `, or send ${sym} on ${chainName(net)} from any wallet. Other networks are not accepted.` : '.'}</p>
          <div className="mt-6">
            {slug ? <LinkQR url={invoicePayLink(slug)} shareText={shareText} qrBehind /> : <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">The link is saved. Open it from your invoice list to share it.</p>}
          </div>
        </div>
      </FlowScreen>
    )
  }

  const back = () => (step > 1 && !m.isPending ? setStep(step - 1) : onClose())
  const action = step === 1 ? { label: 'Review', enabled: !!minor && BigInt(minor) > 0n, onClick: () => setStep(2) }
    : { label: 'Create link', enabled: !!acct && !!minor, loading: m.isPending, onClick: () => m.mutate() }

  return (
    <FlowScreen step={step} total={2} stepTitle={['Amount', 'Review'][step - 1]} heading={step === 1 ? 'How much?' : 'Check and create'} onBack={back} action={action}>
      {step === 1 && (
        <div className="space-y-5">
          <div className="px-4"><Segmented label="Amount type" value={mode} onChange={setMode} options={[{ id: 'single', label: 'One amount' }, { id: 'items', label: 'Line items' }]} /></div>
          {mode === 'single' ? (
            d === null ? <p className="px-4 text-[13px] text-[var(--bk-ink-2)]">{accounts.isError ? 'Accounts could not be loaded.' : 'Loading your account…'}</p>
              : <AmountInput value={amount} onChange={setAmount} asset={a?.asset ?? 'USDC'} decimals={d} helper={`Paid into ${a ? accountName(a) : ''}`} />
          ) : (
            <div className="space-y-4">
              {items.map((it, idx) => (
                <div key={idx} className="px-4 space-y-2">
                  <div className="flex items-center justify-between"><span className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Item {idx + 1}</span>{items.length > 1 && <button type="button" className="bk-focus min-h-11 px-2 -mr-2 text-[13px] font-semibold text-[var(--bk-ink-2)]" onClick={() => setItems(items.filter((_, k) => k !== idx))}>Remove</button>}</div>
                  <input aria-label={`Item ${idx + 1} description`} className={inputClass} placeholder="Description" maxLength={200} value={it.d} onChange={(e) => setItems(items.map((x, k) => (k === idx ? { ...x, d: e.target.value } : x)))} />
                  <div className="flex gap-2">
                    <input aria-label={`Item ${idx + 1} quantity`} inputMode="numeric" className={`${inputClass} !w-20 bk-num`} placeholder="Qty" value={it.q} onChange={(e) => setItems(items.map((x, k) => (k === idx ? { ...x, q: e.target.value.replace(/\D/g, '') } : x)))} />
                    <input aria-label={`Item ${idx + 1} price each`} inputMode="decimal" className={`${inputClass} bk-num`} placeholder={`Price each${a ? ` (${a.asset})` : ''}`} value={it.u} onChange={(e) => setItems(items.map((x, k) => (k === idx ? { ...x, u: e.target.value.length - (x.u ?? '').length > 1 ? (parsePastedAmount(e.target.value) ?? x.u) : e.target.value.replace(',', '.') } : x)))} />
                  </div>
                </div>
              ))}
              <div className="px-2"><Button variant="text" icon={<Icon name="plus" size={18} />} disabled={items.length >= 100} onClick={() => setItems([...items, blankItem()])}>Add item</Button></div>
              <div className="px-4 flex items-baseline justify-between border-t border-[var(--bk-line)] pt-3">
                <span className="text-[15px] text-[var(--bk-ink-2)]">Total</span>
                {minor ? <AmountDisplay size="md" minor={minor} decimals={d} asset={a?.asset} /> : <span className="bk-num text-[22px] text-[var(--bk-ink-3)]">--</span>}
              </div>
            </div>
          )}
          {accounts.isError && <ErrorState what="Couldn't load your accounts." error={accounts.error} onRetry={() => void accounts.refetch()} />}
        </div>
      )}
      {step === 2 && a && (
        <div className="px-4">
          <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Request</p>
          <div className="mt-1"><AmountDisplay size="lg" minor={minor} decimals={d} asset={a.asset} /></div>
          <div className="mt-4 space-y-4">
            <label className="block"><span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">What is it for? (optional)</span><input className={inputClass} value={memo} maxLength={280} placeholder="Logo design, invoice 114" onChange={(e) => setMemo(e.target.value)} autoComplete="off" /></label>
            <label className="block"><span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">Your name or business (shown to the payer, optional)</span><input className={inputClass} value={issuer} maxLength={80} placeholder="Mika Tanaka" onChange={(e) => setIssuer(e.target.value)} autoComplete="organization" /></label>
            <AccountSelect label="Paid into" accounts={accounts.data ?? []} value={acct} onChange={setAcctSel} />
          </div>
          <div className="mt-4">
            <ReviewRow label="Network" value={networkLine(a.asset, a.chain)} />
            {lineItems && <ReviewRow label="Items" value={`${lineItems.length} ${lineItems.length === 1 ? 'line' : 'lines'}`} />}
            <ReviewRow label="They pay" value={<><Money minor={minor} decimals={d} symbol={a.asset} />, no fee</>} />
            <ReviewRow label="Fee for you" value="None" />
          </div>
          <p className="mt-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Creating the link does not move any money. It only lets someone pay you.</p>
          {m.isError && <p role="alert" className="mt-3 text-[13px] leading-[18px] text-[var(--bk-fail)]">{humanError(m.error)}</p>}
        </div>
      )}
    </FlowScreen>
  )
}

/* ---------------------------------- detail ---------------------------------- */

/** Payer-side acceptance: lets the payee finance this invoice (POST /credit/receivables/accept). */
function AcceptInvoice({ invoice, onClose }: { invoice: Invoice; onClose: () => void }) {
  return (
    <MoneyAction
      intent={['receivable-accept', invoice.id]}
      title="Accept invoice"
      rows={[{ label: 'Invoice', value: titleOf(invoice) }, { label: 'Asset', value: networkLine(invoice.asset, invoice.chain) }, { label: 'Effect', value: 'The issuer may finance this invoice. You still pay it as usual.' }]}
      confirmLabel="Accept"
      run={(k) => bank.acceptReceivable({ invoiceId: invoice.id }, k)}
      onClose={onClose}
    />
  )
}

function InvoiceDetail({ inv, role, decimals, onClose, onPay, onAccept, onPublish, onVoid, busy, error }: {
  inv: Invoice; role: Role; decimals: number | null; onClose: () => void; onPay: () => void; onAccept: () => void; onPublish: () => void; onVoid: () => void; busy: boolean; error: unknown
}) {
  const [view, setView] = useState<'detail' | 'share'>('detail')
  const [allItems, setAllItems] = useState(false)
  const g = groupOf(inv)
  const left = leftOf(inv)
  const total = isMinor(inv.amountMinor) ? BigInt(inv.amountMinor) : 0n
  const paid = paidOf(inv)
  const pct = total > 0n ? Number((paid * 10000n) / total) / 100 : 0
  const lines = itemsOf(inv)
  const url = inv.slug ? invoicePayLink(inv.slug) : null
  const canShare = role === 'payee' && !!url && g !== 'closed'
  const canPay = role === 'payer' && ['open', 'partially_paid', 'overdue'].includes(inv.status)
  const canAccept = role === 'payer' && ['open', 'partial'].includes(inv.status)
  const canVoid = role === 'payee' && ['draft', 'open'].includes(inv.status)
  const ps = pillStatus(inv)

  const primary = view === 'share' ? { text: 'Done', fn: () => setView('detail') }
    : role === 'payee' && inv.status === 'draft' ? { text: 'Publish link', fn: onPublish }
      : canShare ? { text: 'Share link', fn: () => setView('share') }
        : canPay ? { text: left && left > 0n ? 'Pay' : 'Nothing due', fn: onPay } : null
  const native = useMainButton(primary ? { text: primary.text, onClick: primary.fn, loading: busy, enabled: primary.text !== 'Nothing due' } : null)

  const heading = g === 'paid' ? 'Paid in full' : g === 'closed' ? (inv.status === 'expired' ? 'Expired' : 'Cancelled') : g === 'draft' ? 'Draft, not shared yet' : ps === 'overdue' ? 'Overdue' : paid > 0n ? 'Still due' : role === 'payee' ? 'Waiting for payment' : 'Due'
  const shownMinor = g === 'open' && left !== null && left > 0n ? left.toString() : inv.amountMinor

  return (
    <Sheet title={view === 'share' ? 'Share payment link' : titleOf(inv)} onClose={view === 'share' ? () => setView('detail') : onClose} dismissible={!busy}
      footer={primary && !native ? <Button block loading={busy} onClick={primary.fn} disabled={primary.text === 'Nothing due'}>{primary.text}</Button> : undefined}>
      {view === 'share' && url ? (
        <div className="pb-2"><LinkQR url={url} shareText={titleOf(inv)} /></div>
      ) : (
        <div>
          <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{heading}</p>
          <div className="mt-1"><AmountDisplay size="lg" minor={shownMinor} decimals={decimals} asset={inv.asset} state={g === 'closed' ? 'failed' : 'done'} direction={undefined} className={g === 'paid' ? '!text-[var(--bk-in)]' : ''} /></div>
          {paid > 0n && g === 'open' && (
            <div className="mt-3">
              <Meter ratio={pct / 100} label="Payment progress" />
              <p className="mt-1.5 text-[13px] leading-[18px] text-[var(--bk-ink-2)]"><Money minor={inv.paidMinor} decimals={decimals} symbol={inv.asset} /> of <Money minor={inv.amountMinor} decimals={decimals} symbol={inv.asset} /> paid</p>
            </div>
          )}
          <div className="mt-4">
            {g !== 'open' || paid === 0n ? <ReviewRow label="Total" value={<Money minor={inv.amountMinor} decimals={decimals} symbol={inv.asset} />} /> : null}
            {inv.dueAt && <ReviewRow label="Due" value={longDate(inv.dueAt)} />}
            {inv.createdAt && <ReviewRow label="Created" value={longDate(inv.createdAt)} />}
            <ReviewRow label="Paid in" value={`${inv.asset} on ${chainName(inv.chain)}`} />
            {inv.reference && <ReviewRow label="Reference" value={<span className="bk-mono text-[13px]">{inv.reference}</span>} />}
          </div>
          {lines.length > 0 && (
            <div className="mt-4">
              <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)] mb-1">Items</p>
              {(allItems ? lines : lines.slice(0, 3)).map((l, k) => (
                <div key={k} className="flex items-start justify-between gap-3 py-2.5 border-b border-[var(--bk-line)] last:border-b-0">
                  <span className="min-w-0 text-[15px] leading-5 break-words">{l.description}{l.quantity > 1 && <span className="text-[var(--bk-ink-2)]"> x {l.quantity}</span>}</span>
                  <Money className="text-[15px] shrink-0" minor={(BigInt(l.unitAmountMinor || '0') * BigInt(l.quantity || 1)).toString()} decimals={decimals} symbol={inv.asset} />
                </div>
              ))}
              {lines.length > 3 && <button type="button" className="bk-focus min-h-11 text-[13px] font-semibold text-[var(--bk-accent)]" onClick={() => setAllItems(!allItems)}>{allItems ? 'Show fewer' : `Show all ${lines.length} items`}</button>}
            </div>
          )}
          {error != null && <p role="alert" className="mt-3 text-[13px] leading-[18px] text-[var(--bk-fail)]">{humanError(error)}</p>}
          <div className="mt-3 flex flex-col items-start -ml-2">
            {role === 'payee' && inv.status === 'draft' && canShare && <Button variant="text" onClick={() => setView('share')}>Share link</Button>}
            {canAccept && <Button variant="text" onClick={onAccept}>Accept invoice</Button>}
            {canVoid && <Button variant="destructive" disabled={busy} onClick={onVoid}>Cancel this link</Button>}
          </div>
          {native && <div aria-hidden className="h-16" />}
        </div>
      )}
    </Sheet>
  )
}

/* ---------------------------------- list ---------------------------------- */

const SECTIONS: Array<{ g: Group; title: string }> = [
  { g: 'open', title: 'Waiting for payment' }, { g: 'draft', title: 'Drafts' }, { g: 'paid', title: 'Paid' }, { g: 'closed', title: 'Cancelled or expired' },
]

function Invoices({ showRoles }: { showRoles: boolean }) {
  const qc = useQueryClient()
  const accounts = useBankAccounts()
  const dec = useDecimals()
  const [role, setRole] = useState<Role>('payee')
  const inv = useInvoices(role)
  const [creating, setCreating] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [paying, setPaying] = useState<Invoice | null>(null)
  const [accepting, setAccepting] = useState<Invoice | null>(null)
  const [voiding, setVoiding] = useState<Invoice | null>(null)
  const [tgOnly, setTgOnly] = useState(false)
  const [from, setFrom] = useState('')
  const act = useMutation({
    mutationFn: ({ id, a }: { id: string; a: 'publish' | 'void' }) => (a === 'publish' ? bank.publishInvoice(id) : bank.voidInvoice(id)),
    onSuccess: (_r, v) => { void qc.invalidateQueries({ queryKey: ['bank', 'invoices'] }); if (v.a === 'void') { setVoiding(null); setOpenId(null); a11yToast.success('Payment link cancelled') } },
  })
  const native = useMainButton(role === 'payee' && !creating ? { text: 'New payment link', onClick: () => setCreating(true), visible: !openId && !paying } : null)
  const list = inv.data ?? []
  const open = openId ? list.find((x) => x.id === openId) ?? null : null
  const eligible = paying ? (accounts.data ?? []).filter((a) => a.asset === paying.asset && a.chain === paying.chain) : []
  const fromAcct = accounts.data?.find((x) => x.id === from) ?? (eligible.length === 1 ? eligible[0] : undefined)
  const payDue = paying ? leftOf(paying) : null
  const payDueStr = payDue && payDue > 0n ? payDue.toString() : null

  return (
    <div>
      {showRoles && <div className="mt-3"><TabBar label="Invoice direction" value={role} onChange={(r) => { setRole(r); setOpenId(null) }} tabs={[{ id: 'payee', label: 'Owed to me' }, { id: 'payer', label: 'I owe' }]} /></div>}
      {inv.isLoading && <div className="pt-4"><SkeletonList rows={5} /></div>}
      {inv.isError && <ErrorState what="Couldn't load your invoices." error={inv.error} onRetry={() => void inv.refetch()} />}
      {inv.isSuccess && list.length === 0 && (
        role === 'payee'
          ? <EmptyState icon="invoice" title="No invoices yet" body="Create a link and share it in any chat. They can pay from Suwappu, or from any wallet on the network the link shows." action={<Button variant="text" onClick={() => setCreating(true)}>New payment link</Button>} />
          : <EmptyState icon="invoice" title="Nothing to pay" body="Invoices that other people send you appear here, with a Pay button." />
      )}
      {inv.isSuccess && list.length > 0 && (
        <>
          <Outstanding list={list} role={role} dec={dec} />
          {SECTIONS.map(({ g, title }) => {
            const rows = list.filter((i) => groupOf(i) === g)
            if (!rows.length) return null
            return <Section key={g} title={title}>{rows.map((i) => <InvoiceRow key={i.id} i={i} role={role} decimals={dec(i.asset, i.chain)} onOpen={() => { act.reset(); setOpenId(i.id) }} />)}</Section>
          })}
        </>
      )}
      {role === 'payee' && !native && <StickyAction><Button block onClick={() => setCreating(true)}>New payment link</Button></StickyAction>}

      {creating && <CreateInvoice onClose={() => setCreating(false)} />}
      {open && (
        <InvoiceDetail
          inv={open} role={role} decimals={dec(open.asset, open.chain)} busy={act.isPending} error={act.isError ? act.error : null}
          onClose={() => setOpenId(null)}
          onPay={() => { setFrom(''); setPaying(open) }}
          onAccept={() => (isWeb() ? setTgOnly(true) : setAccepting(open))}
          onPublish={() => (isWeb() ? setTgOnly(true) : act.mutate({ id: open.id, a: 'publish' }))}
          onVoid={() => { if (isWeb()) { setTgOnly(true); return } act.reset(); setVoiding(open) }}
        />
      )}
      {voiding && (
        <ConfirmSheet
          title="Cancel this payment link?"
          rows={[{ label: 'Link', value: titleOf(voiding) }, { label: 'Amount', value: <Money minor={voiding.amountMinor} decimals={dec(voiding.asset, voiding.chain)} symbol={voiding.asset} /> }]}
          note="Anyone who opens the link will see that it was cancelled. Money already received stays with you."
          confirmLabel="Cancel link" editLabel="Keep it" destructive pending={act.isPending} error={act.isError ? act.error : null}
          onConfirm={() => act.mutate({ id: voiding.id, a: 'void' })} onClose={() => { act.reset(); setVoiding(null) }}
        />
      )}
      {tgOnly && <TelegramOnlySheet name="Publishing, accepting or cancelling a payment link" why="Publishing, accepting and cancelling payment links" onClose={() => setTgOnly(false)} />}
      {accepting && <AcceptInvoice invoice={accepting} onClose={() => setAccepting(null)} />}
      {paying && !fromAcct && (
        <Sheet title="Pay from" onClose={() => setPaying(null)}>
          <div className="-mx-5 pb-2">
            <p className="px-5 pb-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">This invoice is in {networkLine(paying.asset, paying.chain)}. Pick the account to pay from.</p>
            {eligible.length === 0 && <p className="px-5 py-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">You have no {networkLine(paying.asset, paying.chain)} account. Open one from the Bank home, then come back.</p>}
            {eligible.map((a) => (
              <ListRow key={a.id} onClick={() => setFrom(a.id)} leading={<Avatar icon="bank" />} title={accountName(a)} meta={networkLine(a.asset, a.chain)} trailing={<AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} />} />
            ))}
          </div>
        </Sheet>
      )}
      {paying && fromAcct && (
        <MoneyAction
          intent={['payinv', paying.id, fromAcct.id, payDueStr]}
          title="Confirm payment"
          lead="You pay"
          amount={<AmountDisplay size="lg" minor={payDueStr} decimals={fromAcct.decimals} asset={paying.asset} />}
          rows={[
            { label: 'For', value: titleOf(paying) },
            { label: 'From', value: `${accountName(fromAcct)}, ${networkLine(fromAcct.asset, fromAcct.chain)}` },
            { label: 'Fee', value: 'None' },
          ]}
          confirmLabel={payDueStr ? 'Pay' : 'Nothing due'}
          successText="Paid. The issuer sees it right away."
          trackId={transferIdOf.invoicePay}
          run={async (k) => {
            if (!payDueStr) throw new Error('This invoice has no outstanding balance.')
            return bank.payInvoice({ invoiceId: paying.id, fromAccountId: fromAcct.id, amountMinor: payDueStr }, k)
          }}
          onClose={() => { setPaying(null); setFrom('') }}
        />
      )}
    </div>
  )
}

/* ---------------------------------- escrow ---------------------------------- */

const ESC_DONE = ['released', 'refunded', 'completed', 'cancelled', 'canceled', 'resolved']

function Escrows() {
  const esc = useEscrows()
  const dec = useDecimals()
  const accounts = useBankAccounts()
  const [openId, setOpenId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  useMainButton(!creating ? { text: 'New escrow', onClick: () => setCreating(true), visible: !openId } : null)
  const list = esc.data ?? []
  const open = openId ? list.find((e) => e.id === openId) ?? null : null
  const row = (e: Escrow) => (
    <ListRow
      key={e.id}
      onClick={() => setOpenId(e.id)}
      leading={<Avatar icon="lock" />}
      title={e.description?.trim() ? (ESC_DONE.includes(e.status) ? e.description : `Held for ${e.description}`) : 'Escrow'}
      meta={escrowLine(e.status)}
      trailing={<><AmountDisplay minor={e.amountMinor} decimals={dec(e.asset, e.chain)} asset={e.asset} /><StatusPill status={e.status === 'funded' ? 'funded' : e.status === 'disputed' ? 'disputed' : undefined} /></>}
    />
  )
  return (
    <div>
      {esc.isLoading && <div className="pt-4"><SkeletonList rows={4} /></div>}
      {esc.isError && <ErrorState what="Couldn't load your escrows." error={esc.error} onRetry={() => void esc.refetch()} />}
      {esc.isSuccess && list.length === 0 && <EmptyState icon="lock" title="No escrows yet" body="An escrow holds money for a job until the work is delivered. You release it, or get it back." action={<Button variant="text" onClick={() => setCreating(true)}>New escrow</Button>} />}
      {esc.isSuccess && list.length > 0 && (
        <>
          <Section title="In progress">{list.filter((e) => !ESC_DONE.includes(e.status)).map(row)}</Section>
          <Section title="Finished">{list.filter((e) => ESC_DONE.includes(e.status)).map(row)}</Section>
        </>
      )}
      {!hasTelegramChrome() && !creating && <StickyAction><Button block onClick={() => setCreating(true)}>New escrow</Button></StickyAction>}
      {open && <EscrowDetail e={open} onClose={() => setOpenId(null)} />}
      {creating && <CreateEscrow accounts={accounts.data ?? []} onClose={() => { setCreating(false); void esc.refetch() }} />}
    </div>
  )
}

function CreateEscrow({ accounts, onClose }: { accounts: NonNullable<ReturnType<typeof useBankAccounts>['data']>; onClose: () => void }) {
  const [step, setStep] = useState(1)
  const [review, setReview] = useState(false)
  const [payerSel, setPayer] = useState('')
  const [payeeAcct, setPayeeAcct] = useState('')
  const [payeeId, setPayeeId] = useState('')
  const [payeeRef, setPayeeRef] = useState('')
  const [seller, setSeller] = useState<{ name: string; handle: string; accounts: RecipientAccountPublic[] } | null>(null)
  const [search, setSearch] = useState('')
  const [amount, setAmount] = useState('')
  const [desc, setDesc] = useState('')
  const payer = payerSel || bestAccount(accounts)?.id || ''
  const escAvail = useSummary().data?.accounts.find((x) => x.id === payer)?.availableMinor ?? null
  const a = accounts.find((x) => x.id === payer)
  const d = a?.decimals ?? null
  const minor = d !== null ? parseToMinor(amount, d) : null
  const back = () => (step > 1 ? setStep(step - 1) : onClose())
  const action = step === 1 ? { label: 'Continue', enabled: (!!payeeId.trim() || !!payeeRef) && !!payeeAcct.trim(), onClick: () => setStep(2) }
    : step === 2 ? { label: 'Continue', enabled: !!a && !!minor, onClick: () => setStep(3) }
      : { label: 'Review', enabled: !!a && !!minor && !!payeeAcct && (!!payeeId || !!payeeRef), onClick: () => setReview(true) }
  return (
    <>
      <FlowScreen step={step} total={3} stepTitle={['Who gets paid', 'Amount', 'Review'][step - 1]} heading={step === 1 ? 'Who is this for?' : step === 2 ? 'How much to hold?' : 'Check the escrow'} onBack={back} action={review ? null : action}>
        {step === 1 && (
          <div className="space-y-3">
            <p className="px-4 text-[15px] leading-5 text-[var(--bk-ink-2)]">Escrow holds your money until the seller delivers. Search for the seller's Suwappu username.</p>
            {!seller ? (
              <RecipientSearch
                label="Seller" allowAddress={false} placeholder="Seller's @username" value={search} onChange={setSearch}
                onPick={(r) => {
                  if (r.kind !== 'user') return
                  if (r.accounts.length === 0) { setSearch(r.handle); return } // a recent: look it up again to get receiving accounts
                  setSeller({ name: r.displayName, handle: r.handle, accounts: r.accounts })
                  setPayeeId(r.userId ?? '')
                  setPayeeRef(r.recipientRef ?? '')
                  setPayeeAcct(r.accounts[0].id)
                }}
              />
            ) : (
              <>
                <ListRow leading={<Avatar text={seller.name} />} title={seller.name} meta={`@${seller.handle}`} trailing={<Button variant="text" onClick={() => { setSeller(null); setPayeeId(''); setPayeeRef(''); setPayeeAcct('') }}>Change</Button>} />
                <p className="px-4 pt-3 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Paid into</p>
                {seller.accounts.map((x) => <ListRow key={x.id} onClick={() => setPayeeAcct(x.id)} leading={<Avatar icon="bank" />} title={`${x.asset} on ${chainName(x.chain)}`} trailing={payeeAcct === x.id ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} />)}
                {!payeeId && !payeeRef && <p className="px-4 pt-2 text-[13px] leading-[18px] text-[var(--bk-pending)]">We couldn't confirm this seller. Search again, or enter their details under Advanced.</p>}
              </>
            )}
            <Details title="Advanced: enter seller details manually" defaultOpen={false}><div className="space-y-5 pt-2">
            <label className="block"><span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">Seller's Suwappu ID (a number)</span><input className={`${inputClass} bk-num`} inputMode="numeric" value={payeeId} onChange={(e) => { if (seller) { setSeller(null); setPayeeAcct('') } setPayeeId(e.target.value); setPayeeRef('') }} autoComplete="off" /></label>
            <label className="block"><span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">Seller's receiving account ID</span><input className={`${inputClass} bk-mono`} value={payeeAcct} onChange={(e) => { if (seller) { setSeller(null); setPayeeId('') } setPayeeRef(''); setPayeeAcct(e.target.value) }} autoComplete="off" spellCheck={false} /><span className="block text-[12px] leading-4 mt-1.5 text-[var(--bk-ink-2)]">The account that receives the money when you release it.</span></label>
            </div></Details>
          </div>
        )}
        {step === 2 && (
          <div className="space-y-5">
            <AccountSelect className="px-4" label="Fund from" accounts={accounts} value={payer} onChange={(id) => { setPayer(id); setAmount('') }} />
            {d !== null && a ? <AmountInput value={amount} onChange={setAmount} asset={a.asset} decimals={d} availableMinor={escAvail} /> : <p className="px-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Pick the account the money comes from.</p>}
          </div>
        )}
        {step === 3 && a && (
          <div className="px-4">
            <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Money to hold</p>
            <div className="mt-1"><AmountDisplay size="lg" minor={minor} decimals={d} asset={a.asset} /></div>
            <label className="block mt-5"><span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">What is it for?</span><input className={inputClass} value={desc} maxLength={140} placeholder="Logo design" onChange={(e) => setDesc(e.target.value)} autoComplete="off" /></label>
            <div className="mt-4">
              <ReviewRow label="Held from" value={`${accountName(a)}, ${networkLine(a.asset, a.chain)}`} />
              <ReviewRow label="Seller" value={seller ? `${seller.name} (@${seller.handle})` : `User ${payeeId} (entered manually)`} />
              {!seller && <ReviewRow label="Paid into account" value={<span className="bk-mono break-all">{payeeAcct} (entered manually)</span>} />}
            </div>
            <p className="mt-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">The money leaves your account now and stays in escrow. It reaches the seller only when you release it.</p>
          </div>
        )}
      </FlowScreen>
      {review && a && minor && (
        <MoneyAction
          // MONEY-PATH: payeeRef (the server's recipientRef) is part of the intent fingerprint; a manual payee id is used only when there is no ref.
          intent={['escrow-create', payer, payeeRef, payeeId, payeeAcct, minor, desc]}
          title="Confirm escrow funding"
          lead="You put in escrow"
          amount={<AmountDisplay size="lg" minor={minor} decimals={d} asset={a.asset} />}
          rows={[{ label: 'Seller', value: seller ? `${seller.name} (@${seller.handle})` : `User ${payeeId} (entered manually)` }, ...(seller ? [] : [{ label: 'Paid into account', value: `${payeeAcct} (entered manually)` }]), { label: 'For', value: desc || 'No description' }, { label: 'From', value: `${accountName(a)}, ${networkLine(a.asset, a.chain)}` }, { label: 'Fee', value: 'None' }]}
          confirmLabel="Fund escrow"
          successText="Funded. The money is held until you release it."
          trackId={transferIdOf.escrowFunding}
          run={(k) => bank.createEscrow({ ...(payeeRef ? { payeeRef } : { payee: { ownerType: 'user', ownerId: payeeId } }), payerAccountId: payer, payeeAccountId: payeeAcct, amountMinor: minor, description: desc || undefined }, k)}
          onClose={() => { setReview(false); onClose() }}
        />
      )}
    </>
  )
}

/* ---------------------------------- page ---------------------------------- */

const TABS: Tab[] = ['invoices', 'escrow', 'streams']

export function Payments() {
  const [sp, setSp] = useSearchParams()
  const raw = sp.get('tab')
  const tab: Tab = TABS.includes(raw as Tab) ? (raw as Tab) : 'invoices'
  return (
    <BankPage title="Get paid" flush>
      {/* Get paid is invoices only. Escrow and Streams stay reachable from More (?tab=...), where the section switcher shows. */}
      {raw && (
        <div className="px-4 pt-1">
          <Segmented label="Sections" value={tab} onChange={(t) => setSp({ tab: t }, { replace: true })} options={[{ id: 'invoices', label: 'Invoices' }, { id: 'escrow', label: 'Escrow' }, { id: 'streams', label: 'Streams' }]} />
        </div>
      )}
      {tab === 'invoices' && <Invoices showRoles={!!raw} />}
      {tab === 'escrow' && <WebGate {...TELEGRAM_ONLY_PAYMENT_TABS.escrow} inline><Escrows /></WebGate>}
      {tab === 'streams' && <WebGate {...TELEGRAM_ONLY_PAYMENT_TABS.streams} inline><StreamsPanel /></WebGate>}
    </BankPage>
  )
}
