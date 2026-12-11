import { TelegramOnlySheet } from '../../components/bank/TelegramOnly'
import { isWeb } from '../../lib/bankWebCapabilities'
import { lazy, Suspense, useEffect, useState } from 'react'
import { BankWalletProvider } from '../../components/bank/wallet/BankWalletProvider'
import { useBankSession } from '../../hooks/bank/useBankSession'

const WalletPaySection = lazy(() => import('../../components/bank/wallet/WalletPaySection'))
import { useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { bank, BankApiError, cmpMinor, fetchPublicInvoice, formatMinor, invoicePayLink, isMinor, transferIdOf, type PaymentRequest, type PublicInvoice } from '../../lib/bankApi'
import { bankMode, telegramInitData } from '../../lib/bankAuth'
import { TELEGRAM_BOT_URL } from '../../lib/botLink'
import { BankShell } from '../../components/bank/BankShell'
import { PersimmonMark } from '../../components/brand/PersimmonLogo'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { exactMoneyText, moneyText } from '../../components/bank/format'
import { useSummary } from '../../hooks/bank/useBankData'
import { AccountSelect } from '../../components/bank/AccountSelect'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { ErrorBox } from '../../components/bank/BankUI'
import { AmountDisplay, Button, EmptyState, ErrorState, Icon, QRBlock, Skeleton, StatusPill, chainName, useMainButton } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'
import { track } from '../../components/bank/track'
import { shareToTelegram } from '../../components/bank/share'

const copy = (t: string, what = 'Copied') => navigator.clipboard.writeText(t).then(() => a11yToast.success(what), () => a11yToast.error('Could not copy'))

/** Solana Pay carries the amount in decimal user units on the wire (`amount=`). */
const solanaDecimalAmount = (uri: string): string | null => {
  const m = /[?&]amount=([0-9]+(?:\.[0-9]+)?)/.exec(uri)
  return m ? m[1]! : null
}

/** Full-precision plain decimal (no separators) so a wallet can paste the exact amount. */
const plainDecimal = (minor: string, decimals: number) => formatMinor(minor, decimals, { maxFrac: decimals }).replace(/,/g, '')

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
/** "15 Dec", with the year only when it is not this year. */
const fmtDay = (iso: string) => { const d = new Date(iso); return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' as const } : {}) }) }

function Brand() {
  return (
    <div className="flex items-center gap-2.5">
      <span className="grid place-items-center w-9 h-9 rounded-[12px] bg-[var(--bk-raised)] border border-[var(--bk-line-strong)]">
        <PersimmonMark size={22} palette="sunrise" variant="slice" shell="coin" cutoutMode="none" withGlow={false} leafCount={4} />
      </span>
      <span className="text-[15px] leading-5 font-semibold">Suwappu</span>
    </div>
  )
}

function PayFromAccount({ inv, due, onPaid }: { inv: PublicInvoice; due: string; onPaid: () => void }) {
  const accounts = useBankAccounts()
  const summary = useSummary()
  const availOf = (id: string) => summary.data?.accounts.find((x) => x.id === id)?.availableMinor ?? null
  const [from, setFrom] = useState('')
  const [open, setOpen] = useState(false)
  const eligible = (accounts.data ?? []).filter((a) => a.asset === inv.asset && a.chain === inv.chain && a.status === 'active')
  // Preselect the sensible default: the eligible account holding the most, so the button is ready without a picker detour.
  const best = [...eligible].sort((x, y) => Number(x.kind === 'savings') - Number(y.kind === 'savings') || cmpMinor(y.balanceMinor, x.balanceMinor))[0]
  const sel = eligible.some((a) => a.id === from) ? from : best?.id ?? ''
  const acct = eligible.find((a) => a.id === sel)
  const label = `Pay ${exactMoneyText(due, inv.decimals, inv.asset)}`
  const avail = acct ? availOf(acct.id) : null
  // MONEY-PATH (display): the pay-from figure is the server's availableMinor, and Pay is refused up front when it cannot cover the amount due.
  const short = avail !== null && isMinor(due) && BigInt(avail) < BigInt(due)
  const native = useMainButton(accounts.data && eligible.length > 0 ? { text: label, enabled: !!acct && !open && !short, onClick: () => { track({ e: 'bank_pay_tapped', p: { method: 'suwappu' } }); setOpen(true) } } : null)
  if (accounts.isLoading) return <Skeleton className="h-12 w-full rounded-[12px]" />
  if (accounts.isError) return <ErrorBox error={accounts.error} onRetry={() => void accounts.refetch()} />
  if (eligible.length === 0) return <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">You have no active {inv.symbol} account on {chainName(inv.chain)}. Pay from a wallet instead.</p>
  return (
    <div className="space-y-3">
      <AccountSelect label="Pay from" accounts={eligible} value={sel} onChange={setFrom} />
      {avail !== null && <p className={`text-[13px] leading-[18px] ${short ? 'text-[var(--bk-fail)]' : 'text-[var(--bk-ink-2)]'}`}>{short ? `Not enough available in ${acct?.label || 'this account'}: ${exactMoneyText(avail, inv.decimals, inv.asset)}.` : `Available ${exactMoneyText(avail, inv.decimals, inv.asset)}`}</p>}
      {!native && <Button block disabled={!acct || short} onClick={() => { track({ e: 'bank_pay_tapped', p: { method: 'suwappu' } }); setOpen(true) }}>{label}</Button>}
      {open && acct && (
        <MoneyAction
          intent={['payinv', inv.slug, acct.id, due]}
          title="Confirm payment"
          lead="You pay"
          amount={<AmountDisplay size="lg" minor={due} decimals={inv.decimals} asset={inv.asset} />}
          rows={[
            { label: 'Invoice', value: inv.memo || 'Payment request' },
            { label: 'From', value: `${acct.label || 'Account'} · ${acct.asset} on ${chainName(acct.chain)}` },
            { label: 'Fee', value: 'None' },
          ]}
          confirmLabel={label}
          successText="Paid. The issuer has been notified."
          onOutcome={(o) => track({ e: 'bank_pay_result', p: { status: o === 'done' ? 'confirmed' : o } })}
          secondary={(o) => o === 'done' ? <Button variant="text" icon={<Icon name="share" size={18} />} onClick={() => shareToTelegram(`I paid ${exactMoneyText(due, inv.decimals, inv.asset)} on Suwappu.`, invoicePayLink(inv.slug))} className="self-center">Share receipt</Button> : null}
          trackId={transferIdOf.invoicePay}
          run={(k) => bank.payInvoice({ slug: inv.slug, fromAccountId: acct.id, amountMinor: due }, k)}
          onClose={() => { setOpen(false); onPaid() }}
        />
      )}
    </div>
  )
}

/** Shown only when the signed-in viewer is the invoice's named payer (it appears in their payer-side invoice list). */
function AcceptBanner({ slug, amount }: { slug: string; amount: string }) {
  const [open, setOpen] = useState(false)
  const mine = useQuery({ queryKey: ['bank', 'invoices', 'payer'], queryFn: async () => (await bank.invoices({ role: 'payer' })).invoices, retry: 1 })
  const target = mine.data?.find((i) => i.slug === slug)
  if (!target) return null
  return (
    <div className="mx-4 mt-6 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] p-4">
      <p className="text-[15px] leading-5 font-semibold">This invoice needs your acceptance</p>
      <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">The issuer may finance it once you accept. You still pay it as usual.</p>
      <Button block variant="secondary" className="mt-3" onClick={() => setOpen(true)}>Accept invoice</Button>
      {open && isWeb() && <TelegramOnlySheet name="Accepting an invoice" why="Accepting an invoice" onClose={() => setOpen(false)} />}
      {open && !isWeb() && (
        <MoneyAction
          intent={['invoice-accept', target.id]}
          title="Accept invoice"
          rows={[{ label: 'Invoice', value: target.reference || target.memo || 'Payment request' }, { label: 'Amount', value: amount }, { label: 'Network', value: `${target.asset} on ${chainName(target.chain)}` }, { label: 'Fee', value: 'None' }]}
          confirmLabel="Accept"
          run={() => bank.acceptInvoice(target.id)}
          onClose={() => { setOpen(false); void mine.refetch() }}
        />
      )}
    </div>
  )
}

/** The "send exactly" block: amount first, then the QR, then copy actions. */
/** Highlights the last six decimals (the unique payment tag) without changing a single digit. */
function tagSplit(text: string, tagged: boolean) {
  const dot = text.indexOf('.')
  if (!tagged || dot < 0 || text.length - dot - 1 < 6) return text
  const cut = text.length - 6
  return <>{text.slice(0, cut)}<span className="rounded-[4px] bg-[var(--bk-accent-wash)] px-px">{text.slice(cut)}</span></>
}

function WalletPay({ inv, req }: { inv: PublicInvoice; req: PaymentRequest }) {
  const sol = req.family === 'solana' ? solanaDecimalAmount(req.uri) : null
  const exact = sol ?? plainDecimal(req.payAmountMinor, inv.decimals)
  const net = inv.chainName || chainName(req.chain)
  return (
    <div>
      <div className="px-4">
        <p className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">Send exactly</p>
        <p className="mt-1 bk-num text-[17px] leading-6 font-medium break-all">{tagSplit(sol ?? formatMinor(req.payAmountMinor, inv.decimals, { maxFrac: inv.decimals }), req.family === 'evm')} <span className="text-[var(--bk-ink-2)]">{inv.symbol}</span></p>
        <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">
          {req.family === 'evm' ? 'Send this exact amount. The last digits identify your payment.' : 'Send this exact amount.'}
        </p>
        <Button block variant="secondary" className="mt-3" icon={<Icon name="copy" size={18} />} onClick={() => void copy(exact, 'Amount copied')}>Copy amount</Button>
      </div>
      <div className="mt-6">
        <QRBlock value={req.qrPayload} address={req.payTo} network={`Only send ${inv.symbol} on ${net} to this address`} onCopy={() => void copy(req.payTo, 'Address copied')} />
      </div>
      <div className="px-4 mt-1 flex justify-center">
        <Button variant="text" onClick={() => void copy(req.uri, 'Payment link copied')}>Copy payment link</Button>
      </div>
      {req.reference && <p className="px-4 mt-2 text-center text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Reference <span className="bk-mono">{req.reference}</span></p>}
    </div>
  )
}

function Loading() {
  return (
    <div role="status" aria-label="Loading invoice" className="px-4 pt-8">
      <Skeleton className="h-3.5 w-24" />
      <Skeleton className="mt-3 h-10 w-56" />
      <Skeleton className="mt-3 h-3.5 w-40" />
      <Skeleton className="mt-8 h-3.5 w-full" />
      <Skeleton className="mt-4 h-3.5 w-full" />
      <Skeleton className="mt-4 h-3.5 w-3/4" />
      <Skeleton className="mt-8 h-[264px] w-[264px] mx-auto !rounded-[20px]" />
    </div>
  )
}

const stamp = (iso: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))

/** Confirmed payments from the server: amount, when, and an explorer link when the payment was on-chain. */
function PaymentsList({ inv }: { inv: PublicInvoice }) {
  const list = inv.payments ?? []
  if (list.length === 0) return null
  return (
    <div className="mt-4" aria-label="Confirmed payments">
      <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Payments received</p>
      {list.map((p, i) => (
        <div key={`${p.confirmedAt}-${i}`} className="flex items-start justify-between gap-3 py-2 border-b border-[var(--bk-line)] last:border-b-0">
          <div className="min-w-0">
            <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{stamp(p.confirmedAt)}</p>
            {p.explorerUrl && /^https:\/\//.test(p.explorerUrl) && <a href={p.explorerUrl} target="_blank" rel="noopener noreferrer" className="bk-focus text-[13px] min-h-[24px] inline-block text-[var(--bk-accent)] font-semibold">View on explorer</a>}
          </div>
          <AmountDisplay minor={p.amountMinor} decimals={inv.decimals} asset={inv.asset} direction="in" />
        </div>
      ))}
    </div>
  )
}

function Hero({ inv, due, overdue, partial }: { inv: PublicInvoice; due: string; overdue: boolean; partial: boolean }) {
  const paid = inv.status === 'paid'
  const voided = inv.status === 'void'
  const closed = !paid && !voided && due === '0'
  const total = isMinor(inv.amountMinor) ? BigInt(inv.amountMinor) : 0n
  const got = isMinor(inv.paidMinor) ? BigInt(inv.paidMinor) : 0n
  const pct = total > 0n ? Number((got * 100n) / total) : 0
  return (
    <div className="px-4 pt-4">
      {paid ? (
        <>
          <span className="grid place-items-center w-12 h-12 rounded-[16px] bg-[var(--bk-in-wash)] text-[var(--bk-in)]"><Icon name="check" size={26} /></span>
          <p className="mt-4 text-[13px] leading-[18px] font-medium text-[var(--bk-in)]">Paid in full{inv.paidAt ? ` · Paid ${stamp(inv.paidAt)}` : ''}</p>
          <AmountDisplay size="lg" minor={inv.amountMinor} decimals={inv.decimals} asset={inv.asset} direction="in" className="mt-1" />
          <p className="mt-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">Thank you. This payment request is settled and nothing more is due.</p>
          <PaymentsList inv={inv} />
        </>
      ) : voided ? (
        <>
          <span className="grid place-items-center w-12 h-12 rounded-[16px] bg-[var(--bk-sunk)] text-[var(--bk-ink-2)]"><Icon name="cross" size={26} /></span>
          <p className="mt-4 text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">Cancelled</p>
          <AmountDisplay size="lg" minor={inv.amountMinor} decimals={inv.decimals} asset={inv.asset} state="failed" className="mt-1" />
          <p className="mt-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">This link was cancelled by the issuer. Nothing is due, and it can no longer be paid.</p>
        </>
      ) : closed ? (
        <>
          <p className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">Not payable</p>
          <AmountDisplay size="lg" minor={inv.amountMinor} decimals={inv.decimals} asset={inv.asset} className="mt-1" />
          <p className="mt-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">This invoice can't be paid right now. Ask the issuer for a new link.</p>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <p className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">{partial ? 'Still due' : 'Amount due'}</p>
            {overdue ? <StatusPill status="overdue" /> : partial ? <StatusPill status="partial" /> : null}
          </div>
          <AmountDisplay size="lg" minor={due} decimals={inv.decimals} asset={inv.asset} className="mt-1" />
          {partial && (
            <>
              <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">
                of <span className="bk-num">{moneyText(inv.amountMinor, inv.decimals, inv.asset)}</span> · <span className="bk-num text-[var(--bk-in)]">{moneyText(inv.paidMinor, inv.decimals, inv.asset)}</span> paid
              </p>
              <div role="progressbar" aria-label="Paid so far" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} className="mt-3 h-1.5 rounded-full bg-[var(--bk-sunk)] overflow-hidden">
                <div className="h-full rounded-full bg-[var(--bk-in)]" style={{ width: `${Math.max(2, pct)}%` }} />
              </div>
              <PaymentsList inv={inv} />
            </>
          )}
          <p className={`mt-3 text-[13px] leading-[18px] ${overdue ? 'text-[var(--bk-pending)]' : 'text-[var(--bk-ink-2)]'}`}>{inv.dueAt ? `${overdue ? 'Was due' : 'Due'} ${fmtDay(inv.dueAt)} · ` : ''}{inv.chainName || chainName(inv.chain)}</p>
        </>
      )}
    </div>
  )
}

function Details({ inv, due }: { inv: PublicInvoice; due: string }) {
  const items = inv.lineItems ?? []
  const mk = (n: number, unit: string) => (BigInt(unit) * BigInt(n)).toString()
  const sum = items.reduce((t, l) => t + BigInt(mk(l.quantity, l.unitAmountMinor)), 0n)
  const total = isMinor(inv.amountMinor) ? BigInt(inv.amountMinor) : null
  const paid = isMinor(inv.paidMinor) ? BigInt(inv.paidMinor) : 0n
  const gap = total === null ? 0n : total - sum
  const m = (v: bigint) => moneyText(v.toString(), inv.decimals, inv.asset)
  const row = (label: string, value: string, strong = false) => <div className={`flex justify-between gap-3 py-1.5 ${strong ? 'font-semibold border-t border-[var(--bk-line-strong)] mt-1 pt-2.5' : ''}`}><span className={strong ? '' : 'text-[var(--bk-ink-2)]'}>{label}</span><span className="bk-num">{value}</span></div>
  return (
    <div className="mt-8">
      {items.length > 0 && <h2 className="px-4 mb-1 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Items</h2>}
      {items.length > 0 && (
        <ul className="px-4">
          {items.map((l, i) => (
            <li key={i} className="flex justify-between gap-3 py-2.5 border-b border-[var(--bk-line)] last:border-b-0 text-[15px] leading-5">
              <span className="min-w-0 break-words">{l.quantity > 1 && <span className="text-[var(--bk-ink-2)]">{l.quantity} × </span>}{l.description}</span>
              <AmountDisplay size="row" minor={mk(l.quantity, l.unitAmountMinor)} decimals={inv.decimals} asset={inv.asset} className="shrink-0" />
            </li>
          ))}
        </ul>
      )}
      {items.length > 0 && total !== null && (
        <div className="mx-4 mt-1 pt-2 border-t border-[var(--bk-line-strong)] text-[15px] leading-5">
          {/* Items, what is already paid and what is due must reconcile on screen. All figures are the server's; the adjustment is shown, never hidden. */}
          {row('Items subtotal', m(sum))}
          {gap !== 0n && row(gap > 0n ? 'Other charges' : 'Adjustment', `${gap > 0n ? '' : '-'}${m(gap < 0n ? -gap : gap)}`)}
          {(gap !== 0n || paid > 0n) && row('Invoice total', m(total))}
          {paid > 0n && row('Already paid', `-${m(paid)}`)}
          {(gap !== 0n || paid > 0n) && inv.status !== 'void' && row('Amount due', moneyText(due, inv.decimals, inv.asset), true)}
          {gap === 0n && paid === 0n && row('Total', m(total), true)}
        </div>
      )}
      <dl className="mt-4 px-4 text-[13px] leading-[18px]">
        <div className="flex justify-between gap-3 py-2 border-t border-[var(--bk-line)]"><dt className="text-[var(--bk-ink-2)]">Network</dt><dd className="font-medium">{inv.chainName || chainName(inv.chain)}</dd></div>
        <div className="flex justify-between gap-3 py-2 border-t border-[var(--bk-line)]"><dt className="text-[var(--bk-ink-2)]">Paid in</dt><dd className="font-medium">{inv.symbol}</dd></div>
        {inv.acceptance?.required && inv.status !== 'paid' && (
          <div className="flex justify-between gap-3 py-2 border-t border-[var(--bk-line)]"><dt className="text-[var(--bk-ink-2)]">Acceptance</dt><dd className="font-medium text-right">{inv.acceptance.acceptedAt ? `Accepted ${fmtDate(inv.acceptance.acceptedAt)}` : 'Waiting for the payer'}</dd></div>
        )}
      </dl>
    </div>
  )
}

/** Public, unauthenticated invoice page: /pay/:slug. */
export function PayInvoice() {
  const { slug = '' } = useParams()
  // Bank APIs only accept Telegram initData (see lib/bankApi.ts), so "signed in" means opened inside Telegram.
  const isAuthenticated = telegramInitData().length > 0
  const q = useQuery({ queryKey: ['public-invoice', slug], queryFn: () => fetchPublicInvoice(slug) as Promise<PublicInvoice>, retry: 1, refetchInterval: (s) => (s.state.data && ['paid', 'void'].includes(s.state.data.status) ? false : 15_000) })
  const inv = q.data
  const notFound = q.isError && q.error instanceof BankApiError && (q.error.status === 404 || q.error.code === 'NOT_FOUND')

  // Remaining balance: the server's amountDueMinor, else derived. Void and paid are 0.
  const derived = inv && isMinor(inv.amountMinor) && isMinor(inv.paidMinor) && BigInt(inv.amountMinor) > BigInt(inv.paidMinor) ? (BigInt(inv.amountMinor) - BigInt(inv.paidMinor)).toString() : '0'
  const due = inv ? (isMinor(inv.amountDueMinor) ? inv.amountDueMinor : derived) : '0'
  const req = inv?.paymentRequest ?? null
  const paidSoFar = !!inv && isMinor(inv.paidMinor) && BigInt(inv.paidMinor) > 0n
  const payable = !!inv && inv.walletCheckout !== 'unavailable' && !['paid', 'void', 'draft', 'cancelled'].includes(inv.status) && due !== '0'
  // The server builds the wallet request from the FULL amount + tag. After a partial payment only offer it if the server says it covers the remaining balance.
  const walletOk = payable && !!req && (!paidSoFar || req.remainingMinor === due)
  const partial = payable && paidSoFar
  const overdue = payable && (inv?.status === 'overdue' || (!!inv?.dueAt && new Date(inv.dueAt).getTime() < Date.now()))
  const accountsQ = useBankAccounts()
  const summaryQ = useSummary()
  const fundedSuwappu = isAuthenticated && !!inv && payable && (accountsQ.data ?? []).some((a) => a.asset === inv.asset && a.chain === inv.chain && a.status === 'active' && (summaryQ.data?.accounts.find((x) => x.id === a.id)?.availableMinor ?? '0') !== '0' && BigInt(summaryQ.data?.accounts.find((x) => x.id === a.id)?.availableMinor ?? '0') >= BigInt(isMinor(due) ? due : '0'))
  const [walletOpen, setWalletOpen] = useState(false)
  const viewState = inv ? (inv.status === 'paid' ? 'paid' : inv.status === 'void' ? 'void' : partial ? 'partial' : payable ? 'open' : 'other') as 'paid' | 'void' | 'partial' | 'open' | 'other' : null
  useEffect(() => { if (viewState) track({ e: 'bank_pay_page_viewed', p: { state: viewState } }) }, [viewState])
  const needsAccept = isAuthenticated && !!inv?.acceptance?.required && !inv.acceptance.acceptedAt

  const suwappu = inv && payable && (
    <section className="mt-10">
      <h2 className="px-4 text-[17px] leading-6 font-semibold">{partial ? 'Pay the rest with Suwappu' : 'Pay with Suwappu'}</h2>
      <div className="px-4 mt-3">
        {isAuthenticated ? (
          <PayFromAccount inv={inv} due={due} onPaid={() => void q.refetch()} />
        ) : (
          <>
            <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mb-3">{partial ? 'The rest can be paid from a Suwappu account. Open this link in Telegram to pay it.' : 'Have Telegram? Open this link there and pay in one tap from your Suwappu account.'}</p>
            <a href={TELEGRAM_BOT_URL} onClick={() => track({ e: 'bank_pay_tapped', p: { method: 'telegram' } })} className="bk-press bk-focus flex h-[52px] w-full items-center justify-center rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] text-[15px] font-semibold">Open in Telegram</a>
          </>
        )}
      </div>
    </section>
  )

  const walletAny = inv && payable && (
    <section className="mt-10">
      <h2 className="px-4 mb-4 text-[17px] leading-6 font-semibold">Pay from any wallet</h2>
      {walletOk && req ? (
        <WalletPay inv={inv} req={req} />
      ) : (
        <div className="mx-4 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] p-4">
          <p className="text-[15px] leading-5 font-semibold">Wallet payment is paused.</p>
          <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">
            {partial ? 'A wallet code would ask for the full amount again. ' : 'A wallet code is not available right now. '}
            Pay {partial ? 'the rest ' : ''}from Suwappu{isAuthenticated ? ' above' : ''} instead.
          </p>
        </div>
      )}
    </section>
  )

  const walletSess = useBankSession()
  const bankWalletPay = inv && walletOk && !partial && bankMode() === 'web' && walletSess.status === 'authed' && walletSess.authMethod === 'wallet' && (
    <Suspense fallback={null}><BankWalletProvider><WalletPaySection inv={inv} /></BankWalletProvider></Suspense>
  )
  const wallet = inv && payable && <>{bankWalletPay}{walletAny}</>

  return (
    <BankShell bare title="Pay invoice">
      <div className="max-w-xl min-[900px]:max-w-[1040px] min-[900px]:px-6 mx-auto w-full" style={{ paddingTop: 'max(16px, env(safe-area-inset-top))', paddingBottom: 'max(72px, calc(env(safe-area-inset-bottom) + 72px))' }}>
        <header className="px-4 flex items-center justify-between">
          <Brand />
          {!inv?.issuerName && <span className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">Payment request</span>}
        </header>

        {q.isLoading && <Loading />}
        {notFound && (
          <div className="mt-10">
            <EmptyState icon="search" title="We can't find this invoice" body="The link may be mistyped, or the issuer removed it. Check it with whoever sent it to you." />
          </div>
        )}
        {q.isError && !notFound && (
          <div className="mt-8">
            <ErrorState what="Couldn't load this invoice." error={q.error} onRetry={() => void q.refetch()} />
          </div>
        )}

        {inv && (
          <>
          <div className="min-[900px]:grid min-[900px]:grid-cols-2 min-[900px]:grid-rows-[auto_1fr] min-[900px]:gap-x-14 min-[900px]:items-start">
            <div className="min-w-0 min-[900px]:col-start-1 min-[900px]:row-start-1">
            {(inv.issuerName || inv.memo) && <div className="px-4 pt-8">
              {inv.issuerName && <p className="text-[17px] leading-6 font-medium text-[var(--bk-ink-2)] break-words">Request from {inv.issuerName}{inv.issuerVerified ? '' : ' · name provided by the requester'}</p>}
              {inv.memo && <h1 className={`${inv.issuerName ? 'mt-1' : ''} text-[17px] leading-6 font-semibold break-words`}>{inv.memo}</h1>}
            </div>}
            <Hero inv={inv} due={due} overdue={overdue} partial={partial} />
            </div>
            <div className="min-w-0 min-[900px]:col-start-2 min-[900px]:row-start-1 min-[900px]:row-span-2 min-[900px]:pt-8 min-[900px]:[&_section:first-of-type]:mt-0">
            {needsAccept && <AcceptBanner slug={inv.slug} amount={`${formatMinor(inv.amountMinor, inv.decimals)} ${inv.symbol}`} />}
            {fundedSuwappu ? <>{suwappu}{!walletOpen ? <div className="px-4 mt-6"><Button variant="text" onClick={() => { track({ e: 'bank_pay_tapped', p: { method: 'wallet' } }); setWalletOpen(true) }}>Pay from another wallet instead</Button></div> : wallet}</> : <>{suwappu}{wallet}</>}
            </div>
            <div className="min-w-0 min-[900px]:col-start-1 min-[900px]:row-start-2"><Details inv={inv} due={due} /></div>
          </div>
            <footer className="mt-12 px-4 flex items-center gap-2 text-[12px] leading-4 text-[var(--bk-ink-2)]">
              <Icon name="lock" size={14} />
              <span>Payment page by Suwappu Bank</span>
            </footer>
          </>
        )}
      </div>
    </BankShell>
  )
}
