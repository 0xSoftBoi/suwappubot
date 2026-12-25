import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation } from '@tanstack/react-query'
import { bank, transferIdOf, cmpMinor, parseToMinor } from '../../lib/bankApi'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { useIdempotencyKey } from '../../hooks/bank/useIdempotencyKey'
import { BankShell } from '../../components/bank/BankShell'
import { AccountSelect } from '../../components/bank/AccountSelect'
import { MoneyAction } from '../../components/bank/MoneyAction'
import { humanError, humanizeKey } from '../../components/bank/humanError'
import { exactMoneyText, moneyText } from '../../components/bank/format'
import { AmountDisplay, AmountInput, Button, EmptyState, ErrorState, Icon, Skeleton, StickyAction, chainName, useClosingConfirmation, useMainButton } from '../../components/bank/ui'

const gas = (usd: string) => { const n = Number(usd); return !Number.isFinite(n) ? null : n < 0.01 ? 'under $0.01' : `about $${n.toFixed(2)}` }

export function Convert() {
  const nav = useNavigate()
  const accounts = useBankAccounts()
  const list = accounts.data ?? []
  const [fromSel, setFromSel] = useState('')
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [open, setOpen] = useState(false)
  const sent = useRef(false)
  // Default source: the first account that holds money, so the screen opens ready to type.
  const from = fromSel || (list.find((x) => cmpMinor(x.balanceMinor, '0') > 0) ?? list[0])?.id || ''
  const a = list.find((x) => x.id === from)
  const b = list.find((x) => x.id === to)
  const amountMinor = a?.decimals != null ? parseToMinor(amount, a.decimals) : null
  const key = useIdempotencyKey(JSON.stringify(['fx', from, to, a?.asset, b?.asset, amountMinor]))
  useClosingConfirmation(amount !== '')

  const quote = useMutation({ mutationFn: () => bank.fxQuote({ fromAccountId: from, toAccountId: to, amountMinor: amountMinor as string }) })
  const qd = quote.data?.quote
  const ready = !!a && !!b && !!amountMinor && !quote.isPending
  const review = () => quote.mutate(undefined, { onSuccess: () => setOpen(true) })
  const native = useMainButton(list.length > 0 ? { text: 'Review', onClick: review, enabled: ready, loading: quote.isPending } : null)
  const done = () => { key.reset(); setOpen(false); quote.reset(); setAmount(''); nav('/bank') }
  const swap = () => { if (!b) return; setFromSel(to); setTo(from); quote.reset() }

  return (
    <BankShell title="Convert">
      <div className="pt-3 pb-28 max-w-xl min-[900px]:max-w-none mx-auto w-full">
        {accounts.isLoading && (
          <div className="px-4 space-y-3" role="status" aria-label="Loading"><Skeleton className="h-14 w-full" /><Skeleton className="h-14 w-full" /><Skeleton className="h-10 w-40" /></div>
        )}
        {accounts.isError && <ErrorState what="Couldn't load your accounts." error={accounts.error} onRetry={() => void accounts.refetch()} />}
        {accounts.isSuccess && list.length < 2 && (
          <EmptyState icon="convert" title="Convert needs two accounts" body="Open a second account in another currency from the home screen, then move money between them here." action={<Button variant="text" onClick={() => nav('/bank')}>Go to home</Button>} />
        )}
        {list.length >= 2 && (
          <>
            <div className="px-4">
              <p className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">From</p>
              <AccountSelect accounts={list} value={from} onChange={(v) => { setFromSel(v); if (v === to) setTo(''); quote.reset() }} exclude={to} title="Convert from" />
              <div className="mt-3 flex items-center justify-between">
                <p className="text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)]">To</p>
                <button type="button" aria-label="Swap accounts" disabled={!b} onClick={swap} className="bk-press bk-focus -my-1 -mr-1.5 w-11 h-11 grid place-items-center text-[var(--bk-ink-2)] disabled:text-[var(--bk-disabled-ink)]">
                  <span className="w-9 h-9 grid place-items-center rounded-full bg-[var(--bk-raised)] border border-[var(--bk-line-strong)]"><Icon name="convert" size={18} /></span>
                </button>
              </div>
              <AccountSelect accounts={list} value={to} onChange={(v) => { setTo(v); quote.reset() }} exclude={from} placeholder="Choose where it goes" title="Convert to" />
              <p className="mt-2 min-h-[18px] text-[13px] leading-[18px] text-[var(--bk-ink-2)]" aria-live="polite">
                {qd && b ? <>You get about <span className="bk-num font-medium text-[var(--bk-ink)]">{moneyText(qd.expectedToMinor, b.decimals, qd.toAsset)}</span> · 1 {qd.fromAsset} = {qd.rate} {qd.toAsset}</> : b ? (amountMinor ? 'The exact rate is shown when you review.' : 'Enter an amount to review.') : 'Choose where the money goes.'}
              </p>
            </div>
            <div className="mt-4">
              <AmountInput
                value={amount}
                onChange={(v) => { setAmount(v); quote.reset() }}
                asset={a?.asset ?? 'USDC'}
                decimals={a?.decimals ?? 6}
                availableMinor={a?.balanceMinor ?? null}
                error={quote.isError ? humanError(quote.error) : null}
              />
            </div>
          </>
        )}
      </div>
      {list.length >= 2 && !native && <StickyAction><Button block disabled={!ready} loading={quote.isPending} onClick={review}>Review</Button></StickyAction>}
      {open && qd && a && b && (
        <MoneyAction
          intent={['fx', from, to, a?.asset, b?.asset, amountMinor]}
          title="Review conversion"
          lead="You convert"
          amount={<AmountDisplay size="lg" minor={qd.fromAmountMinor} decimals={a.decimals} asset={qd.fromAsset} />}
          rows={[
            { label: 'You get about', value: moneyText(qd.expectedToMinor, b.decimals, qd.toAsset) },
            { label: 'At least', value: moneyText(qd.minToMinor, b.decimals, qd.toAsset) },
            { label: 'Rate', value: `1 ${qd.fromAsset} = ${qd.rate} ${qd.toAsset}` },
            ...(gas(qd.estimatedGasUsd) ? [{ label: 'Network fee', value: gas(qd.estimatedGasUsd) as string }] : []),
            { label: 'From', value: `${a.label || humanizeKey(a.kind)} · ${a.asset} on ${chainName(a.chain)}` },
            { label: 'Into', value: `${b.label || humanizeKey(b.kind)} · ${b.asset} on ${chainName(b.chain)}` },
          ]}
          confirmLabel={`Convert ${exactMoneyText(qd.fromAmountMinor, a.decimals, qd.fromAsset)}`}
          run={async (k) => {
            // MONEY-PATH: same fingerprint as before (identical JSON, so the same stored key); MoneyAction resets it on success and settles on definitive failure.
            const r = await bank.fxExecute({ fromAccountId: from, toAccountId: to, amountMinor: amountMinor as string, minToMinor: qd.minToMinor }, k)
            sent.current = true
            return r
          }}
          trackId={transferIdOf.fx}
          successText={`Converted. The money is in ${b.label || humanizeKey(b.kind)}.`}
          onClose={() => { if (sent.current) { sent.current = false; done() } else setOpen(false) }}
        />
      )}
    </BankShell>
  )
}
