/**
 * Wagmi config for the BANK sign-in only (mounted by components/bank/wallet/BankWalletProvider in web mode).
 * The trading terminal keeps its own config in ./wagmi.ts and is not touched. No RainbowKit here: the bank has its own wallet picker
 * (components/bank/wallet/WalletPicker) built on plain wagmi hooks, so the connectors below are plain wagmi connectors.
 *
 * Nothing is persisted or auto-restored by wagmi (`storage: null`, no reconnectOnMount): a page load never inherits a connection. The bank
 * remembers only the last-used wallet's id and name (walletUtil.rememberWallet) and reconnects it silently when it is still authorised.
 *
 * Reads never go through the browser: every chain gets a REJECTING transport, so wagmi makes no RPC calls of its own and no public RPC is
 * ever contacted. Calls that must reach the wallet (accounts, personal_sign, typed data, switch chain) use the wallet's own provider.
 */
import { createConfig, custom } from 'wagmi'
import { coinbaseWallet, injected, walletConnect } from 'wagmi/connectors'
import { arbitrum, base, mainnet, optimism, polygon } from 'wagmi/chains'
import { ledgerConnectKit } from './ledgerConnectKit'
import { BANK_CHAINS, WALLETCONNECT_CONFIGURED, walletConnectProjectId as projectId } from './bankWalletConfig'

type Eth = { isMetaMask?: boolean; isBraveWallet?: boolean; isOkxWallet?: boolean; isBitKeep?: boolean; isBitgetWallet?: boolean; isImToken?: boolean; isAmbire?: boolean; isCoinbaseWallet?: boolean; providers?: Eth[] }
type Win = { ethereum?: Eth; okxwallet?: Eth; bitkeep?: { ethereum?: Eth } }

/** Connector ids the picker looks up. EIP-6963 wallets get their own rdns id and are preferred over these fallbacks when announced. */
export const BANK_CONNECTOR = { metamask: 'bank.metamask', okx: 'bank.okx', bitget: 'bank.bitget', imtoken: 'bank.imtoken', ambire: 'bank.ambire', coinbase: 'coinbaseWalletSDK', ledger: 'ledgerConnectKit', walletConnect: 'walletConnect' } as const

const named = (id: string, name: string, pick: (w: Win) => Eth | undefined) =>
  injected({ target: () => ({ id, name, provider: (w: unknown) => pick(w as Win) as never }) })

const rejectRead = custom({ request: async () => { throw new Error('Reads go through the Suwappu Bank API, not the browser.') } })

const connectors = [
  named(BANK_CONNECTOR.metamask, 'MetaMask', (w) => (w.ethereum?.providers ?? (w.ethereum ? [w.ethereum] : [])).find((p) => p.isMetaMask && !p.isBraveWallet && !p.isOkxWallet && !p.isBitKeep && !p.isBitgetWallet && !p.isImToken && !p.isAmbire && !p.isCoinbaseWallet)),
  coinbaseWallet({ appName: 'Suwappu Bank', version: '4', preference: { options: 'smartWalletOnly', telemetry: false } }),
  named(BANK_CONNECTOR.okx, 'OKX Wallet', (w) => w.okxwallet),
  named(BANK_CONNECTOR.bitget, 'Bitget Wallet', (w) => w.bitkeep?.ethereum),
  named(BANK_CONNECTOR.imtoken, 'imToken', (w) => (w.ethereum?.isImToken ? w.ethereum : undefined)),
  ledgerConnectKit({ projectId }),
  named(BANK_CONNECTOR.ambire, 'Ambire', (w) => (w.ethereum?.isAmbire ? w.ethereum : undefined)),
  ...(WALLETCONNECT_CONFIGURED ? [walletConnect({ projectId, showQrModal: false, metadata: { name: 'Suwappu Bank', description: 'Suwappu Bank', url: typeof window !== 'undefined' ? window.location.origin : 'https://suwappu.bot', icons: [] } })] : []),
]

export const bankWagmiConfig = createConfig({
  chains: BANK_CHAINS,
  connectors,
  transports: { [mainnet.id]: rejectRead, [base.id]: rejectRead, [polygon.id]: rejectRead, [arbitrum.id]: rejectRead, [optimism.id]: rejectRead },
  storage: null,
  multiInjectedProviderDiscovery: true,
  ssr: false,
})
