import { useEffect, useState, type ReactNode } from 'react'
import QRCode from 'qrcode'
import { Icon } from './Icon'
import { Button } from './Button'
import { Avatar, ListRow } from './ListRow'
import { inputClass } from './Controls'
import { shortAddress } from './money'
import { telegramErrorHaptic, telegramSuccessHaptic } from '../../../lib/telegramHaptics'
import { useMainButton } from './telegram'

type Outcome = 'done' | 'pending' | 'failed'
const MARK: Record<Outcome, { icon: 'check' | 'clock' | 'cross'; cls: string }> = {
  done: { icon: 'check', cls: 'text-[var(--bk-in)] bg-[var(--bk-in-wash)]' },
  pending: { icon: 'clock', cls: 'text-[var(--bk-pending)] bg-[var(--bk-pending-wash)]' },
  failed: { icon: 'cross', cls: 'text-[var(--bk-fail)] bg-[var(--bk-fail-wash)]' },
}

/** Result step of every money flow. Success haptic fires only for a server-confirmed done. */
export function ResultView({ outcome, amount, sentence, tracker, onDone, secondary, primary, onRetry, onEdit }: { outcome: Outcome; amount?: ReactNode; sentence: string; tracker?: ReactNode; onDone: () => void; secondary?: ReactNode; /** Replaces the default primary (e.g. Share); Done becomes a text button. */ primary?: { label: string; onClick: () => void }; /** Failed outcome: Try again goes here instead of onDone. */ onRetry?: () => void; onEdit?: () => void }) {
  useEffect(() => { if (outcome === 'done') telegramSuccessHaptic(); if (outcome === 'failed') telegramErrorHaptic() }, [outcome])
  const pri = outcome === 'failed' ? { label: 'Try again', onClick: onRetry ?? onDone } : primary ?? { label: 'Done', onClick: onDone }
  const native = useMainButton({ text: pri.label, onClick: pri.onClick })
  const m = MARK[outcome]
  return (
    <div className="px-4 pt-12 pb-8 flex flex-col">
      <span className={`w-16 h-16 rounded-[20px] grid place-items-center ${m.cls}`}><Icon name={m.icon} size={32} /></span>
      {amount && <div className="mt-6">{amount}</div>}
      <p className="mt-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)] max-w-[34ch]">{sentence}</p>
      {tracker && <div className="mt-6">{tracker}</div>}
      <div className="mt-8 flex flex-col gap-1">
        {!native && <Button block onClick={pri.onClick}>{pri.label}</Button>}
        {outcome === 'failed' && onEdit && <Button variant="text" onClick={onEdit} className="self-center">Edit</Button>}
        {outcome !== 'failed' && primary && <Button variant="text" onClick={onDone} className="self-center">Done</Button>}
        {secondary}
      </div>
    </div>
  )
}

export interface Recipient { id: string; name: string; handle?: string; address?: string }
export type RecipientKind = 'username' | 'phone' | 'address' | 'name'
export function detectRecipient(q: string): RecipientKind {
  const s = q.trim()
  if (/^0x[0-9a-fA-F]{6,}$/.test(s) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return 'address'
  if (/^\+?[\d\s()-]{7,}$/.test(s)) return 'phone'
  if (s.startsWith('@')) return 'username'
  return 'name'
}

/** One search field that detects username / phone / address; recent and saved below; claim link as the last row. */
export function RecipientPicker({ recent = [], saved = [], onPick, onClaimLink }: { recent?: Recipient[]; saved?: Recipient[]; onPick: (q: string, kind: RecipientKind, r?: Recipient) => void; onClaimLink: () => void }) {
  const [q, setQ] = useState('')
  const kind = detectRecipient(q)
  const f = (r: Recipient) => !q || `${r.name} ${r.handle ?? ''} ${r.address ?? ''}`.toLowerCase().includes(q.toLowerCase().replace(/^@/, ''))
  const hint = { username: 'Telegram username', phone: 'Phone number', address: 'Wallet address', name: 'Search' }[kind]
  return (
    <div className="flex flex-col">
      <div className="px-4 relative">
        <Icon name="search" size={18} className="absolute left-7 top-1/2 -translate-y-1/2 text-[var(--bk-ink-3)]" />
        <input aria-label="Recipient" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => {
          // Enter picks what the field shows: a detected handle/address/phone, else the first matching recent or saved person.
          if (e.key !== 'Enter' || !q.trim()) return
          const first = [...recent, ...saved].find(f)
          if (kind !== 'name') { e.preventDefault(); onPick(q.trim(), kind) } else if (first) { e.preventDefault(); onPick(first.handle ?? first.address ?? first.name, first.handle ? 'username' : 'address', first) }
        }} placeholder="Name, @username, phone or address" className={`${inputClass} pl-10`} autoComplete="off" autoCapitalize="off" spellCheck={false} />
      </div>
      {q.trim() && kind !== 'name' && (
        <ListRow onClick={() => onPick(q.trim(), kind)} leading={<Avatar icon={kind === 'address' ? 'link' : 'send'} />} title={kind === 'address' ? shortAddress(q.trim()) : q.trim()} meta={`Send to this ${hint.toLowerCase()}`} chevron />
      )}
      {recent.filter(f).length > 0 && <p className="px-4 pt-5 pb-1 text-[13px] font-semibold text-[var(--bk-ink-2)]">Recent</p>}
      {recent.filter(f).map((r) => <ListRow key={r.id} onClick={() => onPick(r.handle ?? r.address ?? r.name, r.handle ? 'username' : 'address', r)} leading={<Avatar text={r.name} />} title={r.name} meta={r.handle ?? (r.address ? shortAddress(r.address) : undefined)} />)}
      {saved.filter(f).length > 0 && <p className="px-4 pt-5 pb-1 text-[13px] font-semibold text-[var(--bk-ink-2)]">Saved</p>}
      {saved.filter(f).map((r) => <ListRow key={r.id} onClick={() => onPick(r.handle ?? r.address ?? r.name, r.handle ? 'username' : 'address', r)} leading={<Avatar text={r.name} />} title={r.name} meta={r.handle ?? (r.address ? shortAddress(r.address) : undefined)} />)}
      <div className="mt-4 border-t border-[var(--bk-line)]">
        <ListRow onClick={onClaimLink} leading={<Avatar icon="link" />} title="Send as a claim link" meta="Share it in any chat. Bind it to a username for safety." chevron />
      </div>
    </div>
  )
}

/** Cream QR surface with the address grouped in fours and the network warning. */
/** Scannable cream tile. `logo` puts the brand mark in the middle (needs the high correction level). */
export function QRTile({ value, label, size = 232, logo = false }: { value: string; label: string; size?: number; logo?: boolean }) {
  const [svg, setSvg] = useState('')
  useEffect(() => {
    let live = true
    QRCode.toString(value, { type: 'svg', margin: 0, errorCorrectionLevel: logo ? 'H' : 'M', color: { dark: '#0A0B0F', light: '#FAF3E6' } }).then((s) => live && setSvg(s)).catch(() => live && setSvg(''))
    return () => { live = false }
  }, [value, logo])
  return (
    <div className="relative rounded-[var(--bk-r-surface)] bg-[var(--bk-cream)] p-4">
      <div role="img" aria-label={label} style={{ width: size, height: size }} className="[&>svg]:w-full [&>svg]:h-full" dangerouslySetInnerHTML={{ __html: svg }} />
      {logo && (
        <span aria-hidden className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-11 h-11 rounded-[12px] bg-[var(--bk-cream)] grid place-items-center">
          <span className="w-8 h-8 rounded-full bg-[var(--bk-accent)] shadow-[inset_0_-3px_0_rgba(0,0,0,0.15)] relative"><span className="absolute -top-1 left-1/2 -translate-x-1/2 w-3 h-2 rounded-t-full bg-[var(--bk-in)]" /></span>
        </span>
      )}
    </div>
  )
}

export function QRBlock({ value, address, network, onCopy, onShare }: { value: string; address: string; network: string; onCopy?: () => void; onShare?: () => void }) {
  // Even lines (two, or three for long addresses) so no line hangs with a couple of characters.
  const n = address.length > 48 ? 3 : 2
  const per = Math.ceil(address.length / n)
  const lines = Array.from({ length: n }, (_, i) => address.slice(i * per, (i + 1) * per)).filter(Boolean)
  return (
    <div className="mx-4 flex flex-col items-center">
      <QRTile value={value} label={`QR code for ${address}`} logo />
      <p className="mt-4 bk-mono text-[13px] leading-5 text-center text-[var(--bk-ink)]" aria-label={address}>{lines.map((l, i) => <span key={i} aria-hidden className="block">{l}</span>)}</p>
      <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)] text-center">{network}</p>
      <div className="mt-3 flex gap-2">
        {onCopy && <Button variant="secondary" icon={<Icon name="copy" size={18} />} onClick={onCopy} className="!h-11">Copy</Button>}
        {onShare && <Button variant="secondary" icon={<Icon name="share" size={18} />} onClick={onShare} className="!h-11">Share</Button>}
      </div>
    </div>
  )
}

/** In-page primary fallback when Telegram's MainButton is not available. */
export function StickyAction({ children }: { children: ReactNode }) {
  return <div className="sticky bottom-0 z-10 px-4 pt-3 bg-gradient-to-t from-[var(--bk-canvas)] via-[var(--bk-canvas)] to-transparent" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>{children}</div>
}
