import type { ReactNode } from 'react'
import { WagmiProvider } from 'wagmi'
import { RainbowKitProvider, darkTheme } from '@rainbow-me/rainbowkit'
import { bankWagmiConfig } from '../../../lib/bankWagmi'

export default function BankWalletProviderInner({ children }: { children: ReactNode }) {
  return (
    <WagmiProvider config={bankWagmiConfig} reconnectOnMount={false}>
      <RainbowKitProvider modalSize="compact" theme={darkTheme({ accentColor: '#e58d2b', accentColorForeground: '#1a1206', borderRadius: 'medium' })}>{children}</RainbowKitProvider>
    </WagmiProvider>
  )
}
