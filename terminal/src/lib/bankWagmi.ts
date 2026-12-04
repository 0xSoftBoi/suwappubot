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
import { anchorageDigitalWallet, bitgetWallet, imTokenWallet, injectedWallet, metaMaskWallet, okxWallet, walletConnectWallet, coinbaseWallet as rkCoinbaseWallet } from '@rainbow-me/rainbowkit/wallets'
import { createConnector, createStorage, custom } from 'wagmi'
import { coinbaseWallet as coinbaseConnector, injected } from 'wagmi/connectors'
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

/**
 * Ambire has no RainbowKit entry. A small NAMED row: when the Ambire extension announces itself over EIP-6963 (rdns below), RainbowKit swaps in
 * that discovered provider and lists it once; when it does not, the row shows "install the extension" (WalletConnect works too when configured).
 * No fake connector: the fallback connector only targets a real window.ethereum that identifies as Ambire.
 */
const ambireWallet = (() => ({
  id: 'ambire',
  name: 'Ambire',
  rdns: 'com.ambire.wallet',
  iconUrl: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2228%22 height=%2228%22%3E%3Crect width=%2228%22 height=%2228%22 rx=%226%22 fill=%22%236000ff%22/%3E%3Cpath d=%22M14 6l7 16h-3.2l-1.3-3.2h-5L10.2 22H7zm0 6.2l-1.6 4h3.2z%22 fill=%22%23fff%22/%3E%3C/svg%3E',
  iconBackground: '#6000ff',
  installed: typeof window !== 'undefined' && !!(window as unknown as { ethereum?: { isAmbire?: boolean } }).ethereum?.isAmbire ? true : undefined,
  downloadUrls: { browserExtension: 'https://www.ambire.com/' },
  extension: { instructions: { learnMoreUrl: 'https://www.ambire.com/', steps: [{ description: 'Install the Ambire extension, then reload this page. You can also use WalletConnect.', step: 'install', title: 'Install the Ambire extension' }] } },
  createConnector: (details: unknown) => {
    const c = injected({ target: () => ({ id: 'ambire', name: 'Ambire', provider: (w: unknown) => { const e = (w as { ethereum?: { isAmbire?: boolean } }).ethereum; return e?.isAmbire ? (e as never) : undefined } }) })
    return createConnector((config) => ({ ...c(config), ...(details as object) }))
  },
})) as unknown as WalletFactory

// eth_call -> '0x' (empty result) so RainbowKit's built-in ENS lookup resolves to "no name" instead of erroring in a render loop. Anything else is refused.
const rejectRead = custom({ request: async ({ method }: { method: string }) => {  if (method === 'eth_call') return '0x'; throw new Error('Reads go through the Suwappu Bank API, not the browser.') } })

const wallets = [
  { groupName: 'Wallets', wallets: [
    maybe(metaMaskWallet),
    coinbaseSmartWallet,
    maybe(okxWallet),
    maybe(bitgetWallet),
    maybe(imTokenWallet),
    () => ledgerConnectKitWallet({ projectId }),
    ...(WALLETCONNECT_CONFIGURED ? [anchorageDigitalWallet] : []), // WalletConnect only: hidden (named in the honest help note) until a real project id exists
    ...(WALLETCONNECT_CONFIGURED ? [walletConnectLabelled] : []),
  ] },
  // Other EIP-6963 wallets (Rabby, ...) are discovered by wagmi and listed once under "Installed".
  { groupName: 'More', wallets: [ambireWallet, injectedWallet] },
]

/**
 * A page load never inherits a wallet connection. Restoring wagmi's persisted connection (and its stale connector uid) while EIP-6963
 * providers are still announcing sends RainbowKit's modals into an infinite render loop ("Maximum update depth exceeded"), which
 * took the whole app down on reload. The bank session lives in an HttpOnly cookie, so nothing depends on the wallet staying
 * connected across loads: the user reconnects with one click (the last-used wallet is still remembered by RainbowKit).
 */
function connectionlessStorage(inner: Storage): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  return {
    getItem: (k) => {
      if (k.endsWith('recentConnectorId')) return null
      const v = inner.getItem(k)
      if (!v || !k.endsWith('.store')) return v
      try { const j = JSON.parse(v); if (j?.state) { j.state.connections = { __type: 'Map', value: [] }; j.state.current = null } return JSON.stringify(j) } catch { return null }
    },
    setItem: (k, v) => inner.setItem(k, v),
    removeItem: (k) => inner.removeItem(k),
  }
}

export const bankWagmiConfig = getDefaultConfig({
  appName: 'Suwappu Bank',
  projectId,
  chains: BANK_CHAINS,
  transports: { [mainnet.id]: rejectRead, [base.id]: rejectRead, [polygon.id]: rejectRead, [arbitrum.id]: rejectRead, [optimism.id]: rejectRead },
  wallets,
  storage: createStorage({ storage: typeof window !== 'undefined' ? connectionlessStorage(window.localStorage) : undefined, key: 'suwappu-bank' }),
  multiInjectedProviderDiscovery: true,
  ssr: false,
})
