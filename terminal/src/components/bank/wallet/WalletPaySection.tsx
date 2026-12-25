import type { PublicInvoice } from '../../../lib/bankApi'
import { WalletInvoicePay } from './WalletInvoice'

export default function WalletPaySection({ inv }: { inv: PublicInvoice }) {
  return (
    <section className="mt-10" aria-label="Pay with your wallet">
      <h2 className="px-4 mb-1 text-[17px] leading-6 font-semibold">Pay with your wallet</h2>
      <p className="px-4 mb-3 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Signed in with your wallet. This is sent from your own wallet, not held by Suwappu.</p>
      <div className="px-4"><WalletInvoicePay inv={inv} /></div>
    </section>
  )
}
