import { lazy, Suspense, type ReactNode } from 'react'
import { bankMode } from '../../../lib/bankAuth'

// Loaded only in browser (web) mode: the Mini App never downloads-and-runs the wallet config or providers.
const Inner = lazy(() => import('./BankWalletProviderInner'))

/**
 * Wallet connection layer for the bank, browser mode only. Own wagmi config + storage (lib/bankWagmi.ts), so the trading
 * terminal's wallet state is never touched. The Mini App renders its children untouched.
 */
export function BankWalletProvider({ children }: { children: ReactNode }) {
  if (bankMode() !== 'web') return <>{children}</>
  return (
    <Suspense fallback={<div role="status" aria-label="Loading" className="bk min-h-[100dvh] grid place-items-center"><span aria-hidden className="w-6 h-6 rounded-full border-2 border-[var(--bk-ink-3)] border-r-transparent animate-spin" /></div>}>
      <Inner>{children}</Inner>
    </Suspense>
  )
}
