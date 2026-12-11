import { useEffect, useState, type ReactNode } from 'react'
import type { RecipientAccountPublic } from '../../lib/bankApi'
import { useRecentRecipients, useResolveRecipient } from '../../hooks/bank/useBankData'
import { Avatar, Button, ErrorState, Icon, ListRow, Skeleton, inputClass, shortAddress } from './ui'

/** What a resolved recipient gives the caller. Only fields the server returns for paying. */
export type PickedRecipient =
  | { kind: 'user'; handle: string; displayName: string; firstTime: boolean; accounts: RecipientAccountPublic[]; userId?: string; recipientRef?: string }
  | { kind: 'address'; address: string; firstTime: boolean }

const HANDLE = /^@?[A-Za-z0-9_]{3,64}$/

/** What the server will accept. Digits-only text (a Telegram id) is not looked up. */
export function lookupKind(raw: string): 'handle' | 'address' | null {
  const s = raw.trim()
  if (!s || /\s/.test(s)) return null
  if (/^0x[0-9a-fA-F]{40}$/.test(s) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return 'address'
  if (/^\d+$/.test(s.replace(/^@/, ''))) return null
  return HANDLE.test(s) ? 'handle' : null
}

function useDebounced<T>(v: T, ms: number): T {
  const [d, setD] = useState(v)
  useEffect(() => { const t = setTimeout(() => setD(v), ms); return () => clearTimeout(t) }, [v, ms])
  return d
}

/**
 * Recipient lookup: one field, debounced exact-match resolve, recents. States: resolving, found, not found (claim link offer), error.
 * `children` render under the results (extra rows the screen wants, such as "Send as a claim link").
 */
export function RecipientSearch({ value, onChange, onPick, onClaim, allowAddress = true, placeholder = 'Name, @username or address', label = 'Recipient', autoFocus = false, children }: {
  value: string; onChange: (v: string) => void; onPick: (r: PickedRecipient) => void; onClaim?: (prefill?: string) => void
  allowAddress?: boolean; placeholder?: string; label?: string; autoFocus?: boolean
  /** Extra rows under the results. Hidden while a not-found message is up, so the claim-link offer is never doubled. */
  children?: ReactNode
}) {
  const trimmed = value.trim()
  const settled = useDebounced(trimmed, 350)
  const kind = lookupKind(trimmed)
  const usable = kind === 'handle' || (kind === 'address' && allowAddress)
  const q = useResolveRecipient(usable && settled === trimmed ? settled : '')
  const recents = useRecentRecipients()
  const waiting = usable && (settled !== trimmed || q.isFetching)
  const r = q.data
  const showResult = usable && settled === trimmed
  const notFound = showResult && !waiting && !!r && !r.found
  // Enter picks the resolved match shown below the field (same pick the row's click makes).
  const onEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || !showResult || waiting || !r?.found) return
    e.preventDefault()
    if (r.kind === 'user') onPick({ kind: 'user', handle: (r.handle ?? trimmed).replace(/^@/, ''), displayName: r.displayName, firstTime: r.firstTime, accounts: r.accounts ?? [], userId: r.userId, recipientRef: r.recipientRef })
    else if (r.kind === 'address') onPick({ kind: 'address', address: r.address ?? trimmed, firstTime: r.firstTime })
  }
  return (
    <div>
      <div className="px-4 relative">
        <Icon name="search" size={18} className="absolute left-7 top-1/2 -translate-y-1/2 text-[var(--bk-ink-3)]" />
        <input aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={onEnter} placeholder={placeholder} className={`${inputClass} pl-10`} autoComplete="off" autoCapitalize="off" spellCheck={false} enterKeyHint="search" autoFocus={autoFocus} />
      </div>
      {trimmed !== '' && !usable && <p className="px-4 pt-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{/^\d+$/.test(trimmed.replace(/^@/, '')) ? 'Enter a Suwappu @username or a wallet address. Phone numbers and ids can\'t be looked up.' : allowAddress ? 'Enter a Suwappu @username or a wallet address.' : 'Enter a Suwappu @username.'}</p>}
      {waiting && (
        <div role="status" aria-label="Looking up" className="flex items-center gap-3 h-[60px] px-4">
          <Skeleton className="w-10 h-10 !rounded-[12px]" /><span className="flex-1 space-y-2"><Skeleton className="h-3.5 w-2/5" /><Skeleton className="h-3 w-1/4" /></span>
        </div>
      )}
      {showResult && !waiting && q.isError && <ErrorState what="Couldn't look that up." error={q.error} onRetry={() => void q.refetch()} />}
      {showResult && !waiting && r?.found && r.kind === 'user' && (
        <ListRow
          onClick={() => onPick({ kind: 'user', handle: (r.handle ?? trimmed).replace(/^@/, ''), displayName: r.displayName, firstTime: r.firstTime, accounts: r.accounts ?? [], userId: r.userId, recipientRef: r.recipientRef })}
          leading={<Avatar text={r.displayName} />} title={r.displayName}
          meta={<>{r.handle ? `@${r.handle}` : 'On Suwappu'}{r.firstTime ? <span className="text-[var(--bk-pending)]"> · First time sending</span> : <span> · You've sent to them before</span>}</>} chevron />
      )}
      {showResult && !waiting && r?.found && r.kind === 'address' && (
        <ListRow onClick={() => onPick({ kind: 'address', address: r.address ?? trimmed, firstTime: r.firstTime })} leading={<Avatar icon="link" />} title={shortAddress(r.address ?? trimmed)}
          meta={<>Wallet address{r.firstTime && <span className="text-[var(--bk-pending)]"> · First time sending</span>}</>} chevron />
      )}
      {showResult && !waiting && r && !r.found && (
        <div className="px-4 pt-3">
          <p className="text-[15px] leading-5 font-medium">{kind === 'handle' ? "We couldn't find that username" : "That address couldn't be checked"}</p>
          <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{kind === 'handle' ? "They may not be on Suwappu yet. You can send a claim link they open in Telegram." : 'Check every character and try again.'}</p>
          {kind === 'handle' && onClaim && <div className="-ml-2"><Button variant="text" onClick={() => onClaim(trimmed.replace(/^@/, ''))}>Send a claim link</Button></div>}
        </div>
      )}
      {trimmed === '' && (recents.data?.length ?? 0) > 0 && (
        <>
          <p className="px-4 pt-6 pb-1 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Recent</p>
          {(recents.data ?? []).filter((x) => allowAddress || x.kind === 'user').map((x) => (
            <ListRow key={`${x.kind}${x.handle ?? x.address}`}
              onClick={() => (x.kind === 'user' && x.handle ? onPick({ kind: 'user', handle: x.handle, displayName: x.name, firstTime: false, accounts: [], userId: x.userId, recipientRef: x.recipientRef }) : x.address ? onPick({ kind: 'address', address: x.address, firstTime: false }) : undefined)}
              leading={<Avatar text={x.name} icon={x.kind === 'address' ? 'link' : undefined} />} title={x.kind === 'address' && x.address ? shortAddress(x.address) : x.name}
              meta={x.handle ? `@${x.handle}` : 'Sent before'} />
          ))}
        </>
      )}
      {!notFound && children}
      {trimmed === '' && recents.isError && <p className="px-4 pt-4 text-[13px] text-[var(--bk-ink-3)]">Recent recipients couldn't be loaded.</p>}
    </div>
  )
}
