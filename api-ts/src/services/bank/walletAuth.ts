/**
 * Wallet sign-in + wallet approvals (WP-W1 / WP-W2). MONEY-PATH + SECURITY.
 *  - signature checks use viem's public-client verifiers (ERC-6492 universal validator: EOA ecrecover, deployed ERC-1271, undeployed ERC-6492)
 *    on the RPC of the chain in the signed message / session. Any non-"invalid" failure (RPC down, timeout) throws WalletVerifyUnavailable
 *    and callers answer 503: an unverifiable signature is NEVER treated as valid.
 *  - user resolution mirrors the Python terminal sign-in (api/main.py /auth/turnkey/verify): wallets.address ILIKE addr -> that user, else a
 *    wallet-only user (telegram_id NULL, username web_<addr[:8]>) + an `external` evm wallet row.
 */
import { asc, eq, ilike, sql } from 'drizzle-orm'
import { type Hex, createPublicClient, getAddress, http, isAddress } from 'viem'
import { CHAIN_ID_TO_KEY } from '../../config/chains'
import { type DbClient } from '../../db'
import { type BankWebApproval, users, wallets } from '../../db/schema'
import { logger } from '../../lib/logger'
import { BANK_ASSETS, fromMinor } from './assets'
import { rpcUrlFor } from './chainRpc'
import { type ApprovalSummary } from './approvalSummary'

export class WalletVerifyUnavailable extends Error {}

/** EVM chains the bank supports (asset registry). */
export const bankEvmChainIds = (): number[] => [...new Set(BANK_ASSETS.filter((a) => a.family === 'evm' && a.chainId != null).map((a) => a.chainId as number))]
export const isBankEvmChain = (id: number): boolean => bankEvmChainIds().includes(id)

export const normaliseAddress = (a: unknown): { checksum: string; lower: string } | null => {
	if (typeof a !== 'string') return null
	const t = a.trim()
	if (!/^0x[0-9a-fA-F]{40}$/.test(t) || !isAddress(t, { strict: false })) return null
	return { checksum: getAddress(t), lower: t.toLowerCase() }
}

/** 0x + even-length hex, at most 4096 bytes (ERC-6492 wrappers carry factory calldata). */
export const MAX_SIGNATURE_HEX = 2 + 4096 * 2
export const isSignatureHex = (s: unknown): s is Hex => typeof s === 'string' && s.length >= 6 && s.length <= MAX_SIGNATURE_HEX && /^0x(?:[0-9a-fA-F]{2})+$/.test(s)

function clientFor(chainId: number) {
	const key = CHAIN_ID_TO_KEY[chainId]
	if (!key || !isBankEvmChain(chainId)) throw new WalletVerifyUnavailable('unsupported chain')
	// Bounded: one attempt, 8 s. The URL is the configured RPC for the chain (never hard-coded here).
	return createPublicClient({ transport: http(rpcUrlFor(key), { timeout: 8_000, retryCount: 0 }) })
}

/**
 * viem's verifyHash maps a failed eth_call (RPC refused / timeout / 5xx) to `false`. A `false` is only believable if the chain RPC is
 * demonstrably up and on the expected chain, so every `false` is confirmed with a cheap eth_chainId; otherwise -> 503 (never 401, never valid).
 */
async function confirmRpcUp(client: ReturnType<typeof clientFor>, chainId: number): Promise<void> {
	let id: number
	try { id = await client.getChainId() } catch (e) { return isUnavailable(e) }
	if (id !== chainId) isUnavailable(new Error('rpc chain mismatch'))
}

const isUnavailable = (e: unknown): never => {
	logger.warn({ err: e instanceof Error ? e.name : 'unknown' }, '[bank] wallet signature verification unavailable')
	throw new WalletVerifyUnavailable('verification unavailable')
}

/** personal_sign / EIP-191 over `message` (SIWE). mode 'eoa' tries ecrecover first (no RPC), then ERC-1271 / ERC-6492 on-chain. */
export async function verifyWalletMessage(a: { chainId: number; address: string; message: string; signature: Hex }): Promise<boolean> {
	const client = clientFor(a.chainId)
	try {
		const ok = await client.verifyMessage({ address: a.address as Hex, message: a.message, signature: a.signature, mode: 'eoa' })
		if (!ok) await confirmRpcUp(client, a.chainId)
		return ok
	} catch (e) {
		if (e instanceof WalletVerifyUnavailable) throw e
		return isUnavailable(e)
	}
}

/** EIP-712 over a server-built Approval. Same EOA / 1271 / 6492 coverage. */
export async function verifyWalletTypedData(a: { chainId: number; address: string; typed: ApprovalTypedData; signature: Hex }): Promise<boolean> {
	const client = clientFor(a.chainId)
	try {
		const ok = await client.verifyTypedData({
			address: a.address as Hex,
			domain: a.typed.domain,
			types: a.typed.types,
			primaryType: 'Approval',
			message: { ...a.typed.message, expiresAt: BigInt(a.typed.message.expiresAt) },
			signature: a.signature,
			mode: 'eoa',
		} as never)
		if (!ok) await confirmRpcUp(client, a.chainId)
		return ok
	} catch (e) {
		if (e instanceof WalletVerifyUnavailable) throw e
		return isUnavailable(e)
	}
}

// ---------------------------------------------------------------- user resolution (mirror of Python)
/**
 * wallets.address ILIKE addr -> that wallet's user (lowest wallet id; Python takes .first()). None -> create the wallet-only user + `external` wallet.
 * Serialised per address (advisory lock) so two first sign-ins cannot create two users.
 */
export async function resolveOrCreateWalletUser(db: DbClient, addressLower: string): Promise<{ userId: number; created: boolean }> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`bank-wallet-user:${addressLower}`}))`)
		const [w] = await tx.select({ userId: wallets.userId }).from(wallets).where(ilike(wallets.address, addressLower)).orderBy(asc(wallets.id)).limit(1)
		if (w) {
			const [u] = await tx.select({ id: users.id }).from(users).where(eq(users.id, w.userId)).limit(1)
			if (u) return { userId: u.id, created: false }
		}
		const [u] = await tx.insert(users).values({ telegramId: null, username: `web_${addressLower.slice(0, 8)}` }).returning({ id: users.id })
		await tx.insert(wallets).values({
			userId: u!.id,
			address: addressLower,
			chainType: 'evm',
			isActive: true,
			isDefault: true,
			walletProvider: 'external',
			name: 'Connected Wallet',
		})
		return { userId: u!.id, created: true }
	})
}

export const userHasTelegram = async (db: DbClient, userId: number): Promise<boolean> => {
	const [u] = await db.select({ tg: users.telegramId }).from(users).where(eq(users.id, userId)).limit(1)
	return u?.tg != null
}

// ---------------------------------------------------------------- EIP-712 Approval
export const APPROVAL_TYPES = {
	Approval: [
		{ name: 'approvalId', type: 'string' },
		{ name: 'action', type: 'string' },
		{ name: 'recipient', type: 'string' },
		{ name: 'amount', type: 'string' },
		{ name: 'amountMinor', type: 'string' },
		{ name: 'asset', type: 'string' },
		{ name: 'network', type: 'string' },
		{ name: 'payingAccount', type: 'string' },
		{ name: 'requestHash', type: 'bytes32' },
		{ name: 'expiresAt', type: 'uint256' },
		{ name: 'wallet', type: 'address' },
	],
} as const

export interface ApprovalTypedData {
	domain: { name: 'Suwappu Bank'; version: '1'; chainId: number }
	types: typeof APPROVAL_TYPES
	primaryType: 'Approval'
	message: {
		approvalId: string
		action: string
		recipient: string
		amount: string
		amountMinor: string
		asset: string
		network: string
		payingAccount: string
		requestHash: Hex
		expiresAt: number
		wallet: Hex
	}
}

/** "1.00 USDC": at least 2 decimals, trailing zeros beyond that trimmed. */
const humanAmount = (minor: string, decimals: number, asset: string): string => {
	const s = fromMinor(BigInt(minor), decimals)
	const [i, f = ''] = s.split('.')
	const frac = f.replace(/0+$/, '').padEnd(2, '0')
	return `${i}.${frac} ${asset}`
}

/** Every display field comes from the summary the SERVER stored on the approval; nothing from the client. */
export function buildApprovalTypedData(row: BankWebApproval, chainId: number, walletAddress: string): ApprovalTypedData {
	const s = row.summary as unknown as ApprovalSummary
	const amt = s.amount
	return {
		domain: { name: 'Suwappu Bank', version: '1', chainId },
		types: APPROVAL_TYPES,
		primaryType: 'Approval',
		message: {
			approvalId: row.id,
			action: String(s.title ?? ''),
			recipient: String(s.to?.display ?? ''),
			amount: amt ? humanAmount(amt.minor, amt.decimals, amt.asset) : '',
			amountMinor: amt ? String(amt.minor) : '',
			asset: amt ? String(amt.asset) : '',
			network: String(s.to?.chain ?? ''),
			payingAccount: String(s.fromAccount ?? ''),
			requestHash: `0x${row.bodyHash}` as Hex,
			expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
			wallet: getAddress(walletAddress) as Hex,
		},
	}
}
