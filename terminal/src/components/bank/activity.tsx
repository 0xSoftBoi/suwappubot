import { useState } from 'react'
import { a11yToast } from '@/lib/a11yToast'
import type { BankAccount, BankAsset, BankTransfer, LedgerEntry } from '../../lib/bankApi'
import { AmountDisplay, Button, ReviewRow, Sheet, TransactionRow, amountParts, chainName, rowTime, shortAddress, statusLabel, type Direction, type IconName } from './ui'

/** Decimals for a transfer's asset, from the user's accounts first, then the asset catalogue. null when unknown (renders "--"). */
export function decimalsFor(asset: string, chain: string, accounts?: BankAccount[], assets?: BankAsset[]): number | null {
  return accounts?.find((a) => a.asset === asset && a.chain === chain)?.decimals ?? assets?.find((a) => a.symbol === asset && a.chain === chain)?.decimals ?? null
}

const TITLES: Record<string, [out: string, inn: string, icon?: IconName]> = {
  internal: ['Sent', 'Received'], send: ['Sent', 'Received'], receive: ['Sent', 'Received'],
  onchain: ['Sent to address', 'Received', 'link'], remittance: ['Sent by link', 'Claimed'], earn: ['Moved to savings', 'Moved from savings', 'earn'],
  credit: ['Repaid', 'Borrowed', 'borrow'], card: ['Card payment', 'Card refund', 'card'], fx: ['Converted', 'Converted', 'convert'],
  payout: ['Payout', 'Payout'], payroll: ['Payroll', 'Payroll', 'people'], escrow: ['Held in escrow', 'Released from escrow'], virtual: ['Sent', 'Added from a bank', 'bank'],
}

export interface TransferView { title: string; direction: Direction; icon?: IconName; own: boolean; /** what kind of movement it was, for the meta line */ kind: string }

const TECHNICAL = /_|minor|upstream|undefined|\[|\{|0x[0-9a-f]{6,}/i
const note = (t: BankTransfer) => { const m = t.memo?.trim(); return m && m.length <= 40 && !TECHNICAL.test(m) ? m : null }

/** Human title and direction from the real transfer + the user's account ids. Titled by the other party where the data carries one. */
export function describeTransfer(t: BankTransfer, mine: Set<string>, accounts?: BankAccount[]): TransferView {
  const from = !!t.fromAccount && mine.has(t.fromAccount)
  const to = !!t.toAccount && mine.has(t.toAccount)
  const own = from && to
  const direction: Direction = own ? (t.type === 'receive' ? 'in' : 'out') : to ? 'in' : 'out'
  const row = TITLES[t.type] ?? ['Sent', 'Received']
  const kind = direction === 'out' ? row[0] : row[1]
  const label = (id?: string | null) => (id ? accounts?.find((a) => a.id === id)?.label || undefined : undefined)
  const memo = note(t)
  if (t.type === 'earn') return { title: direction === 'out' ? 'To savings vault' : 'From savings vault', direction, icon: row[2], own, kind: 'Savings' }
  if (own) {
    const f = label(t.fromAccount), d = label(t.toAccount)
    return { title: f && d && f !== d ? `${f} to ${d}` : 'Between your accounts', direction, icon: 'convert', own, kind: 'Your accounts' }
  }
  if (t.type === 'card') return { title: memo ? `Card at ${memo}` : direction === 'out' ? 'Card payment' : 'Card refund', direction, icon: row[2], own, kind }
  const addr = t.toExternal?.address
  if (memo) return { title: memo, direction, icon: row[2], own, kind: addr && direction === 'out' ? `${kind} to ${shortAddress(addr)}` : kind }
  if (t.type === 'remittance') return { title: direction === 'out' ? 'To a claim link' : 'From a claim link', direction, icon: row[2], own, kind }
  if (t.type === 'virtual' && direction === 'in') return { title: 'From a bank', direction, icon: row[2], own, kind }
  const title = direction === 'out' && addr ? `To ${shortAddress(addr)}` : kind
  return { title, direction, icon: row[2], own, kind }
}

export function TransferRow({ t, mine, decimals, accounts, onOpen }: { t: BankTransfer; mine: Set<string>; decimals: number | null; accounts?: BankAccount[]; onOpen: () => void }) {
  const v = describeTransfer(t, mine, accounts)
  const reason = t.status === 'failed' && t.failureReason && !TECHNICAL.test(t.failureReason) ? t.failureReason : null
  const meta = reason ? `Failed · ${reason}` : v.title === v.kind ? rowTime(t.createdAt) : `${v.kind} · ${rowTime(t.createdAt)}`
  return (
    <TransactionRow title={v.title} meta={meta} minor={t.amountMinor} decimals={decimals} asset={t.asset} direction={v.direction} status={t.status} icon={v.icon} onClick={onOpen} />
  )
}

const when = (iso: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))

/** Detail sheet: the amount at full precision on demand, status in words, and the references. */
export function TransferDetail({ t, mine, decimals, accounts, onClose }: { t: BankTransfer; mine: Set<string>; decimals: number | null; accounts?: BankAccount[]; onClose: () => void }) {
  const [exact, setExact] = useState(false)
  const v = describeTransfer(t, mine, accounts)
  const label = (id?: string | null) => (id ? accounts?.find((a) => a.id === id)?.label || undefined : undefined)
  const copy = async (s: string) => { try { await navigator.clipboard.writeText(s); a11yToast.success('Copied') } catch { a11yToast.error('Could not copy. Select the text and copy it manually.') } }
  return (
    <Sheet title={v.title} onClose={onClose}>
      <div className="pb-3 flex flex-col items-start gap-1">
        <AmountDisplay size="lg" minor={t.amountMinor} decimals={decimals} asset={t.asset} full={exact} />
        <Button variant="text" onClick={() => setExact((x) => !x)} className="!-ml-2 !min-h-[36px]">{exact ? 'Show rounded amount' : 'Show exact amount'}</Button>
      </div>
      <ReviewRow label="Status" value={statusLabel(t.status) ?? 'Complete'} />
      <ReviewRow label="Date" value={when(t.createdAt)} />
      <ReviewRow label="Network" value={chainName(t.chain)} />
      {label(t.fromAccount) && <ReviewRow label="From" value={label(t.fromAccount)} />}
      {label(t.toAccount) && <ReviewRow label="To" value={label(t.toAccount)} />}
      {t.toExternal?.address && <ReviewRow label="To address" value={<span className="bk-mono text-[13px] break-all">{t.toExternal.address}</span>} />}
      {t.memo && !TECHNICAL.test(t.memo) && <ReviewRow label="Note" value={t.memo} />}
      {t.status === 'failed' && t.failureReason && !TECHNICAL.test(t.failureReason) && <ReviewRow label="Reason" value={t.failureReason} />}
      {t.txHash && <ReviewRow label="Transaction" value={<button type="button" onClick={() => void copy(t.txHash as string)} className="bk-focus bk-mono text-[13px] min-h-[24px]">{shortAddress(t.txHash)}</button>} />}
    </Sheet>
  )
}

/** Statement entry row (ledger leg) with a human title. */
/** `title0` is the joined transfer title (counterparty) when the caller has the transfer; running balance stays out of the row. */
export function LedgerRow({ e, decimals, title0, onOpen }: { e: LedgerEntry; decimals: number | null; title0?: string; onOpen?: () => void }) {
  const credit = e.direction === 'credit'
  const phase = e.phase === 'fee' ? 'Fee' : null
  const title = phase ?? title0 ?? (credit ? 'Money in' : 'Money out')
  return <TransactionRow title={title} meta={rowTime(e.createdAt)} minor={e.amountMinor} decimals={decimals} asset={e.asset} direction={credit ? 'in' : 'out'} avatar={credit ? 'In' : 'Out'} icon={credit ? 'receive' : 'send'} onClick={onOpen} />
}

export function balanceText(minor: string, decimals: number | null, asset: string): string {
  const p = amountParts(minor, decimals, asset)
  return p ? `${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''}${p.code ? ' ' + p.code : ''}` : '--'
}
