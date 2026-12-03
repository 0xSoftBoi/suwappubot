import { useEffect, useMemo, useRef, useState } from 'react'
import { bankMode } from '../../lib/bankAuth'
import { isWeb, CLAIM_LINKS_HINT } from '../../lib/bankWebCapabilities'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { QRCodeSVG } from '../../lib/QRCodeSVG'
import { BankApiError, bank, formatMinor, parseToMinor, cmpMinor, str, transferIdOf, type BankAccount, type BoundRecipient, type GasPreflight } from '../../lib/bankApi'
import { useBankAccounts, useBankAssets } from '../../hooks/bank/useBankCore'
import { useSummary } from '../../hooks/bank/useBankData'
import { useClaimPreview, useExternalAccounts } from '../../hooks/bank/useBankDomains'
import { isTelegramId, isTelegramUsername } from '../../lib/bankValidate'
import { BankShell } from '../../components/bank/BankShell'
import { AccountPickerSheet, AccountSelect, accountName } from '../../components/bank/AccountSelect'
import { RecipientSearch, type PickedRecipient } from '../../components/bank/RecipientSearch'
import { CheapestChainHint } from '../../components/bank/CheapestChainHint'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { humanError, humanizeKey } from '../../components/bank/humanError'
import { hash } from '../../hooks/bank/useIdempotencyKey'
import { exactMoneyText, moneyText } from '../../components/bank/format'
import { copyText, shareToTelegram } from '../../components/bank/share'
import { track } from '../../components/bank/track'
import {
  AmountDisplay, AmountInput, Avatar, Button, EmptyState, ErrorState, Field, Icon, ListRow, Segmented, Sheet, Skeleton, StickyAction,
  chainName, inputClass, shortAddress, useClosingConfirmation, useMainButton,
} from '../../components/bank/ui'

type Step = 'who' | 'claim' | 'amount'
type Target = { kind: 'user'; username: string; name?: string } | { kind: 'address'; address: string } | { kind: 'claim' }

/** Wei -> decimal text, exact BigInt, rounded UP to 8 places so a required amount is never understated. */
const weiText = (wei: string | null | undefined, dec: number): string | null => {
  if (typeof wei !== 'string' || !/^\d+$/.test(wei)) return null
  const step = 10n ** BigInt(Math.max(0, dec - 8))
  const w = BigInt(wei)
  const up = ((w + step - 1n) / step) * step
  return formatMinor(up.toString(), dec, { minFrac: 0, maxFrac: 8 })
}
export type GasView = 'ok' | 'blocked' | 'unknown' | 'none'
export const gasView = (g: GasPreflight | undefined): GasView => (!g ? 'unknown' : !g.required ? 'none' : g.sufficient === false ? 'blocked' : g.sufficient === null ? 'unknown' : 'ok')

const dayMonth = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
/** Expiry from the server. Inside 48 hours the time is part of the answer. */
const expiryText = (iso: string) => { const d = new Date(iso); const soon = d.getTime() - Date.now() < 48 * 3600e3; return soon ? d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : dayMonth(iso) }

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
        <span className="block truncate text-[15px] leading-5 font-medium">{target.kind === 'user' ? (target.name && target.name !== `@${target.username}` ? target.name : `@${target.username}`) : 'Claim link'}</span>
        <span className="block text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{target.kind === 'user' ? (target.name && target.name !== `@${target.username}` ? `@${target.username} · Suwappu user` : 'Suwappu user on Telegram') : claimLabel}</span>
      </span>
    </div>
  )
}

const handleText = (h: string) => `@${h.replace(/^@/, '')}`

/** Result block for a claim link: QR, expiry, who can claim, Copy and Share. Shown in the ResultView tracker slot. */
function ClaimLinkResult({ link, bound, who, expires, amountText, br }: { br?: BoundRecipient; link: string; bound: boolean; who: string; expires?: string | null; amountText: string }) {
  const [qr, setQr] = useState(false)
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">
        <p className={bound || br?.bound ? '' : 'text-[var(--bk-pending)]'}>{br?.basis === 'username_only' || br?.basis === 'telegram_username' ? `Only the person who holds ${handleText(br.handle ?? who)} on Telegram when they open it can claim this.` : br?.bound && br.basis === 'telegram_id' && br.displayName && !br.displayNameIsHint ? `Locked to ${br.displayName}.` : bound ? `Only ${who} can claim it.` : 'Anyone who has this link can claim the money. Share it only with the person you mean.'}</p>
        {br?.displayName && br.displayNameIsHint && <p className="mt-0.5 text-[12px] leading-4">Last seen as {br.displayName}</p>}
        {expires ? <p className="mt-1">Expires {expiryText(expires)}. Unclaimed money comes back to you.</p> : <p className="mt-1">Unclaimed money comes back to you.</p>}
      </div>
      <p className="bk-mono text-[12px] leading-4 text-[var(--bk-ink-2)] break-all line-clamp-2" aria-label="Claim link">{link}</p>
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1 !px-3" icon={<Icon name="copy" size={18} />} onClick={() => void copyText(link, 'Link copied')}>Copy link</Button>
        <Button variant="secondary" className="flex-1 !px-3" onClick={() => setQr((v) => !v)} aria-expanded={qr}>{qr ? 'Hide QR' : 'Show QR'}</Button>
      </div>
      {qr && <div className="rounded-[var(--bk-r-surface)] bg-[var(--bk-cream)] p-3 self-start"><QRCodeSVG value={link} size={140} /></div>}
      <span className="sr-only">{amountText}</span>
    </div>
  )
}

/** Replay of a claim-link send: the server shows the one-time link only at creation, so it cannot be shown again. Truthful recovery: cancel to get the money back. */
function ClaimLinkMissing({ id }: { id: string }) {
  const qc = useQueryClient()
  const cancel = useMutation({ mutationFn: () => bank.cancelRemit(id), onSuccess: () => { void qc.invalidateQueries() } })
  if (cancel.isSuccess) return <p role="status" className="text-[14px] leading-5 text-[var(--bk-ink-2)]">Link cancelled. The money is back in your account.</p>
  return (
    <div className="flex flex-col gap-3" role="status">
      <p className="text-[14px] leading-5">The link was created, but we can't show it again. Cancel it to get your money back, then create a new link.</p>
      {cancel.isError && <p role="alert" className="text-[13px] leading-[18px] text-[var(--bk-fail)]">{humanError(cancel.error)}</p>}
      <Button variant="secondary" loading={cancel.isPending} onClick={() => cancel.mutate()} disabled={isWeb()}>Cancel this link</Button>
      {isWeb() && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-2">Do this in Telegram. Cancelling a link is not available in a browser.</p>}
    </div>
  )
}

/** Network fee line from the quote's own fields (no client fee math). Same server figure the transaction sheet reports afterwards. */
function feeRows(tq: { gas?: GasPreflight; networkFeePaidFrom?: string } | undefined): Array<{ label: string; value: string }> {
  if (!tq) return []
  const g = tq.gas
  const from = tq.networkFeePaidFrom ?? g?.paidFrom
  const v = gasView(g)
  if (from === 'none' || v === 'none') return [{ label: 'Network fee', value: 'No network fee' }]
  if (from === 'fee_token') return [{ label: 'Network fee', value: "Paid in the network's fee token" }]
  if (from === 'wallet_native_balance') {
    const native = g?.nativeAsset ?? 'ETH'
    const about = g ? weiText(g.estimatedWei, g.nativeDecimals) : null
    return [{ label: 'Network fee', value: `Paid from this wallet's ${native}${about ? ` (about ${about} ${native})` : ''}` }]
  }
  return []
}

function GasBlockSheet({ g, acct, onClose }: { g: GasPreflight; acct: BankAccount; onClose: () => void }) {
  const need = weiText(g.shortfallWei, g.nativeDecimals)
  const have = weiText(g.balanceWei ?? '0', g.nativeDecimals) ?? '0'
  return (
    <Sheet title="Can't send yet" onClose={onClose}>
      <p className="text-[17px] leading-6 font-semibold">Not enough {g.nativeAsset} to pay the network fee</p>
      <p className="mt-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">
        Sending {acct.asset} on {chainName(acct.chain)} costs a small network fee, paid in {g.nativeAsset} from this wallet. It has {have} {g.nativeAsset}{need ? ` and needs about ${need} ${g.nativeAsset} more` : ''}. Nothing has been sent.
      </p>
      {acct.address && (
        <div className="mt-4">
          <p className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">Add {g.nativeAsset} on {chainName(acct.chain)} to this address</p>
          <div className="mt-1 flex items-center justify-between gap-3">
            <p className="bk-mono text-[13px] leading-5 break-all min-w-0">{acct.address}</p>
            <Button variant="secondary" className="!h-11 shrink-0" icon={<Icon name="copy" size={18} />} onClick={() => void copyText(acct.address as string)}>Copy</Button>
          </div>
        </div>
      )}
      <div className="mt-2"><Button block variant="text" onClick={onClose}>Back</Button></div>
    </Sheet>
  )
}

export function Send() {
  const nav = useNavigate()
  const [params] = useSearchParams()
  const accounts = useBankAccounts()
  const list = accounts.data ?? []
  const preferred = params.get('from') // set by Account detail; only honoured if it is one of the user's accounts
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
  const [resolvedFirst, setResolvedFirst] = useState<boolean | null>(null)
  const sent = useRef(false)
  const failCode = useRef('')
  const summary = useSummary()
  useEffect(() => { track({ e: 'bank_send_started' }) }, [])

  const from = fromSel || list.find((x) => x.id === preferred)?.id || (list.find((x) => cmpMinor(x.balanceMinor, '0') > 0) ?? list[0])?.id || ''
  const acct: BankAccount | undefined = list.find((a) => a.id === from)
  const amountMinor = acct?.decimals != null ? parseToMinor(amount, acct.decimals) : null
  // MONEY-PATH (amount selection): Max is the server's availableMinor for this account (/summary), never balance. The remittance send has no fee leg
  // (BankRemittanceService.send) and the quote fee is 0 for every non-rail send, so nothing else is taken from this asset. Unknown => no Max.
  const availableMinor = summary.data?.accounts.find((x) => x.id === from)?.availableMinor ?? null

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

  // MONEY-PATH: the quote now also carries recipientKind (read-only quote request) so the server can say whether network gas applies.
  // A quote is "current" only when it was requested for exactly this (recipient, from-account, base-unit amount). Anything else is discarded.
  const quoteKey = [kind, username, address.trim(), claimBound ? claimRaw.toLowerCase() : 'open', from, amountMinor ?? ''].join('|')
  const quote = useMutation({ mutationFn: (_key: string) => bank.remitQuote({ fromAccountId: from, amountMinor: amountMinor as string, recipientKind: kind }) })
  const quoteCurrent = quote.isSuccess && quote.variables === quoteKey
  const tq = quoteCurrent ? quote.data?.quote : undefined
  const q = tq as Record<string, unknown> | undefined
  const canReview = !!acct && !!amountMinor && recipientOk && !quote.isPending
  const doReview = () => {
    track({ e: 'bank_send_amount_entered', p: { kind } })
    quote.mutate(quoteKey, { onSuccess: (r) => {
      setNotFound(false); setReview(true)
      const v = gasView(r.quote?.gas)
      track({ e: 'bank_send_review_shown', p: { gasSufficient: v === 'ok' ? 'yes' : v === 'blocked' ? 'no' : v === 'none' ? 'not_required' : 'unknown' } })
    }, onError: () => { setNotFound(false); setReview(true) } })
  }
  // Recipient, from-account (incl. default account changing after a refresh) or amount changed: drop the stale quote and, if the review is open, re-request.
  useEffect(() => {
    if (quote.isIdle || quote.isPending || quote.variables === quoteKey) return
    quote.reset()
    if (review && acct && amountMinor && recipientOk) quote.mutate(quoteKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey])

  const goBack = () => {
    if (step === 'amount') { setStep(target?.kind === 'claim' ? 'claim' : 'who'); return }
    if (step === 'claim') { setStep('who'); return }
    nav('/bank')
  }
  const done = () => { sent.current = false; setReview(false); quote.reset(); setAmount(''); nav('/bank') }

  // First-time flag comes from the server's resolve (the caller has not sent to this recipient before).
  const firstTime = target?.kind === 'claim' ? false : resolvedFirst === true

  const pick = (r: PickedRecipient) => {
    setResolvedFirst(r.firstTime)
    track({ e: 'bank_send_recipient_resolved', p: { kind: r.kind, firstTime: r.firstTime } })
    if (r.kind === 'user') { setTarget({ kind: 'user', username: r.handle.replace(/^@/, '').trim(), name: r.displayName }); setNotFound(false) } else setTarget({ kind: 'address', address: r.address.trim() })
    setStep('amount')
  }
  // Not-found handoff: the searched handle is already the bound claimant, so go straight to the amount (no second setup screen).
  const startClaim = (prefill?: string) => { setTarget({ kind: 'claim' }); if (prefill) { setClaimTo(prefill); setOpenLink(false); setStep('amount') } else setStep('claim') }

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
    // The quote is only trusted when it is for the amount on screen. "They get" shows only when the server states it AND it differs from the amount,
    // in which case the fee line must explain the gap exactly (receive + fee === amount); otherwise both are omitted rather than shown unreconciled.
    const fresh = !!q && str(q.sendAmountMinor) === amountMinor && str(q.asset) === acct.asset
    const feeM = fresh ? str(q?.feeMinor) : undefined
    const getM = fresh ? str(q?.receiveAmountMinor) : undefined
    const ok = !!amountMinor && feeM !== undefined && /^\d+$/.test(feeM) && !!getM && /^\d+$/.test(getM) && BigInt(getM) + BigInt(feeM) === BigInt(amountMinor)
    const showGap = ok && getM !== amountMinor
    const freshGas = fresh ? tq : undefined
    return [
      { label: 'From', value: `${accountName(acct)} · ${acct.asset} on ${chainName(acct.chain)}` },
      ...(showGap ? [{ label: 'Fee', value: moneyText(feeM, dec, acct.asset) }, { label: kind === 'claim' ? 'Claimer gets' : 'They get', value: moneyText(getM, dec, acct.asset) }] : []),
      ...(kind === 'address' ? [{ label: 'Network', value: chainName(acct.chain) }] : []),
      ...feeRows(freshGas),
      ...(kind === 'claim' && fresh && tq?.claimExpiresAt ? [{ label: 'Expires', value: expiryText(tq.claimExpiresAt) }] : []),
      ...(kind === 'claim' ? [{ label: 'If unclaimed', value: 'Returned to you' }] : []),
      ...(memo.trim() ? [{ label: 'Note', value: memo.trim() }] : []),
    ]
  }, [acct, q, tq, kind, memo, amountMinor])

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
          <RecipientSearch autoFocus={bankMode() === 'web' && typeof window !== 'undefined' && window.matchMedia('(min-width: 900px)').matches} value={query} onChange={setQuery} onPick={pick} onClaim={bankMode() === 'web' ? undefined : (h) => startClaim(h)}>
            <div className="mt-4 border-t border-[var(--bk-line)]">
              {bankMode() === 'web'
                ? <p className="px-4 py-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{CLAIM_LINKS_HINT}</p>
                : <ListRow onClick={() => startClaim()} leading={<Avatar icon="link" />} title="Send as a claim link" meta="Share it in any chat. Bind it to a username for safety." chevron />}
            </div>
          </RecipientSearch>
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
            <span className="block truncate text-[15px] leading-5 font-medium">{target?.kind === 'user' ? (target.name && target.name !== `@${target.username}` ? `${target.name} · @${target.username}` : `@${target.username}`) : target?.kind === 'address' ? <span className="bk-mono text-[14px]">{shortAddress(target.address)}</span> : `Claim link · ${claimLabel}`}</span>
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
            availableMinor={availableMinor}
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
      <div className="pt-3 pb-28 max-w-xl min-[900px]:max-w-none mx-auto w-full">{body}</div>
      {picking && <AccountPickerSheet title="Send from" accounts={list} value={from} onPick={(id) => { setFromSel(id); quote.reset() }} onClose={() => setPicking(false)} />}
      {/* MONEY-PATH: a quote that says the wallet cannot pay the network fee BLOCKS the review: no Send button exists in this state. */}
      {review && acct && target && quoteCurrent && tq?.gas && gasView(tq.gas) === 'blocked' && (
        <GasBlockSheet g={tq.gas} acct={acct} onClose={() => { setReview(false); quote.reset() }} />
      )}
      {review && acct && target && !quoteCurrent && quote.isPending && (
        <Sheet onClose={() => { setReview(false); quote.reset() }} title="Review"><div className="py-8 text-center text-[14px] text-[var(--bk-ink-2)]">Checking the network fee…</div></Sheet>
      )}
      {/* MONEY-PATH: the server checks gas only in the quote, so a failed quote must never leave a Send button: error + Try again only. */}
      {review && acct && target && quote.isError && (
        <Sheet onClose={() => { setReview(false); quote.reset() }} title="Review">
          <div className="py-6 px-1" role="alert">
            <p className="text-[15px] leading-[22px] font-medium">Couldn't check this send</p>
            <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">{humanError(quote.error)}</p>
            <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">Nothing was sent.</p>
            <div className="mt-4"><Button block onClick={() => quote.mutate(quoteKey)}>Try again</Button></div>
          </div>
        </Sheet>
      )}
      {review && acct && target && quoteCurrent && !(tq?.gas && gasView(tq.gas) === 'blocked') && (
        <MoneyAction
          intent={sendIntent}
          title="Review"
          lead={kind === 'claim' ? 'You lock in a link' : 'You send'}
          amount={<AmountDisplay size="lg" minor={amountMinor} decimals={acct.decimals} asset={acct.asset} />}
          recipient={<RecipientBlock target={target} claimLabel={claimLabel} />}
          warning={warning}
          rows={rows}
          note={[gasView(tq?.gas) === 'unknown' ? "Couldn't check the network fee right now. If this wallet is short on its network-fee balance the send fails and nothing is sent." : '', q?.note ? humanNote(String(q.note)) : ''].filter(Boolean).join(' ') || undefined}
          onOutcome={(o) => track({ e: 'bank_send_result', p: { status: o === 'done' ? 'confirmed' : o, ...(failCode.current ? { failureCode: failCode.current } : {}) } })}
          confirmLabel={kind === 'claim' ? `Create link for ${amountText}` : `Send ${amountText}`}
          run={async (k) => {
            // MONEY-PATH: unchanged request. MoneyAction keeps the key per `intent` and clears it on success or a definitive rejection.
            track({ e: 'bank_send_confirmed_tap', p: { kind } })
            failCode.current = ''
            try {
              const r = await bank.remitSend({ fromAccountId: from, amountMinor, memo: memo.trim() || undefined, recipient }, k)
              sent.current = true
              return r
            } catch (e) {
              if (e instanceof BankApiError && e.code === 'NOT_FOUND' && target.kind === 'user') { setNotFound(true); setReview(false) }
              failCode.current = e instanceof BankApiError ? e.code ?? 'ERROR' : 'ERROR'
              track({ e: 'bank_send_result', p: { status: 'failed', failureCode: failCode.current } })
              throw e
            }
          }}
          trackId={kind === 'claim' ? undefined : transferIdOf.remittance}
          successText={kind === 'claim' ? 'The money is held until the link is claimed or cancelled.' : target.kind === 'user' ? `Sent to ${target.name && target.name !== `@${username}` ? target.name : '@' + username}.` : `Sent to ${shortAddress(address)}. It arrives once the network confirms.`}
          renderResult={(res: { boundRecipient?: BoundRecipient; remittance?: { id?: string; claimExpiresAt?: string | null }; claimLink?: string; claimToken?: string }) => {
            const link = res?.claimLink ?? (res?.claimToken ? `${window.location.origin}/bank/claim/${encodeURIComponent(res.claimToken)}` : undefined)
            if (link) return <ClaimLinkResult link={link} bound={claimBound} who={who} expires={res.remittance?.claimExpiresAt} br={res.boundRecipient} amountText={amountText} />
            // MONEY-PATH: an idempotent replay (retry after a timeout) returns the remittance but never the one-time token. Say so and offer the sender's own cancel (refunds the escrow).
            return kind === 'claim' && res?.remittance?.id ? <ClaimLinkMissing id={res.remittance.id} /> : null
          }}
          // Receipt sharing only once the money has landed; a pending or failed send offers nothing to share.
          secondary={kind === 'claim' ? undefined : (o) => o === 'done' ? <Button variant="text" icon={<Icon name="share" size={18} />} onClick={() => shareToTelegram(`I sent ${target.kind === 'user' ? '@' + username + ' ' : ''}${amountText} on Suwappu.`)} className="self-center">Share receipt</Button> : null}
          resultPrimary={kind === 'claim' ? (res: { claimLink?: string; claimToken?: string }) => { const l = res?.claimLink ?? (res?.claimToken ? `${window.location.origin}/bank/claim/${encodeURIComponent(res.claimToken)}` : undefined); return l ? { label: 'Share', onClick: () => shareToTelegram(`I sent you ${amountText} on Suwappu. Open this link to claim it.`, l) } : undefined } : undefined}
          onRetry={() => { sent.current = false; setReview(false); quote.reset(); doReview() }}
          onEdit={() => { sent.current = false; setReview(false); quote.reset() }}
          onClose={() => { if (sent.current) done(); else setReview(false) }}
        />
      )}
    </BankShell>
  )
}

/** Server quote notes are shown only when they read like a sentence. */
const humanNote = (n: string) => (/_|\[|\{/.test(n) ? humanizeKey(n) : n)

// --------------------------------------------------------------------------- Claim

type Block = null | 'wrong' | 'taken' | 'own' | 'username_required' | 'username_mismatch'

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
  const canClaim = status === 'awaiting_claim' && block === null && p?.eligible !== false && (choice === 'keep' ? true : !!ext)
  const label = dec !== null ? `Claim ${amountText}` : 'Claim'
  const open = () => setReview(true)
  const showForm = !!token && !preview.isLoading && !preview.isError && status === 'awaiting_claim' && block === null && p?.eligible !== false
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
        const b: Block = e.code === 'CLAIM_USERNAME_REQUIRED' ? 'username_required' : e.code === 'CLAIM_USERNAME_MISMATCH' || e.code === 'CLAIM_NOT_BOUND_TO_YOU' || e.code === 'USERNAME_MISMATCH' ? 'username_mismatch' : e.code === 'FORBIDDEN' ? 'wrong' : e.code === 'CONFLICT' ? 'taken' : e.code === 'VALIDATION' && /own remittance/i.test(e.message) ? 'own' : null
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
    if (block === 'username_required' || (status === 'awaiting_claim' && p?.eligible === false && p?.reason === 'username_required')) return <ClaimNotice icon="lock" tone="fail" title="Set a Telegram username" body="Set a Telegram username that matches this link in Telegram settings, then open the link again. Nothing was claimed.">{home}</ClaimNotice>
    if (block === 'username_mismatch' || (status === 'awaiting_claim' && p?.eligible === false && (p?.reason === 'username_mismatch' || p?.reason === 'not_bound_to_you'))) return <ClaimNotice icon="lock" tone="fail" title="This link is for a different Telegram username" body="Open it from the Telegram account it was sent to. Nothing was claimed.">{home}</ClaimNotice>
    if (status === 'awaiting_claim' && p?.eligible === false) return <ClaimNotice icon="lock" tone="fail" title="You can't claim this link" body="It isn't available to this account. Nothing was claimed.">{home}</ClaimNotice>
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
      <div className="pb-28 max-w-xl min-[900px]:max-w-none mx-auto w-full">{content}</div>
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
