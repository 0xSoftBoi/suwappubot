import type { ReactNode } from 'react'
import { WagmiProvider } from 'wagmi'
import { bankWagmiConfig } from '../../../lib/bankWagmi'

/** The bank's own WagmiProvider (nearest provider wins, so every wagmi hook under /bank reads THIS config, not the trading terminal's). No RainbowKit. */
export default function BankWalletProviderInner({ children }: { children: ReactNode }) {
  return <WagmiProvider config={bankWagmiConfig} reconnectOnMount={false}>{children}</WagmiProvider>
}
