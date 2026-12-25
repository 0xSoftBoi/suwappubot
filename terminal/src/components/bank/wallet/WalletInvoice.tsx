import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { bankWalletTx, fetchPublicInvoice, formatMinor, type PublicInvoice } from '../../../lib/bankApi'
import { Button, ErrorState } from '../ui'
import { Card, Notice, Row, TxFlow, WalletPage } from './WalletKit'
import { CHAIN_NAME_TO_ID } from './tokenRegistry'

/** "Pay with your wallet" for a signed-in wallet session. Amount and pay-to come from the PUBLIC invoice and must match the decoded tx. */
export function WalletInvoicePay({ inv }: { inv: PublicInvoice }) {
  const [go, setGo] = useState(false)
  const req = inv.paymentRequest
  const live = useQuery({ queryKey: ['public-invoice', inv.slug, 'wallet'], queryFn: () => fetchPublicInvoice(inv.slug), enabled: go, refetchInterval: (q) => (q.state.data?.status === 'paid' ? false : 5000) })
  if (!req || req.family !== 'evm') return <Notice tone="warn">This invoice can't be paid from a wallet here.</Notice>
  const amount = `${formatMinor(req.payAmountMinor, inv.decimals, { maxFrac: inv.decimals })} ${inv.symbol}`
  if (!go) return (
    <div data-testid="wallet-invoice-pay">
      <p className="text-[14px] leading-5 text-[var(--bk-ink-2)]">Pay <span className="bk-num font-semibold">{amount}</span> on {inv.chainName} straight from your wallet.</p>
      <div className="mt-3"><Button block onClick={() => setGo(true)}>Pay with your wallet</Button></div>
    </div>
  )
  const paid = (live.data?.status ?? inv.status) === 'paid'
  return (
    <div>
      {paid && <Notice tone="info">This invoice is paid. Thank you.</Notice>}
      <TxFlow
        expect={{ recipient: req.payTo, amountMinor: req.payAmountMinor, chainId: CHAIN_NAME_TO_ID[String(req.chain).toLowerCase()] ?? -1, asset: inv.symbol }}
        build={() => bankWalletTx.invoicePay(inv.slug)}
        doneLead="Payment sent — waiting for confirmation"
        extraRows={<Row k="Invoice" v={inv.slug} mono />}
        note={<Notice tone="warn">Don't change the amount in your wallet. This exact amount ({amount}) is what marks the invoice as paid; a different amount is not matched automatically.</Notice>}
        onCancel={() => setGo(false)}
      />
    </div>
  )
}

const slugOf = (t: string) => { const m = t.trim().match(/\/pay\/([A-Za-z0-9_-]+)/); const s = m ? m[1] : t.trim(); return /^[A-Za-z0-9_-]{6,64}$/.test(s) ? s : null }

export function WalletPayPage() {
  const nav = useNavigate()
  const [text, setText] = useState(''); const [slug, setSlug] = useState<string | null>(null)
  const q = useQuery({ queryKey: ['public-invoice', slug], queryFn: () => fetchPublicInvoice(slug!), enabled: !!slug, retry: false })
  const inv = q.data
  const payable = !!inv && !['paid', 'void', 'draft', 'cancelled'].includes(inv.status) && inv.walletCheckout !== 'unavailable' && inv.walletCheckout !== 'unavailable_after_partial'
  return (
    <WalletPage title="Pay an invoice">
      <p className="text-[14px] leading-5 text-[var(--bk-ink-2)]">Paste an invoice link or its code. You'll review it and pay from your wallet.</p>
      <form className="mt-4" onSubmit={(e) => { e.preventDefault(); setSlug(slugOf(text)) }}>
        <input aria-label="Invoice link or code" className="w-full min-h-[48px] rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] px-3 text-[16px] bk-focus" placeholder="https://…/pay/…" value={text} onChange={(e) => { setText(e.target.value); setSlug(null) }} spellCheck={false} />
        {text !== '' && !slugOf(text) && <p role="alert" className="mt-1 text-[13px] text-[var(--bk-fail)]">That doesn't look like an invoice link or code.</p>}
        <div className="mt-3"><Button type="submit" block disabled={!slugOf(text)} loading={q.isFetching}>Find invoice</Button></div>
      </form>
      {q.isError && <ErrorState what="Couldn't find that invoice." error={q.error} onRetry={() => void q.refetch()} />}
      {inv && (
        <div className="mt-5">
          <Card label="Invoice">
            <p className="text-[13px] text-[var(--bk-ink-2)]">{inv.issuerName ? `Request from ${inv.issuerName}` : 'Payment request'}</p>
            <p className="bk-num text-[26px] leading-8 font-semibold">{formatMinor(inv.amountDueMinor ?? inv.amountMinor, inv.decimals, { maxFrac: inv.decimals })} {inv.symbol}</p>
            {inv.memo && <p className="text-[14px] break-words">{inv.memo}</p>}
            <p className="text-[12px] text-[var(--bk-ink-2)]">on {inv.chainName} · {inv.status}</p>
          </Card>
          <div className="mt-4">{payable ? <WalletInvoicePay inv={inv} /> : <Notice tone="warn">{inv.status === 'paid' ? 'This invoice is already paid.' : "This invoice can't be paid from a wallet right now."}</Notice>}</div>
        </div>
      )}
      <div className="mt-2"><Button variant="text" onClick={() => nav('/bank/wallet')}>Back to your wallet</Button></div>
    </WalletPage>
  )
}
