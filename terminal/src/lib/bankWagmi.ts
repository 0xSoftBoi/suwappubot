/**
 * Wagmi/RainbowKit config for the BANK sign-in only (mounted by components/bank/wallet/BankWalletProvider in web mode).
 * The trading terminal keeps its own config in ./wagmi.ts and is not touched. Separate storage key: connecting or
 * disconnecting here never changes the trading terminal's wallet state.
 *
 * Reads never go through the browser: every chain gets a REJECTING transport, so wagmi makes no RPC calls of its own and no
 * public RPC is ever contacted. Calls that must reach the wallet (accounts, personal_sign, typed data, switch chain)
 * use the wallet's own provider. Reads come from the bank API.
 */
import { getDefaultConfig } from '@rainbow-me/rainbowkit'
import { bitgetWallet, imTokenWallet, injectedWallet, metaMaskWallet, okxWallet, walletConnectWallet, coinbaseWallet as rkCoinbaseWallet } from '@rainbow-me/rainbowkit/wallets'
import { createConnector, createStorage, custom } from 'wagmi'
import { coinbaseWallet as coinbaseConnector } from 'wagmi/connectors'
import { arbitrum, base, mainnet, optimism, polygon } from 'wagmi/chains'
import { ledgerConnectKitWallet } from './ledgerConnectKit'

import { BANK_CHAINS, WALLETCONNECT_CONFIGURED, walletConnectProjectId as projectId } from './bankWalletConfig'

type WalletFactory = typeof metaMaskWallet

/** Without a WalletConnect project id a QR/mobile path cannot work: drop it so the modal shows "install" instead of a broken pairing. */
const withoutQr = (f: WalletFactory): WalletFactory => ((p: Parameters<WalletFactory>[0]) => {
  const { qrCode: _q, mobile: _m, ...rest } = f(p) as ReturnType<WalletFactory> & { qrCode?: unknown; mobile?: unknown }
  return rest
}) as WalletFactory
const maybe = (f: WalletFactory): WalletFactory => (WALLETCONNECT_CONFIGURED ? f : withoutQr(f))

/** Coinbase Wallet with Smart Wallet only (passkey popup at keys.coinbase.com). Built locally: RainbowKit's coinbaseWallet reads a shared mutable `preference`. */
type AppParams = Parameters<WalletFactory>[0] & { appName: string; appIcon?: string }
const coinbaseSmartWallet: WalletFactory = ((p: AppParams) => {
  const base = rkCoinbaseWallet({ appName: p.appName, appIcon: p.appIcon })
  return {
    ...base,
    name: 'Coinbase Wallet',
    qrCode: undefined,
    createConnector: (details: Parameters<typeof base.createConnector>[0]) => {
      const c = coinbaseConnector({ appName: p.appName, appLogoUrl: p.appIcon, version: '4', preference: { options: 'smartWalletOnly', telemetry: false } })
      return createConnector((config) => ({ ...c(config), ...details }))
    },
  }
}) as unknown as WalletFactory

const walletConnectLabelled: WalletFactory = ((p: AppParams) => ({
  ...walletConnectWallet(p),
  name: 'WalletConnect',
  shortName: 'WalletConnect',
})) as unknown as WalletFactory

// eth_call -> '0x' (empty result) so RainbowKit's built-in ENS lookup resolves to "no name" instead of erroring in a render loop. Anything else is refused.
const rejectRead = custom({ request: async ({ method }: { method: string }) => { if (method === 'eth_call') return '0x'; throw new Error('Reads go through the Suwappu Bank API, not the browser.') } })

const wallets = [
  { groupName: 'Wallets', wallets: [
    maybe(metaMaskWallet),
    coinbaseSmartWallet,
    maybe(okxWallet),
    maybe(bitgetWallet),
    maybe(imTokenWallet),
    () => ledgerConnectKitWallet({ projectId }),
    ...(WALLETCONNECT_CONFIGURED ? [walletConnectLabelled] : []),
  ] },
  // Other EIP-6963 wallets (Ambire extension, Rabby, ...) are discovered by wagmi and listed once under "Installed".
  { groupName: 'More', wallets: [injectedWallet] },
]

export const bankWagmiConfig = getDefaultConfig({
  appName: 'Suwappu Bank',
  projectId,
  chains: BANK_CHAINS,
  transports: { [mainnet.id]: rejectRead, [base.id]: rejectRead, [polygon.id]: rejectRead, [arbitrum.id]: rejectRead, [optimism.id]: rejectRead },
  wallets,
  storage: createStorage({ storage: typeof window !== 'undefined' ? window.localStorage : undefined, key: 'suwappu-bank' }),
  multiInjectedProviderDiscovery: true,
  ssr: false,
})
