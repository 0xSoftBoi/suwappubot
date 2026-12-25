/**
 * Address families. A quote leg is EVM, Solana or Tron, and one address can only
 * serve legs of its own family. MONEY-PATH: the Tron rules here decide who a
 * cross-chain swap pays out to. Pure (no I/O, no service imports).
 */
import type { AgentErrorCode } from './agentError'
import { isTronAddress, isTronChain, looksLikeTronAddress } from './tron'

export type ChainFamily = 'evm' | 'solana' | 'tron'

/** LI.FI's Solana id as a string; mirrors SOLANA_LIFI_CHAIN_ID in services/TokenService.ts. */
const SOLANA_NUMERIC_ID = '1151111081099710'

/**
 * Quote-only address placeholders: Li.Fi validates the address format per chain,
 * so each leg needs a well-formed address for its own chain. No one holds a key
 * for these, so a transaction that pays one of them must never be handed out.
 */
export const QUOTE_PLACEHOLDERS: Record<ChainFamily, string> = {
	evm: '0x0000000000000000000000000000000000000001',
	solana: '11111111111111111111111111111111', // system program: valid base58, never a real user
	tron: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKLxmGkn', // account 0x41 00..01, the Tron spelling of the EVM one
}

export function isQuotePlaceholder(addr: string | undefined): boolean {
	return !!addr && Object.values(QUOTE_PLACEHOLDERS).includes(addr)
}

/** Family of a chain key, alias or numeric id. Anything unrecognised reads as EVM; chain lookup rejects it later. */
export function chainFamilyOf(chain: string | number): ChainFamily {
	if (isTronChain(chain)) return 'tron'
	const n = String(chain).toLowerCase().trim()
	return n === 'solana' || n === 'sol' || n === SOLANA_NUMERIC_ID ? 'solana' : 'evm'
}

const EVM_RE = /^0x[0-9a-fA-F]{40}$/
const SOLANA_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

export function isAddressOfFamily(addr: unknown, family: ChainFamily): addr is string {
	if (typeof addr !== 'string') return false
	if (family === 'tron') return isTronAddress(addr)
	if (family === 'evm') return EVM_RE.test(addr) && !/^0x0{40}$/i.test(addr)
	// A Tron address also fits Solana's base58 shape, so rule it out explicitly.
	return SOLANA_RE.test(addr) && !looksLikeTronAddress(addr)
}

/** Base58 is case-sensitive; only EVM hex may be compared case-insensitively. */
export function sameAddress(a: unknown, b: unknown, family: ChainFamily): boolean {
	if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
	return family === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b
}

const ADDRESS_KIND: Record<ChainFamily, string> = {
	evm: 'an EVM address (0x...)',
	solana: 'a Solana address (base58)',
	tron: 'a Tron address (T..., with a valid checksum)',
}

export interface QuoteProblem {
	code: AgentErrorCode
	message: string
	hint?: string
}

/**
 * Tron-specific preflight for a quote request, run before any provider call.
 * Null means nothing Tron-related is wrong. Quotes with no Tron leg are only
 * refused when they carry a Tron address, which the Solana shape would accept.
 */
export function tronQuoteProblem(q: {
	fromChain: string
	toChain: string
	walletAddress?: string | undefined
	toWalletAddress?: string | undefined
}): QuoteProblem | null {
	const from = chainFamilyOf(q.fromChain)
	const to = chainFamilyOf(q.toChain)
	if (from === 'tron' && to === 'tron') {
		return {
			code: 'CHAIN_UNSUPPORTED',
			message: 'Same-chain swaps on Tron are not available through the agent API. Tron is supported for cross-chain swaps only.',
			hint: 'Set from_chain and to_chain to different chains, e.g. {"from_chain": "tron", "to_chain": "solana"}.',
		}
	}
	const touchesTron = from === 'tron' || to === 'tron'
	const check = (field: string, addr: string | undefined, family: ChainFamily, chain: string): QuoteProblem | null => {
		if (!addr) return null
		if (touchesTron ? isAddressOfFamily(addr, family) : !looksLikeTronAddress(addr)) return null
		return { code: 'VALIDATION_ERROR', message: `${field} must be ${ADDRESS_KIND[family]} because it is used on ${chain}.` }
	}
	return (
		check('wallet_address', q.walletAddress, from, q.fromChain) ??
		check('to_wallet_address', q.toWalletAddress, to, q.toChain)
	)
}

/** The parts of a Li.Fi SwapQuote the rules below read. */
export interface RoutedQuote {
	fromChain?: string
	toChain?: string
	_rawQuote?: { action?: { fromChainId?: number; toChainId?: number; fromAddress?: string; toAddress?: string } }
}

export function quoteFamilies(quote: RoutedQuote | null | undefined): { from: ChainFamily; to: ChainFamily } {
	const action = quote?._rawQuote?.action
	return {
		from: chainFamilyOf(action?.fromChainId ?? quote?.fromChain ?? ''),
		to: chainFamilyOf(action?.toChainId ?? quote?.toChain ?? ''),
	}
}

export function quoteTouchesTron(quote: RoutedQuote | null | undefined): boolean {
	const f = quoteFamilies(quote)
	return f.from === 'tron' || f.to === 'tron'
}

/**
 * MONEY-PATH. For a self-signed swap with a Tron leg: the quote must spend from
 * `wallet` and pay a real address on the destination chain. The two legs use
 * different address families, so the recipient can never equal the sender; it
 * is the to_wallet_address the caller gave at quote time. Null means safe to sign.
 */
export function tronSwapBindingProblem(quote: RoutedQuote, wallet: string): QuoteProblem | null {
	const { from, to } = quoteFamilies(quote)
	const action = quote._rawQuote?.action
	if (!isAddressOfFamily(wallet, from)) {
		return { code: 'VALIDATION_ERROR', message: `wallet_address must be ${ADDRESS_KIND[from]} for this quote.` }
	}
	if (!sameAddress(action?.fromAddress, wallet, from)) {
		return {
			code: 'VALIDATION_ERROR',
			message: 'This quote was not built for wallet_address; request a new quote with wallet_address set',
		}
	}
	if (!isAddressOfFamily(action?.toAddress, to) || isQuotePlaceholder(action?.toAddress)) {
		return {
			code: 'VALIDATION_ERROR',
			message: `This quote has no recipient on the destination chain; request a new quote with to_wallet_address set to ${ADDRESS_KIND[to]}.`,
			hint: 'POST /v1/agent/quote with both "wallet_address" (sender) and "to_wallet_address" (recipient).',
		}
	}
	return null
}

/** Managed wallets exist on EVM and Solana only, so server-signed swaps can neither spend from nor pay out to Tron. */
export function managedTronProblem(quote: RoutedQuote | null | undefined): QuoteProblem | null {
	const { from, to } = quoteFamilies(quote)
	if (from !== 'tron' && to !== 'tron') return null
	return {
		code: 'CHAIN_UNSUPPORTED',
		message:
			from === 'tron'
				? 'Managed execution is not supported from Tron: there are no managed Tron wallets. Nothing was signed or sent.'
				: "Managed execution cannot pay out to Tron: it only pays the agent's own managed wallets, and there are no managed Tron wallets. Nothing was signed or sent.",
		hint: 'Use POST /v1/agent/swap with the quote_id to get an unsigned transaction and sign it with your own wallet.',
	}
}

/**
 * Circle stopped minting USDC on Tron on 2024-02-21 and ended direct redemption
 * in February 2025. The token still trades, so it is quotable, with a warning.
 */
export function tronTokenWarnings(legs: Array<{ family: ChainFamily; symbol: string }>): string[] {
	return legs.some((l) => l.family === 'tron' && l.symbol.toUpperCase() === 'USDC')
		? ['Circle no longer issues or redeems USDC on Tron. USDT is the actively issued stablecoin there.']
		: []
}
