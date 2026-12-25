/**
 * Tron primitives for the agent API: address validation, chain identity and the
 * unsigned-transaction shape. Pure (no I/O, no service imports).
 *
 * Facts below come from LI.FI's Tron docs
 * (docs.li.fi/introduction/lifi-architecture/tron-overview, read 2026-12-25):
 *  - chain id 728126428, key TRN; native TRX is T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb, 6 decimals
 *  - addresses are Base58 and case-sensitive; the 41... hex form is not accepted
 *  - same-chain Tron swaps are not supported; Tron quotes are always cross-chain
 *  - `value` is the TRX call value in SUN and `gasLimit` the fee_limit in SUN, both hex
 *  - the object to sign is `transactionRequest.customData.tronTransaction`
 */
import { createHash } from 'node:crypto'

/** LI.FI's (and TVM's) numeric chain id for Tron mainnet. */
export const TRON_LIFI_CHAIN_ID = 728126428

/** LI.FI's address for native TRX: the all-zero account. Never a valid wallet. */
export const TRON_NATIVE_TOKEN_ADDRESS = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb'

const TRON_ADDRESS_SHAPE_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const TRON_PREFIX = 0x41

const sha256 = (b: Uint8Array): Buffer => createHash('sha256').update(b).digest()

/** True for the chain key, its alias, or the numeric id. Tolerates untyped JSON input. */
export function isTronChain(chain: unknown): boolean {
	if (typeof chain !== 'string' && typeof chain !== 'number') return false
	const n = String(chain).toLowerCase().trim()
	return n === 'tron' || n === 'trx' || n === String(TRON_LIFI_CHAIN_ID)
}

/** Has the shape of a Tron address (T + 33 base58 chars). Says nothing about the checksum. */
export function looksLikeTronAddress(addr: unknown): boolean {
	return typeof addr === 'string' && TRON_ADDRESS_SHAPE_RE.test(addr)
}

/** The 21-byte payload (0x41 + 20-byte account) of a Base58Check address, or null when invalid. */
function decodeTronAddress(addr: string): Buffer | null {
	if (!looksLikeTronAddress(addr)) return null
	let n = 0n
	for (const ch of addr) n = n * 58n + BigInt(BASE58_ALPHABET.indexOf(ch))
	const hex = n.toString(16).padStart(50, '0')
	if (hex.length !== 50) return null
	const raw = Buffer.from(hex, 'hex')
	const payload = raw.subarray(0, 21)
	if (payload[0] !== TRON_PREFIX) return null
	return sha256(sha256(payload)).subarray(0, 4).equals(raw.subarray(21)) ? payload : null
}

/** A checksum-valid Tron account address. The all-zero account (native TRX) is rejected. */
export function isTronAddress(addr: unknown): addr is string {
	if (typeof addr !== 'string' || addr === TRON_NATIVE_TOKEN_ADDRESS) return false
	return decodeTronAddress(addr) !== null
}

/** Tronscan routes transactions under a hash fragment, unlike the EVM explorers' `/tx/`. */
export const TRON_EXPLORER_TX_BASE = 'https://tronscan.org/#/transaction/'

export function tronExplorerTxUrl(txid: string): string {
	return `${TRON_EXPLORER_TX_BASE}${txid}`
}

/** The unsigned transaction object TronWeb / java-tron sign, as LI.FI returns it. */
export interface TronTransaction {
	visible?: boolean
	txID: string
	raw_data: {
		expiration?: number
		contract?: Array<{ type?: string; parameter?: { value?: { owner_address?: string } } }>
		[key: string]: unknown
	}
	raw_data_hex: string
}

export type TronUnsignedTx =
	| {
			ok: true
			transaction: {
				type: 'tron'
				chain_id: number
				from: string
				to: string
				/** TRX call value in SUN (1 TRX = 1,000,000 SUN), hex. */
				value: string
				/** Upper bound on burned TRX, in SUN, hex. */
				fee_limit: string | undefined
				tron_transaction: TronTransaction
			}
			expiresAt: string | null
	  }
	| { ok: false; message: string }

/**
 * Build the signable payload for a Tron-source quote.
 *
 * A Tron signature covers the txID (sha256 of raw_data_hex), so this checks that
 * the id matches the bytes and that the transaction spends from `wallet`. Any
 * missing or inconsistent piece is a refusal, never a partial transaction.
 */
export function buildTronUnsignedTx(
	txRequest: { to?: string; value?: string; gasLimit?: string; customData?: unknown } | undefined,
	wallet: string,
): TronUnsignedTx {
	const refuse = (why: string): TronUnsignedTx => ({
		ok: false,
		message: `The route provider did not return a usable Tron transaction (${why}). Request a new quote.`,
	})
	const custom = txRequest?.customData as { tronTransaction?: TronTransaction } | undefined
	const tx = custom?.tronTransaction
	if (!txRequest?.to || !tx || typeof tx.raw_data_hex !== 'string' || typeof tx.txID !== 'string' || !tx.raw_data) {
		return refuse('missing transaction body')
	}
	if (!/^([0-9a-fA-F]{2})+$/.test(tx.raw_data_hex)) return refuse('malformed transaction bytes')
	if (sha256(Buffer.from(tx.raw_data_hex, 'hex')).toString('hex') !== tx.txID.toLowerCase()) {
		return refuse('transaction id does not match its contents')
	}
	const owner = tx.raw_data.contract?.[0]?.parameter?.value?.owner_address
	const walletHex = decodeTronAddress(wallet)?.toString('hex')
	if (typeof owner !== 'string' || !walletHex || (owner !== wallet && owner.toLowerCase() !== walletHex)) {
		return refuse('sender does not match wallet_address')
	}
	const expiration = tx.raw_data.expiration
	return {
		ok: true,
		transaction: {
			type: 'tron',
			chain_id: TRON_LIFI_CHAIN_ID,
			from: wallet,
			to: txRequest.to,
			value: txRequest.value ?? '0x0',
			fee_limit: txRequest.gasLimit,
			tron_transaction: tx,
		},
		expiresAt:
			typeof expiration === 'number' && Number.isFinite(expiration) && Math.abs(expiration) < 8.64e15
				? new Date(expiration).toISOString()
				: null,
	}
}
