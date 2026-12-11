import { Link, Navigate, useLocation } from 'react-router-dom'
import { NEEDS_ACCOUNT_AREAS, WALLET_ONLY_REDIRECTS } from '../../../lib/bankWebCapabilities'
import { Card } from './WalletKit'

/** Wallet session with no Suwappu account on an account-only page: redirect where a wallet equivalent exists, else the designed state. */
export default function WalletGate() {
  const { pathname } = useLocation()
  const p = pathname.replace(/\/$/, '') || '/bank'
  const to = WALLET_ONLY_REDIRECTS[p]
  if (to) return <Navigate to={to} replace />
  const area = NEEDS_ACCOUNT_AREAS[p] ?? { name: 'This area', why: 'Features that run on a Suwappu account' }
  return (
    <div className="px-4 py-8 min-[900px]:px-0 max-w-[560px] mx-auto" data-testid="needs-account">
      <Card tone="dashed">
        <p className="text-[12px] leading-4 font-semibold text-[var(--bk-pending)]">Needs a Suwappu account</p>
        <h1 className="mt-1 text-[22px] leading-7 font-medium tracking-[-0.02em]">{area.name}</h1>
        <p className="mt-1 text-[14px] leading-5 text-[var(--bk-ink-2)]">{area.why} work on a Suwappu account, which holds money for you. You signed in with just a wallet, which keeps its own funds and works for sending, receiving and paying invoices.</p>
        <Link to="/bank/wallet/open" className="bk-press bk-focus mt-4 inline-flex h-11 items-center rounded-[var(--bk-r-control)] bg-[var(--bk-accent)] px-4 text-[15px] font-semibold text-[var(--bk-on-accent)]">Open a Suwappu account</Link>
        <Link to="/bank/wallet" className="bk-focus ml-2 inline-flex min-h-[44px] items-center px-2 text-[15px] font-semibold text-[var(--bk-accent)]">Back to your wallet</Link>
      </Card>
    </div>
  )
}
