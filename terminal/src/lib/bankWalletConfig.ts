/** Side-effect-free constants for the bank wallet UI (the wagmi config itself lives in ./bankWagmi and loads only in browser mode). */
import { arbitrum, base, mainnet, optimism, polygon } from 'wagmi/chains'

export const BANK_CHAINS = [mainnet, base, polygon, arbitrum, optimism] as const
export const BANK_CHAIN_IDS: readonly number[] = BANK_CHAINS.map((c) => c.id)
export const BANK_CHAIN_NAMES: Record<number, string> = { 1: 'Ethereum', 8453: 'Base', 137: 'Polygon', 42161: 'Arbitrum', 10: 'Optimism' }

const rawProjectId = (import.meta.env.VITE_WC_PROJECT_ID as string | undefined) ?? ''
/** A real Reown/WalletConnect project id is 32 hex characters. Empty, 'demo', 'missing-see-docs' and any other placeholder are NOT configured. */
export const WALLETCONNECT_CONFIGURED = /^[0-9a-f]{32}$/i.test(rawProjectId.trim())
export const walletConnectProjectId = WALLETCONNECT_CONFIGURED ? rawProjectId.trim() : 'missing-see-docs'

