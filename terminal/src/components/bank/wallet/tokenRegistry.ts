/**
 * STATIC client registry of the bank's EVM stablecoins. Copied from api-ts/src/services/bank/assets.ts (BANK_ASSETS, public on-chain
 * constants). SECURITY: chain + token for every transaction are pinned HERE, never taken from an API response.
 */
export type RegToken = { address: `0x${string}`; decimals: number }
export const TOKEN_REGISTRY: Record<number, Record<string, RegToken>> = {
  1: { USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 }, USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 }, EURC: { address: '0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c', decimals: 6 } },
  8453: { USDC: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 }, USDT: { address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', decimals: 6 }, EURC: { address: '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42', decimals: 6 } },
  137: { USDC: { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 }, USDT: { address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 } },
  42161: { USDC: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 }, USDT: { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 } },
  10: { USDC: { address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 } },
}
export const registryToken = (chainId: number, asset: string): RegToken | null => TOKEN_REGISTRY[chainId]?.[asset.toUpperCase()] ?? null
/** Chain name (as the account/invoice views name it) -> chain id. */
export const CHAIN_NAME_TO_ID: Record<string, number> = { ethereum: 1, base: 8453, polygon: 137, arbitrum: 42161, optimism: 10 }
