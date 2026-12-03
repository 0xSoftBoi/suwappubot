import { useAccount } from 'wagmi'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { networkName } from './walletUtil'

/**
 * "Your wallet" home for a wallet session with no Suwappu account. WP-W5 builds the non-custodial balances / send / receive screens
 * INSIDE components/bank/wallet/ and replaces the placeholder card below; nothing here is invented data.
 */
export function WalletHome() {
  const s = useBankSession()
  const { connector, chainId } = useAccount()
  const net = chainId ?? s.walletChainId
  return (
    <div className="px-4 py-8 min-[900px]:px-0 max-w-[560px] mx-auto" data-testid="wallet-home">
      <h1 className="bk-display text-[26px] leading-8">Your wallet</h1>
      <section aria-label="Connected wallet" className="mt-5 rounded-[var(--bk-r-surface)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] p-4">
        <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Signed in with</p>
        <p className="mt-1 text-[15px] leading-[22px] font-medium">{connector?.name ?? 'Your wallet'}</p>
        <p className="bk-mono mt-0.5 text-[14px] leading-5 break-all">{s.walletAddress}</p>
        <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Network: {networkName(net)}</p>
      </section>
      <section aria-label="Open a Suwappu account" className="mt-4 rounded-[var(--bk-r-surface)] border border-dashed border-[var(--bk-line-strong)] p-4">
        <div className="flex items-center gap-2">
          <h2 className="text-[16px] leading-6 font-semibold">Open a Suwappu account</h2>
          <span className="rounded-full bg-[var(--bk-pending-wash)] px-2 py-0.5 text-[12px] leading-4 text-[var(--bk-pending)]">Coming with the next step</span>
        </div>
        <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">A Suwappu account holds your money for you, so earn, credit, payroll, cards and claim links work. It is optional: your wallet keeps its own funds and Suwappu holds nothing unless you open one.</p>
        <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">You can't open one yet from this page. Signing in did not move any funds.</p>
      </section>
    </div>
  )
}
