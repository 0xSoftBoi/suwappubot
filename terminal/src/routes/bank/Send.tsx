import { useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation } from '@tanstack/react-query'
import { QRCodeSVG } from '../../lib/QRCodeSVG'
import { BankApiError, bank, parseToMinor, cmpMinor, str, transferIdOf, type BankAccount } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { useClaimPreview, useExternalAccounts, useRemittances } from '../../hooks/bank/useBankDomains'
import { isTelegramId, isTelegramUsername } from '../../lib/bankValidate'
import { BankShell } from '../../components/bank/BankShell'
import { AccountPickerSheet, AccountSelect, accountName } from '../../components/bank/AccountSelect'
import { CheapestChainHint } from '../../components/bank/CheapestChainHint'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { humanError, humanizeKey } from '../../components/bank/humanError'
import { hash } from '../../hooks/bank/useIdempotencyKey'
import { exactMoneyText, moneyText } from '../../components/bank/format'
import { copyText, shareToTelegram } from '../../components/bank/share'
import {
  AmountDisplay, AmountInput, Avatar, Button, EmptyState, ErrorState, Field, Icon, ListRow, Segmented, Sheet, Skeleton, StickyAction,
  chainName, detectRecipient, inputClass, shortAddress, useClosingConfirmation, useMainButton,
} from '../../components/bank/ui'

type Step = 'who' | 'claim' | 'amount'
type Target = { kind: 'user'; username: string } | { kind: 'address'; address: string } | { kind: 'claim' }

const HANDLE = /^@?\w{1,64}$/
/** Classifies what was typed in the one recipient field. Wallet addresses keep the old rule: no spaces and 20+ characters. */
function classify(raw: string): 'empty' | 'phone' | 'address' | 'username' | 'unknown' {
  const s = raw.trim()
  if (!s) return 'empty'
  if (detectRecipient(s) === 'phone' && s.replace(/\D/g, '').length <= 15) return 'phone'
  if (!/\s/.test(s) && !s.startsWith('@') && s.length >= 20) return 'address'
  if (HANDLE.test(s)) return 'username'
  return 'unknown'
}

const dayMonth = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

// --------------------------------------------------------------------------- Send

function RecipientBlock({ target, claimLabel }: { target: Target; claimLabel: string }) {
  const [full, setFull] = useState(false)
  if (target.kind === 'address') {
    return (
      <button type="button" onClick={() => setFull((x) => !x)} aria-expanded={full} className="bk-focus w-full text-left flex items-start gap-3 py-2 min-h-[44px]">
        <Avatar icon="link" />
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] leading-5 font-medium">Wallet address</span>
          <span className={`block bk-mono text-[13px] leading-[18px] text-[var(--bk-ink-2)] ${full ? 'break-all' : ''}`}>{full ? target.address : shortAddress(target.address)}</span>
        </span>
        <span className="text-[13px] text-[var(--bk-accent)] font-semibold pt-0.5">{full ? 'Hide' : 'Show all'}</span>
      </button>
    )
  }
  return (
    <div className="flex items-center gap-3 py-2 min-h-[44px]">
      <Avatar text={target.kind === 'user' ? target.username : undefined} icon={target.kind === 'claim' ? 'link' : undefined} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] leading-5 font-medium">{target.kind === 'user' ? `@${target.username}` : 'Claim link'}</span>
        <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{target.kind === 'user' ? 'Suwappu user on Telegram' : claimLabel}</span>
      </span>
    </div>
  )
}

/** Result block for a claim link: QR, expiry, who can claim, Copy and Share. Shown in the ResultView tracker slot. */
function ClaimLinkResult({ link, bound, who, expires, amountText }: { link: string; bound: boolean; who: string; expires?: string | null; amountText: string }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-[var(--bk-r-surface)] bg-[var(--bk-cream)] p-3 self-start"><QRCodeSVG value={link} size={140} /></div>
      <div className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">
        <p className={bound ? '' : 'text-[var(--bk-pending)]'}>{bound ? `Only ${who} can claim it.` : 'Anyone who has this link can claim the money. Share it only with the person you mean.'}</p>
        {expires && <p className="mt-1">Expires {dayMonth(expires)}. Unclaimed money comes back to you.</p>}
      </div>
      <p className="bk-mono text-[12px] leading-4 text-[var(--bk-ink-2)] break-all line-clamp-2" aria-label="Claim link">{link}</p>
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1 !px-3" icon={<Icon name="share" size={18} />} onClick={() => shareToTelegram(`I sent you ${amountText} on Suwappu. Open this link to claim it.`, link)}>Share to chat</Button>
        <Button variant="secondary" className="flex-1 !px-3" icon={<Icon name="copy" size={18} />} onClick={() => void copyText(link, 'Link copied')}>Copy link</Button>
      </div>
    </div>
  )
}

export function Send() {
  const nav = useNavigate()
  const accounts = useBankAccounts()
  const history = useRemittances()
  const list = accounts.data ?? []
  const [step, setStep] = useState<Step>('who')
  const [target, setTarget] = useState<Target | null>(null)
  const [query, setQuery] = useState('')
  const [fromSel, setFromSel] = useState('')
  const [amount, setAmount] = useState('')
  const [memo, setMemo] = useState('')
  const [noteOpen, setNoteOpen] = useState(false)
  const [claimTo, setClaimTo] = useState('')
  const [openLink, setOpenLink] = useState(false)
  const [review, setReview] = useState(false)
  const [picking, setPicking] = useState(false)
  const [notFound, setNotFound] = useState(false)
  const sent = useRef(false)

  const from = fromSel || (list.find((x) => cmpMinor(x.balanceMinor, '0') > 0) ?? list[0])?.id || ''
  const acct: BankAccount | undefined = list.find((a) => a.id === from)
  const amountMinor = acct?.decimals != null ? parseToMinor(amount, acct.decimals) : null

  // Claim links: default to a named claimant (server binds the link to that Telegram identity); an open bearer link is an explicit opt-in.
  const claimRaw = claimTo.trim().replace(/^@/, '')
  const claimIsId = isTelegramId(claimRaw)
  const claimValid = claimIsId || isTelegramUsername(claimRaw)
  const claimBound = target?.kind === 'claim' && !openLink
  const claimRecipient = claimIsId ? { kind: 'claim' as const, telegramId: Number(claimRaw) } : { kind: 'claim' as const, username: claimRaw }
  const kind = target?.kind ?? 'user'
  const username = target?.kind === 'user' ? target.username : ''
  const address = target?.kind === 'address' ? target.address : ''
  const recipient = target?.kind === 'user' ? { kind: 'user' as const, username } : target?.kind === 'address' ? { kind: 'address' as const, address: address.trim() } : claimBound ? claimRecipient : { kind: 'claim' as const }
  const recipientOk = target?.kind === 'user' ? username.length > 0 : target?.kind === 'address' ? address.trim().length >= 20 : target?.kind === 'claim' ? openLink || claimValid : false
  const who = claimIsId ? `Telegram id ${claimRaw}` : `@${claimRaw}`
  // Same intent (even after closing/reopening the review sheet) => same key; any input change => new key. Ids and exact base units only.
  const sendIntent = ['send', kind, from, acct?.asset, amountMinor, username, address.trim(), memo.trim(), claimBound ? claimRaw.toLowerCase() : 'open'] as const
  useClosingConfirmation(amount !== '' || query !== '')

  const quote = useMutation({ mutationFn: () => bank.remitQuote({ fromAccountId: from, amountMinor: amountMinor as string }) })
  const q = quote.data as Record<string, unknown> | undefined
  const canReview = !!acct && !!amountMinor && recipientOk && !quote.isPending
  const doReview = () => quote.mutate(undefined, { onSuccess: () => { setNotFound(false); setReview(true) } })

  const goBack = () => {
    if (step === 'amount') { setStep(target?.kind === 'claim' ? 'claim' : 'who'); return }
    if (step === 'claim') { setStep('who'); return }
    nav('/bank')
  }
  const done = () => { sent.current = false; setReview(false); quote.reset(); setAmount(''); nav('/bank') }

  // Recent recipients from past sends (username-like references only).
  const recent = useMemo(() => {
    const seen = new Set<string>()
    const out: Array<{ ref: string; at: string; kind: 'user' | 'address' }> = []
    for (const r of history.data?.sent ?? []) {
      const ref = (r.recipientRef ?? '').replace(/^@/, '')
      if (!ref || seen.has(ref.toLowerCase())) continue
      if (r.recipientType === 'user' && HANDLE.test(ref) && !/^\d+$/.test(ref)) { seen.add(ref.toLowerCase()); out.push({ ref, at: r.createdAt, kind: 'user' }) }
      else if (r.recipientType === 'address' && ref.length >= 20) { seen.add(ref.toLowerCase()); out.push({ ref, at: r.createdAt, kind: 'address' }) }
    }
    return out.slice(0, 4)
  }, [history.data])
  const seenBefore = (t: Target | null) => {
    const refs = (history.data?.sent ?? []).map((r) => (r.recipientRef ?? '').replace(/^@/, '').toLowerCase())
    if (t?.kind === 'user') return refs.includes(t.username.toLowerCase())
    if (t?.kind === 'address') return refs.includes(t.address.trim().toLowerCase())
    return true
  }
  const firstTime = target?.kind === 'address' ? !seenBefore(target) : target?.kind === 'user' ? history.isSuccess && !seenBefore(target) : false

  const pickUser = (u: string) => { setTarget({ kind: 'user', username: u.replace(/^@/, '').trim() }); setNotFound(false); setStep('amount') }
  const pickAddress = (a: string) => { setTarget({ kind: 'address', address: a.trim() }); setStep('amount') }
  const startClaim = (prefill?: string) => { setTarget({ kind: 'claim' }); if (prefill) { setClaimTo(prefill); setOpenLink(false) } setStep('claim') }

  const kindOfQuery = classify(query)

  // Telegram's MainButton drives the step's primary action; the in-page button is the fallback outside Telegram.
  const primary = step === 'amount'
    ? { text: 'Review', onClick: doReview, enabled: canReview, loading: quote.isPending }
    : step === 'claim'
      ? { text: 'Continue', onClick: () => setStep('amount'), enabled: openLink || claimValid }
      : null
  const native = useMainButton(list.length > 0 && !review ? primary : null)

  const amountText = exactMoneyText(amountMinor, acct?.decimals, acct?.asset)
  const claimLabel = claimBound ? `Only ${who} can claim` : 'Anyone with the link can claim'
  const rows = useMemo(() => {
    if (!acct) return []
    const dec = acct.decimals
    const fee = q && str(q.feeMinor) !== undefined ? moneyText(str(q.feeMinor), dec, acct.asset) : null
    const gets = q && str(q.receiveAmountMinor) ? moneyText(str(q.receiveAmountMinor), dec, acct.asset) : null
    const eta = str(q?.eta)
    return [
      { label: 'From', value: `${accountName(acct)} · ${acct.asset} on ${chainName(acct.chain)}` },
      ...(fee ? [{ label: 'Fee', value: fee }] : []),
      ...(gets ? [{ label: kind === 'claim' ? 'Claimer gets' : 'They get', value: gets }] : []),
      ...(eta && !/_/.test(eta) ? [{ label: 'Arrives', value: eta }] : []),
      { label: 'Network', value: chainName(acct.chain) },
      ...(kind === 'claim' ? [{ label: 'If unclaimed', value: 'Returned to you' }] : []),
      ...(memo.trim() ? [{ label: 'Note', value: memo.trim() }] : []),
    ]
  }, [acct, q, kind, memo])

  const warning = firstTime
    ? target?.kind === 'address'
      ? 'First time sending to this address. Check every character. Transfers to a wrong address cannot be undone.'
      : `First time sending to @${username}. Check the username before you send.`
    : kind === 'claim' && !claimBound
      ? 'Open link: whoever opens it first gets the money, so a forwarded or leaked link can be claimed by someone else.'
      : undefined

  const body = (() => {
    if (accounts.isLoading) return <div className="px-4 pt-3 space-y-3" role="status" aria-label="Loading"><Skeleton className="h-12 w-full" /><Skeleton className="h-14 w-full" /><Skeleton className="h-14 w-full" /></div>
    if (accounts.isError) return <ErrorState what="Couldn't load your accounts." error={accounts.error} onRetry={() => void accounts.refetch()} />
    if (list.length === 0) return <EmptyState icon="bank" title="You need an account to send from" body="Open an account on the home screen, add money, and then send to anyone on Telegram." action={<Button variant="text" onClick={() => nav('/bank')}>Go to home</Button>} />

    if (step === 'who') {
      return (
        <div>
          <div className="px-4 relative">
            <Icon name="search" size={18} className="absolute left-7 top-1/2 -translate-y-1/2 text-[var(--bk-ink-3)]" />
            <input
              aria-label="Recipient" autoFocus={false} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, @username, phone or address"
              className={`${inputClass} pl-10`} autoComplete="off" autoCapitalize="off" spellCheck={false} enterKeyHint="go"
              onKeyDown={(e) => { if (e.key === 'Enter') { if (kindOfQuery === 'username') pickUser(query); else if (kindOfQuery === 'address') pickAddress(query) } }}
            />
          </div>
          {kindOfQuery === 'username' && <ListRow onClick={() => pickUser(query)} leading={<Avatar text={query} />} title={`@${query.trim().replace(/^@/, '')}`} meta="Send to this Telegram user" chevron />}
          {kindOfQuery === 'address' && <ListRow onClick={() => pickAddress(query)} leading={<Avatar icon="link" />} title={shortAddress(query.trim())} meta="Send to this wallet address" chevron />}
          {kindOfQuery === 'phone' && <ListRow onClick={() => startClaim()} leading={<Avatar icon="user" />} title="Phone numbers can't receive money directly" meta="Send a claim link and share it with them" chevron />}
          {kindOfQuery === 'unknown' && <p className="px-4 pt-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Enter a Telegram @username or a wallet address.</p>}
          {recent.length > 0 && kindOfQuery === 'empty' && (
            <>
              <p className="px-4 pt-6 pb-1 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Recent</p>
              {recent.map((r) => (
                <ListRow key={r.ref} onClick={() => (r.kind === 'user' ? pickUser(r.ref) : pickAddress(r.ref))} leading={<Avatar text={r.ref} icon={r.kind === 'address' ? 'link' : undefined} />} title={r.kind === 'user' ? `@${r.ref}` : shortAddress(r.ref)} meta={`Last sent ${dayMonth(r.at)}`} />
              ))}
            </>
          )}
          <div className="mt-4 border-t border-[var(--bk-line)]">
            {list.length > 1 && kindOfQuery === 'empty' && <ListRow onClick={() => nav('/bank/convert')} leading={<Avatar icon="convert" />} title="Between your accounts" meta={`${list.length} accounts. Move or convert money.`} chevron />}
            <ListRow onClick={() => startClaim()} leading={<Avatar icon="link" />} title="Send as a claim link" meta="Share it in any chat. Bind it to a username for safety." chevron />
          </div>
        </div>
      )
    }

    if (step === 'claim') {
      return (
        <div className="px-0">
          <p className="px-4 pt-1 text-[15px] leading-[22px] text-[var(--bk-ink-2)] max-w-[40ch]">You get a link to share. The money is held until someone claims it, and comes back to you if it expires.</p>
          <div className="px-4 mt-5"><Segmented label="Who can claim" value={openLink ? 'open' : 'one'} onChange={(v) => setOpenLink(v === 'open')} options={[{ id: 'one', label: 'One person' }, { id: 'open', label: 'Anyone with the link' }]} /></div>
          {!openLink ? (
            <div className="mt-4">
              <Field label="Only this person can claim" error={claimTo.trim() !== '' && !claimValid ? 'Enter a Telegram username (5 to 32 letters, digits or underscores) or a numeric Telegram id.' : null} hint="The link only works from their Telegram account.">
                <input className={inputClass} value={claimTo} placeholder="@username or Telegram id" autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => setClaimTo(e.target.value)} />
              </Field>
            </div>
          ) : (
            <p className="mx-4 mt-4 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] text-[var(--bk-pending)] text-[13px] leading-[18px] px-3 py-2.5">Whoever opens the link first gets the money, so a forwarded or leaked link can be claimed by someone else.</p>
          )}
          {!native && <StickyAction><Button block disabled={!(openLink || claimValid)} onClick={() => setStep('amount')}>Continue</Button></StickyAction>}
        </div>
      )
    }

    // amount
    return (
      <div>
        <div className="px-4 flex items-center gap-3 min-h-[56px]">
          <Avatar text={target?.kind === 'user' ? target.username : undefined} icon={target?.kind === 'user' ? undefined : target?.kind === 'address' ? 'link' : 'link'} />
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">To</span>
            <span className="block truncate text-[15px] leading-5 font-medium">{target?.kind === 'user' ? `@${target.username}` : target?.kind === 'address' ? <span className="bk-mono text-[14px]">{shortAddress(target.address)}</span> : `Claim link · ${claimLabel}`}</span>
          </span>
          <button type="button" onClick={goBack} className="bk-focus min-h-11 px-3 -mr-3 text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">Change</button>
        </div>
        {notFound && (
          <div role="alert" className="mx-4 mt-2 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] px-3 py-2.5 text-[13px] leading-[18px] text-[var(--bk-pending)]">
            That username isn't on Suwappu yet. Send a claim link instead?
            <button type="button" onClick={() => startClaim(username)} className="bk-focus block min-h-[44px] -mb-2 font-semibold text-[var(--bk-accent)]">Send a claim link</button>
          </div>
        )}
        <div className="px-4 mt-1">
          {noteOpen || memo ? (
            <input aria-label="Note" className={`${inputClass} !h-11 mt-1`} value={memo} maxLength={280} placeholder="Add a note (optional)" onChange={(e) => setMemo(e.target.value)} autoFocus={noteOpen && !memo} />
          ) : (
            <button type="button" onClick={() => setNoteOpen(true)} className="bk-focus min-h-11 -ml-1 px-1 inline-flex items-center gap-1.5 text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]"><Icon name="plus" size={16} />Add a note</button>
          )}
        </div>
        <div className="mt-2">
          <AmountInput
            value={amount}
            onChange={(v) => { setAmount(v); quote.reset() }}
            asset={acct?.asset ?? 'USDC'}
            decimals={acct?.decimals ?? 6}
            availableMinor={acct?.balanceMinor ?? null}
            account={acct ? { label: accountName(acct).length > 16 ? accountName(acct).slice(0, 15) + '…' : accountName(acct), onPick: () => setPicking(true) } : undefined}
            error={quote.isError ? humanError(quote.error) : null}
          />
        </div>
        <div className="mt-4"><CheapestChainHint acct={acct} accounts={list} amountMinor={amountMinor} onSwitch={(id) => { setFromSel(id); quote.reset() }} /></div>
        {!native && <StickyAction><Button block disabled={!canReview} loading={quote.isPending} onClick={doReview}>Review</Button></StickyAction>}
      </div>
    )
  })()

  return (
    <BankShell title="Send" onBack={goBack}>
      <div className="pt-3 pb-28 max-w-xl mx-auto w-full">{body}</div>
      {picking && <AccountPickerSheet title="Send from" accounts={list} value={from} onPick={(id) => { setFromSel(id); quote.reset() }} onClose={() => setPicking(false)} />}
      {review && acct && target && (
        <MoneyAction
          intent={sendIntent}
          title="Review"
          lead={kind === 'claim' ? 'You lock in a link' : 'You send'}
          amount={<AmountDisplay size="lg" minor={amountMinor} decimals={acct.decimals} asset={acct.asset} />}
          recipient={<RecipientBlock target={target} claimLabel={claimLabel} />}
          warning={warning}
          rows={rows}
          note={q?.note ? humanNote(String(q.note)) : undefined}
          confirmLabel={kind === 'claim' ? `Create link for ${amountText}` : `Send ${amountText}`}
          run={async (k) => {
            // MONEY-PATH: unchanged request. MoneyAction keeps the key per `intent` and clears it on success or a definitive rejection.
            try {
              const r = await bank.remitSend({ fromAccountId: from, amountMinor, memo: memo.trim() || undefined, recipient }, k)
              sent.current = true
              return r
            } catch (e) {
              if (e instanceof BankApiError && e.code === 'NOT_FOUND' && target.kind === 'user') { setNotFound(true); setReview(false) }
              throw e
            }
          }}
          trackId={kind === 'claim' ? undefined : transferIdOf.remittance}
          successText={kind === 'claim' ? 'Your link is ready. The money is held until it is claimed.' : target.kind === 'user' ? `Sent to @${username}.` : `Sent to ${shortAddress(address)}. It arrives once the network confirms.`}
          renderResult={(res: { remittance?: { claimExpiresAt?: string | null }; claimLink?: string; claimToken?: string }) => {
            const link = res?.claimLink ?? (res?.claimToken ? `${window.location.origin}/bank/claim/${encodeURIComponent(res.claimToken)}` : undefined)
            return link ? <ClaimLinkResult link={link} bound={claimBound} who={who} expires={res.remittance?.claimExpiresAt} amountText={amountText} /> : null
          }}
          secondary={kind === 'claim' ? undefined : <Button variant="text" icon={<Icon name="share" size={18} />} onClick={() => shareToTelegram(`I sent ${target.kind === 'user' ? '@' + username + ' ' : ''}${amountText} on Suwappu.`)} className="self-center">Share receipt</Button>}
          onClose={() => { if (sent.current) done(); else setReview(false) }}
        />
      )}
    </BankShell>
  )
}

/** Server quote notes are shown only when they read like a sentence. */
const humanNote = (n: string) => (/_|\[|\{/.test(n) ? humanizeKey(n) : n)

// --------------------------------------------------------------------------- Claim

type Block = null | 'wrong' | 'taken' | 'own'

/** Left-aligned state screen: mark, headline, one sentence, optional action. Used for every claim state that is not the form. */
function ClaimNotice({ icon, tone = 'neutral', title, body, children }: { icon: 'check' | 'clock' | 'cross' | 'lock' | 'link'; tone?: 'neutral' | 'good' | 'fail'; title: string; body: string; children?: React.ReactNode }) {
  const c = tone === 'good' ? 'text-[var(--bk-in)] bg-[var(--bk-in-wash)]' : tone === 'fail' ? 'text-[var(--bk-fail)] bg-[var(--bk-fail-wash)]' : 'text-[var(--bk-ink-2)] bg-[var(--bk-sunk)] border border-[var(--bk-line)]'
  return (
    <div className="px-4 pt-10" role="status">
      <span className={`w-14 h-14 rounded-[18px] grid place-items-center ${c}`}><Icon name={icon} size={28} /></span>
      <h2 className="mt-6 text-[22px] leading-7 font-medium tracking-[-0.01em]">{title}</h2>
      <p className="mt-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)] max-w-[34ch]">{body}</p>
      {children && <div className="mt-6 flex flex-col items-start gap-1 -ml-2">{children}</div>}
    </div>
  )
}

function BankPicker({ list, value, onChange }: { list: Array<{ id: string; provider: string; rail: string; currency: string; label?: string | null }>; value: string; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const cur = list.find((x) => x.id === value)
  const name = (x: { provider: string; label?: string | null }) => x.label || humanizeKey(x.provider)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className="bk-focus bk-press w-full min-h-[56px] flex items-center gap-3 px-3.5 py-2 text-left rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)]">
        {cur ? <span className="flex-1 min-w-0"><span className="block truncate text-[15px] leading-5 font-medium">{name(cur)}</span><span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{cur.rail.toUpperCase()} · {cur.currency}</span></span> : <span className="flex-1 text-[15px] text-[var(--bk-ink-3)]">Choose a bank account</span>}
        <Icon name="chevron" size={16} className="shrink-0 rotate-90 text-[var(--bk-ink-3)]" />
      </button>
      {open && (
        <Sheet title="Cash out to" onClose={() => setOpen(false)}>
          <div className="-mx-5 pb-2">
            {list.map((x) => <ListRow key={x.id} onClick={() => { onChange(x.id); setOpen(false) }} leading={<Avatar icon="bank" />} title={name(x)} meta={`${x.rail.toUpperCase()} · ${x.currency}`} trailing={x.id === value ? <Icon name="check" size={16} className="text-[var(--bk-accent)]" /> : undefined} />)}
          </div>
        </Sheet>
      )}
    </>
  )
}

/** The claim token is a bearer secret: it lives only in memory (never in the address bar or a query key), and is cleared once claimed. */
export const heldClaimToken: { value: string | undefined } = { value: undefined }

export function Claim({ token }: { token?: string }) {
  const nav = useNavigate()
  const accounts = useBankAccounts()
  const preview = useClaimPreview(token)
  const assets = useBankAssets()
  const externals = useExternalAccounts()
  const [choice, setChoice] = useState<'keep' | 'cashout'>('keep')
  const [to, setTo] = useState('')
  const [ext, setExt] = useState('')
  const [review, setReview] = useState(false)
  const [block, setBlock] = useState<Block>(null)
  const sent = useRef(false)

  const p = preview.data as Record<string, unknown> | undefined
  const asset = str(p?.asset)
  const chain = str(p?.chain)
  const status = str(p?.status)
  const dec = assets.data?.find((a) => a.symbol === asset && a.chain === chain)?.decimals ?? null
  const extList = externals.data ?? []
  const matching = (accounts.data ?? []).filter((a) => a.asset === asset && a.chain === chain)
  const toId = to || matching[0]?.id || ''
  const target = matching.find((a) => a.id === toId)
  const bank_ = extList.find((x) => x.id === ext)
  const amountText = exactMoneyText(str(p?.amountMinor), dec, asset)
  const canClaim = status === 'awaiting_claim' && block === null && (choice === 'keep' ? true : !!ext)
  const label = dec !== null ? `Claim ${amountText}` : 'Claim'
  const open = () => setReview(true)
  const showForm = !!token && !preview.isLoading && !preview.isError && status === 'awaiting_claim' && block === null
  const native = useMainButton(showForm ? { text: label, onClick: open, enabled: canClaim } : null)

  const claim = async () => {
    // MONEY-PATH: unchanged request. The claim call has no idempotency key (the server's single-use compare-and-swap guards it).
    try {
      const r = await bank.claim(token as string, choice === 'cashout' ? { choice, externalAccountId: ext } : { choice, accountId: toId || undefined })
      sent.current = true
      heldClaimToken.value = undefined
      return r
    } catch (e) {
      if (e instanceof BankApiError) {
        const b: Block = e.code === 'FORBIDDEN' ? 'wrong' : e.code === 'CONFLICT' ? 'taken' : e.code === 'VALIDATION' && /own remittance/i.test(e.message) ? 'own' : null
        if (b) { setBlock(b); setReview(false); void preview.refetch() }
      }
      throw e
    }
  }

  const gone = !!preview.error && !(preview.error instanceof BankApiError && preview.error.status >= 500) && !(preview.error instanceof TypeError) && !(preview.error instanceof DOMException)
  const home = <Button variant="text" onClick={() => nav('/bank')}>Go to Bank</Button>

  const content = (() => {
    if (!token) {
      return <ClaimNotice icon="link" title="Open your link again" body="For your safety the link is hidden once it opens, so reloading this page can't find it. Tap the claim link you were sent to continue.">{home}</ClaimNotice>
    }
    if (preview.isLoading) {
      return (
        <div className="px-4 pt-8" role="status" aria-label="Loading">
          <Skeleton className="h-4 w-28" /><Skeleton className="mt-3 h-10 w-48" /><Skeleton className="mt-3 h-4 w-40" />
          <Skeleton className="mt-10 h-14 w-full" /><Skeleton className="mt-3 h-14 w-full" />
        </div>
      )
    }
    if (preview.isError) {
      return gone
        ? <ClaimNotice icon="link" title="This link isn't valid" body="We couldn't find money for this link. Check that you opened the whole link, or ask the sender for a new one.">{home}</ClaimNotice>
        : <ErrorState what="Couldn't open this claim link." error={preview.error} onRetry={() => void preview.refetch()} />
    }
    if (block === 'wrong') return <ClaimNotice icon="lock" tone="fail" title="This link is for someone else" body="It was sent to a different Telegram account. Open it from the account it was sent to. Nothing was claimed.">{home}</ClaimNotice>
    if (block === 'own') return <ClaimNotice icon="link" title="This is your own link" body="You can't claim money you sent. Share the link with the person it is for.">{home}</ClaimNotice>
    if (block === 'taken') return <ClaimNotice icon="clock" title="Too late" body="Someone claimed this first, or the link just expired. Ask the sender if you were expecting it.">{home}</ClaimNotice>
    if (status === 'completed') return <ClaimNotice icon="check" tone="good" title="Already claimed" body={`${dec !== null ? amountText + ' from this link' : 'The money from this link'} has been claimed. Each link can only be used once.`}>{home}</ClaimNotice>
    if (status === 'expired') return <ClaimNotice icon="clock" title="This link expired" body="Unclaimed money goes back to the sender. Ask them to send it again.">{home}</ClaimNotice>
    if (status === 'refunded' || status === 'failed') return <ClaimNotice icon="cross" tone="fail" title="This link is no longer active" body="The money went back to the sender. Ask them to send it again.">{home}</ClaimNotice>
    if (status !== 'awaiting_claim') {
      return <ClaimNotice icon="clock" title="This link is being processed" body="It isn't ready to claim yet. Check again in a moment."><Button variant="text" onClick={() => void preview.refetch()}>Check again</Button>{home}</ClaimNotice>
    }
    const expires = str(p?.expiresAt)
    return (
      <div>
        <div className="px-4 pt-6">
          <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Money waiting for you</p>
          <div className="mt-2">{dec === null && assets.isLoading ? <Skeleton className="h-10 w-48" /> : <AmountDisplay size="lg" minor={str(p?.amountMinor)} decimals={dec} asset={asset} />}</div>
          {str(p?.memo) && <p className="mt-3 text-[15px] leading-[22px] text-[var(--bk-ink)] max-w-[34ch] break-words">“{str(p?.memo)}”</p>}
          <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{asset} on {chainName(chain)}{expires ? ` · Expires ${dayMonth(expires)}` : ''}</p>
          {dec === null && !assets.isLoading && <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">We can't show this amount right now, but you can still claim it.</p>}
        </div>
        {extList.length > 0 && <div className="px-4 mt-8"><Segmented label="What to do with it" value={choice} onChange={setChoice} options={[{ id: 'keep', label: 'Keep in Bank' }, { id: 'cashout', label: 'Cash out' }]} /></div>}
        <div className="px-4 mt-6">
          {choice === 'keep' ? (
            <>
              <p className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">Claim into</p>
              {matching.length > 0
                ? <AccountSelect accounts={matching} value={toId} onChange={setTo} title="Claim into" />
                : <p className="text-[15px] leading-[22px] text-[var(--bk-ink-2)]">We'll open a {asset} account on {chainName(chain)} for you.</p>}
            </>
          ) : (
            <>
              <p className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">Send to bank account</p>
              <BankPicker list={extList} value={ext} onChange={setExt} />
            </>
          )}
          {extList.length === 0 && !externals.isLoading && (
            <p className="mt-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">To cash out to a bank, first save a bank account under Add money, then open this link again.</p>
          )}
        </div>
        {!native && <StickyAction><Button block disabled={!canClaim} onClick={open}>{label}</Button></StickyAction>}
      </div>
    )
  })()

  return (
    <BankShell title="Claim money">
      <div className="pb-28 max-w-xl mx-auto w-full">{content}</div>
      {review && (
        <MoneyAction
          intent={['claim', hash(token ?? ''), choice, choice === 'cashout' ? ext : toId]}
          title="Review"
          lead="You receive"
          amount={<AmountDisplay size="lg" minor={str(p?.amountMinor)} decimals={dec} asset={asset} />}
          rows={[
            choice === 'keep' ? { label: 'Into', value: target ? `${accountName(target)} · ${asset} on ${chainName(chain)}` : `New ${asset} account on ${chainName(chain)}` } : { label: 'Cash out to', value: bank_ ? `${bank_.label || humanizeKey(bank_.provider)} · ${bank_.rail.toUpperCase()}` : 'Your bank account' },
            ...(str(p?.memo) ? [{ label: 'Note', value: str(p?.memo) as string }] : []),
          ]}
          confirmLabel={label}
          run={claim}
          successText={choice === 'cashout' ? "Claimed. We're sending it to your bank account." : `Claimed. ${dec !== null ? amountText : 'The money'} is in ${target ? accountName(target) : 'your new account'}.`}
          renderResult={(res: { cashout?: { error?: string } }) => res?.cashout?.error ? <p className="text-[13px] leading-[18px] text-[var(--bk-pending)]">The cash out didn't start. Your money is safe in your account, and you can cash out from Add money.</p> : null}
          onClose={() => { if (sent.current) { sent.current = false; nav('/bank') } else setReview(false) }}
        />
      )}
    </BankShell>
  )
}
