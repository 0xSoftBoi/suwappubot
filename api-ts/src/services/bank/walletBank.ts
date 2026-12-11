/**
 * WP-W3 non-custodial "Your wallet" mode. MONEY-PATH + SECURITY.
 * The server READS chain state for the SESSION wallet and BUILDS unsigned ERC-20 transfers. It never signs, broadcasts or holds keys.
 * Every function takes the wallet address from the verified session (never from a request).
 */
import { randomUUID } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { encodeFunctionData, erc20Abi, getAddress, isAddress, zeroAddress } from 'viem'
import { CHAIN_ID_TO_KEY, getExplorerUrl } from '../../config/chains'
import { bankAccounts } from '../../db/schema/bank'
import { wallets } from '../../db/schema/wallets'
import { EnvService } from '../../config/EnvService'
import { TurnkeyService } from '../TurnkeyService'
import { bankWalletTxs } from '../../db/schema/bankWalletTxs'
import { logger } from '../../lib/logger'
import { BANK_ASSETS, type BankAsset, findAsset, fromMinor } from './assets'
import { resolveRate } from './BankBooksService'
import { parseRate } from './bankOrgPure'
import { jsonRpc, rpcUrlFor } from './chainRpc'
import { requireDb } from '../../db'
import { type BankOwner, bankDb } from './db'
import { BankError, bankErr } from './errors'
import { registerBankJob } from './jobs'

const RPC_TIMEOUT = 8_000
const CACHE_MS = 15_000
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const TRANSFER_SELECTOR = '0xa9059cbb'
const MAX_AMOUNT = 2n ** 128n - 1n

export const evmAssets = (): BankAsset[] => BANK_ASSETS.filter((a) => a.family === 'evm' && a.chainId != null)
const NATIVE: Record<string, string> = { polygon: 'POL' }
/** Wei below which a send is likely to fail on gas: ethereum 0.003, others 0.00005 (L2s / sidechains). Documented heuristic, not a guarantee. */
const lowGasWei = (chain: string): bigint => (chain === 'ethereum' ? 3_000_000_000_000_000n : 50_000_000_000_000n)

const rpc = <T>(chain: string, method: string, params: unknown[]) => jsonRpc<T>(rpcUrlFor(chain), method, params, RPC_TIMEOUT)
const big = (h: string | null | undefined): bigint => (h && h !== '0x' ? BigInt(h) : 0n)
const pad32 = (a: string) => a.replace(/^0x/, '').toLowerCase().padStart(64, '0')
const safeReason = (e: unknown): string => {
	const m = e instanceof Error ? e.message : String(e)
	return /timeout|abort/i.test(m) ? 'rpc_timeout' : 'rpc_error' // never echo upstream text (may embed provider URLs)
}

/** Short display form of an address (never an internal username). */
export const shortAddress = (a: string): string => (a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a)

// ------------------------------------------------------------------ balances

interface RateInfo { rate: string; rateSource: string; rateAsOf: string; assumedPeg: boolean }
export interface WalletChainBalances {
	chain: string; chainId: number; status: 'ok' | 'unavailable'; reason?: string; blockNumber: string | null
	native: { nativeAsset: string; balanceWei: string; lowForSend: boolean } | null
	assets: Array<{ asset: string; tokenAddress: string; decimals: number; balanceMinor: string; reporting: ({ valueMinor: string } & RateInfo) | null }>
}
export interface WalletBalances {
	walletAddress: string; asOf: string; chains: WalletChainBalances[]
	total: { currency: 'USD'; decimals: 2; totalMinor: string; excluded: Array<{ chain: string; asset: string; reason: string }>; assumedPegAssets: string[]; incomplete: boolean }
	scope: 'session_wallet'
}

const cache = new Map<string, { at: number; v: WalletBalances }>()

/** Asset minor -> USD cents, BigInt, floor (identical formula to /summary convertMinor). */
const toCents = (minor: bigint, decimals: number, rate: string): bigint => (minor * parseRate(rate) * 100n) / (10n ** BigInt(decimals) * 10n ** 12n)

async function readChain(chain: string, chainId: number, wallet: string, assets: BankAsset[]): Promise<WalletChainBalances> {
	const base = { chain, chainId, native: null, assets: [], blockNumber: null }
	try {
		// Pin ONE block per chain so every figure for the chain is consistent.
		const blockHex = await rpc<string>(chain, 'eth_blockNumber', [])
		const [nativeHex, ...bals] = await Promise.all([
			rpc<string>(chain, 'eth_getBalance', [wallet, blockHex]),
			...assets.map((a) => rpc<string>(chain, 'eth_call', [{ to: a.address, data: `0x70a08231${pad32(wallet)}` }, blockHex])),
		])
		const wei = big(nativeHex)
		return {
			chain, chainId, status: 'ok', blockNumber: big(blockHex).toString(),
			native: { nativeAsset: NATIVE[chain] ?? 'ETH', balanceWei: wei.toString(), lowForSend: wei < lowGasWei(chain) },
			assets: assets.map((a, i) => ({ asset: a.symbol, tokenAddress: a.address, decimals: a.decimals, balanceMinor: big(bals[i]).toString(), reporting: null })),
		}
	} catch (e) {
		return { ...base, status: 'unavailable', reason: safeReason(e) }
	}
}

export const walletBalances = (wallet: string): Effect.Effect<WalletBalances, BankError> =>
	Effect.gen(function* () {
		const w = getAddress(wallet)
		const hit = cache.get(w)
		if (hit && Date.now() - hit.at < CACHE_MS) return hit.v
		const all = evmAssets()
		const chains = [...new Set(all.map((a) => a.chain))]
		const reads = yield* Effect.promise(() => Promise.all(chains.map((c) => readChain(c, all.find((a) => a.chain === c)!.chainId!, w, all.filter((a) => a.chain === c)))))
		const now = new Date()
		const rates = new Map<string, RateInfo | null>()
		const symbols = [...new Set(reads.flatMap((r) => r.assets.filter((a) => a.balanceMinor !== '0').map((a) => a.asset)))]
		yield* Effect.forEach(symbols, (s) =>
			Effect.either(resolveRate(s, 'USD')).pipe(
				Effect.map((r) => {
					if (r._tag === 'Right') rates.set(s, { rate: r.right.rate, rateSource: r.right.source, rateAsOf: r.right.at.toISOString(), assumedPeg: false })
					else if (BANK_ASSETS.find((a) => a.symbol === s)?.currency === 'USD') rates.set(s, { rate: '1', rateSource: 'assumed_peg', rateAsOf: now.toISOString(), assumedPeg: true })
					else rates.set(s, null)
				}),
			), { concurrency: 4, discard: true })
		let total = 0n
		const excluded: WalletBalances['total']['excluded'] = []
		const pegged = new Set<string>()
		for (const r of reads) {
			for (const a of r.assets) {
				const bal = BigInt(a.balanceMinor)
				const rt = rates.get(a.asset) ?? null
				if (bal === 0n) { a.reporting = rt ? { valueMinor: '0', ...rt } : null; continue }
				if (!rt) { excluded.push({ chain: r.chain, asset: a.asset, reason: 'no_rate' }); continue }
				const v = toCents(bal, a.decimals, rt.rate)
				a.reporting = { valueMinor: v.toString(), ...rt }
				total += v
				if (rt.assumedPeg) pegged.add(a.asset)
			}
			if (r.status === 'unavailable') excluded.push({ chain: r.chain, asset: '*', reason: r.reason ?? 'unavailable' })
		}
		const v: WalletBalances = {
			walletAddress: w, asOf: now.toISOString(), chains: reads, scope: 'session_wallet',
			total: { currency: 'USD', decimals: 2, totalMinor: total.toString(), excluded, assumedPegAssets: [...pegged], incomplete: reads.some((r) => r.status === 'unavailable') || excluded.some((e) => e.reason === 'no_rate') },
		}
		cache.set(w, { at: Date.now(), v })
		if (cache.size > 2000) for (const [k, x] of cache) if (Date.now() - x.at > CACHE_MS) cache.delete(k)
		return v
	})

// ------------------------------------------------------------------ unsigned transfer

export interface UnsignedTx {
	success: true
	tx: { chainId: number; from: string; to: string; data: string; value: '0' }
	summary: { recipient: string; recipientLabel: 'suwappu_user_wallet' | 'suwappu_deposit_address' | null; amount: string; amountMinor: string; asset: string; network: string; tokenAddress: string }
	checks: { balanceSufficient: boolean; gasSufficient: boolean | null; recipientIsContract: boolean | null; recipientIsTokenContract: false; firstTimeRecipient: boolean | null }
	invoice?: { slug: string; payTo: string }
	account?: { id: string; label: string | null }
}

export const assetForChain = (chainId: number, symbol: string): BankAsset => {
	const key = CHAIN_ID_TO_KEY[chainId]
	const a = key ? findAsset(symbol, key) : undefined
	if (!a || a.family !== 'evm' || a.chainId !== chainId) throw bankErr('ASSET_UNSUPPORTED', `Unsupported asset ${symbol} on chain ${chainId}`)
	return a
}

export const parseAmount = (s: string): bigint => {
	if (!/^[1-9]\d{0,37}$/.test(s)) throw bankErr('VALIDATION', 'amountMinor must be a positive integer string (base units)')
	const n = BigInt(s)
	if (n > MAX_AMOUNT) throw bankErr('VALIDATION', 'amountMinor too large')
	return n
}

export const transferData = (to: string, amountMinor: bigint): `0x${string}` => encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [getAddress(to), amountMinor] })

const NETWORK_NAMES: Record<string, string> = { ethereum: 'Ethereum', base: 'Base', polygon: 'Polygon', arbitrum: 'Arbitrum One', optimism: 'OP Mainnet' }

/** Build an unsigned transfer + safety checks for the session wallet. `label` fields are looked up by the SERVER. */
export const buildUnsignedTransfer = (a: { wallet: string; asset: BankAsset; to: string; amountMinor: bigint; owner: BankOwner; extra?: Partial<Pick<UnsignedTx, 'invoice' | 'account'>> }): Effect.Effect<UnsignedTx, BankError, import('../../db').DrizzleService> =>
	bankDb(async (db) => {
		const { asset } = a
		if (!isAddress(a.to, { strict: true })) throw bankErr('VALIDATION', 'Recipient is not a valid EVM address (checksum mismatch or malformed)')
		const to = getAddress(a.to)
		if (to === zeroAddress) throw bankErr('RECIPIENT_REFUSED', 'Refusing to send to the zero address')
		if (BANK_ASSETS.some((x) => x.family === 'evm' && x.chainId === asset.chainId && x.address.toLowerCase() === to.toLowerCase())) throw bankErr('RECIPIENT_REFUSED', 'Refusing to send tokens to a token contract')
		const from = getAddress(a.wallet)
		const data = transferData(to, a.amountMinor)
		let bal: bigint, code: string | null, nativeWei: bigint
		try {
			;[bal, code, nativeWei] = await Promise.all([
				rpc<string>(asset.chain, 'eth_call', [{ to: asset.address, data: `0x70a08231${pad32(from)}` }, 'latest']).then(big),
				rpc<string>(asset.chain, 'eth_getCode', [to, 'latest']).catch(() => null),
				rpc<string>(asset.chain, 'eth_getBalance', [from, 'latest']).then(big),
			])
		} catch {
			throw bankErr('CHAIN_UNAVAILABLE', `Cannot read ${NETWORK_NAMES[asset.chain] ?? asset.chain} right now; nothing was built`)
		}
		let gasSufficient: boolean | null = null
		try {
			const [gas, price] = await Promise.all([
				rpc<string>(asset.chain, 'eth_estimateGas', [{ from, to: asset.address, data, value: '0x0' }]).then(big),
				rpc<string>(asset.chain, 'eth_gasPrice', []).then(big),
			])
			gasSufficient = nativeWei >= (gas * price * 12n) / 10n
		} catch { gasSufficient = null }
		const prev = await db.select({ id: bankWalletTxs.id }).from(bankWalletTxs).where(and(eq(bankWalletTxs.ownerId, a.owner.ownerId), eq(bankWalletTxs.chainId, asset.chainId!), sql`lower(${bankWalletTxs.toAddress}) = ${to.toLowerCase()}`)).limit(1)
		const isAcct = (await db.select({ id: bankAccounts.id }).from(bankAccounts).where(and(eq(bankAccounts.chain, asset.chain), sql`lower(${bankAccounts.address}) = ${to.toLowerCase()}`)).limit(1)).length > 0
		const linked = !isAcct && (await db.execute(sql`select 1 from wallets where lower(address) = ${to.toLowerCase()} limit 1`) as unknown as unknown[]).length > 0
		return {
			success: true as const,
			tx: { chainId: asset.chainId!, from, to: asset.address, data, value: '0' as const },
			summary: { recipient: to, recipientLabel: isAcct ? 'suwappu_deposit_address' as const : linked ? 'suwappu_user_wallet' as const : null, amount: `${fromMinor(a.amountMinor, asset.decimals)} ${asset.symbol}`, amountMinor: a.amountMinor.toString(), asset: asset.symbol, network: NETWORK_NAMES[asset.chain] ?? asset.chain, tokenAddress: asset.address },
			checks: { balanceSufficient: bal >= a.amountMinor, gasSufficient, recipientIsContract: code === null ? null : code !== '0x' && code !== '0x0', recipientIsTokenContract: false as const, firstTimeRecipient: prev.length === 0 },
			...(a.extra ?? {}),
		}
	})

// ------------------------------------------------------------------ record + activity

export interface WalletTxView {
	id: string; chainId: number; chain: string; txHash: string; asset: string; to: string; amountMinor: string; decimals: number
	status: 'pending' | 'confirmed' | 'failed'; blockNumber: string | null; createdAt: string; explorerUrl: string; direction: 'out'
}
const view = (r: typeof bankWalletTxs.$inferSelect): WalletTxView => ({
	id: r.id, chainId: r.chainId, chain: CHAIN_ID_TO_KEY[r.chainId] ?? String(r.chainId), txHash: r.txHash, asset: r.asset, to: getAddress(r.toAddress), amountMinor: r.amountMinor,
	decimals: evmAssets().find((x) => x.chainId === r.chainId && x.symbol === r.asset)?.decimals ?? 0,
	status: r.status, blockNumber: r.blockNumber, createdAt: r.createdAt.toISOString(), explorerUrl: getExplorerUrl(r.chainId, r.txHash) ?? '', direction: 'out',
})

interface RawTx { from: string; to: string | null; input: string }
interface RawReceipt { status: string; blockNumber: string; logs: Array<{ address: string; topics: string[]; data: string }> }

/** Receipt -> status. Confirmed only if the receipt succeeded AND holds the exact Transfer(from=wallet,to,amount) log of the token. */
const settle = (rc: RawReceipt, t: { token: string; wallet: string; to: string; amount: bigint }): { status: 'confirmed' | 'failed'; block: string } => {
	const block = big(rc.blockNumber).toString()
	if (rc.status !== '0x1') return { status: 'failed', block }
	const ok = rc.logs.some((l) => l.address.toLowerCase() === t.token.toLowerCase() && l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3 && `0x${l.topics[1]!.slice(26)}`.toLowerCase() === t.wallet.toLowerCase() && `0x${l.topics[2]!.slice(26)}`.toLowerCase() === t.to.toLowerCase() && big(l.data) === t.amount)
	return { status: ok ? 'confirmed' : 'failed', block }
}

export const recordWalletTx = (a: { owner: BankOwner; wallet: string; chainId: number; txHash: string }): Effect.Effect<{ tx: WalletTxView; verified: boolean }, BankError, import('../../db').DrizzleService> =>
	bankDb(async (db) => {
		if (!/^0x[0-9a-fA-F]{64}$/.test(a.txHash)) throw bankErr('VALIDATION', 'txHash must be a 32-byte hex string')
		const hash = a.txHash.toLowerCase()
		const chain = CHAIN_ID_TO_KEY[a.chainId]
		if (!chain || !evmAssets().some((x) => x.chainId === a.chainId)) throw bankErr('ASSET_UNSUPPORTED', `Unsupported chain ${a.chainId}`)
		const [existing] = await db.select().from(bankWalletTxs).where(and(eq(bankWalletTxs.chainId, a.chainId), eq(bankWalletTxs.txHash, hash))).limit(1)
		if (existing) {
			if (existing.ownerId !== a.owner.ownerId) throw bankErr('TX_NOT_FROM_WALLET', 'This transaction was not sent from your wallet')
			return { tx: view(existing), verified: existing.status !== 'pending' }
		}
		let tx: RawTx | null, rc: RawReceipt | null
		try {
			tx = await rpc<RawTx | null>(chain, 'eth_getTransactionByHash', [hash])
			rc = tx ? await rpc<RawReceipt | null>(chain, 'eth_getTransactionReceipt', [hash]) : null
		} catch { throw bankErr('CHAIN_UNAVAILABLE', 'Cannot reach the network to verify this transaction; retry shortly') }
		if (!tx) throw bankErr('NOT_FOUND', 'Transaction not found on this network yet; retry in a few seconds')
		if (tx.from.toLowerCase() !== a.wallet.toLowerCase()) throw bankErr('TX_NOT_FROM_WALLET', 'This transaction was not sent from your wallet')
		const token = evmAssets().find((x) => x.chainId === a.chainId && tx!.to && x.address.toLowerCase() === tx!.to.toLowerCase())
		const inp = tx.input.toLowerCase()
		if (!token || !inp.startsWith(TRANSFER_SELECTOR) || inp.length !== 10 + 128) throw bankErr('TX_NOT_A_TRANSFER', 'Not an ERC-20 transfer of a supported asset')
		const to = getAddress(`0x${inp.slice(10 + 24, 10 + 64)}`)
		const amount = BigInt(`0x${inp.slice(10 + 64)}`)
		const st = rc ? settle(rc, { token: token.address, wallet: a.wallet, to, amount }) : null
		const id = `wtx_${randomUUID().replace(/-/g, '')}`
		const [row] = await db.insert(bankWalletTxs).values({ id, ownerId: a.owner.ownerId, wallet: getAddress(a.wallet), chainId: a.chainId, txHash: hash, asset: token.symbol, toAddress: to, amountMinor: amount.toString(), status: st?.status ?? 'pending', blockNumber: st?.block ?? null, checkedAt: new Date() }).onConflictDoNothing().returning()
		if (!row) throw bankErr('CONFLICT', 'Transaction already recorded')
		return { tx: view(row), verified: !!st }
	})

/** Refresh pending rows from receipts. Bounded: at most `max` rows, 5 s per-row throttle. */
export async function refreshPending(db: import('../../db').DbClient, rows: Array<typeof bankWalletTxs.$inferSelect>, max = 10): Promise<void> {
	const due = rows.filter((r) => r.status === 'pending' && (!r.checkedAt || Date.now() - r.checkedAt.getTime() > 5_000)).slice(0, max)
	await Promise.all(due.map(async (r) => {
		try {
			const chain = CHAIN_ID_TO_KEY[r.chainId]!
			const rc = await rpc<RawReceipt | null>(chain, 'eth_getTransactionReceipt', [r.txHash])
			const token = evmAssets().find((x) => x.chainId === r.chainId && x.symbol === r.asset)
			if (rc && token) {
				const st = settle(rc, { token: token.address, wallet: r.wallet, to: r.toAddress, amount: BigInt(r.amountMinor) })
				await db.update(bankWalletTxs).set({ status: st.status, blockNumber: st.block, checkedAt: new Date() }).where(eq(bankWalletTxs.id, r.id))
				r.status = st.status; r.blockNumber = st.block
			} else await db.update(bankWalletTxs).set({ checkedAt: new Date() }).where(eq(bankWalletTxs.id, r.id))
		} catch (e) { logger.warn({ err: String(e), tx: r.id }, '[wallet-tx] receipt refresh failed') }
	}))
}

export const walletActivity = (a: { owner: BankOwner; cursor?: string | undefined; limit: number }) =>
	bankDb(async (db) => {
		let cond = eq(bankWalletTxs.ownerId, a.owner.ownerId) as ReturnType<typeof eq>
		if (a.cursor) {
			const m = /^(.+)\|(wtx_[0-9a-f]{32})$/.exec(Buffer.from(a.cursor, 'base64url').toString())
			const ts = m ? new Date(m[1]!) : null
			if (!m || !ts || Number.isNaN(ts.getTime())) throw bankErr('VALIDATION', 'Invalid cursor')
			cond = and(cond, sql`(${bankWalletTxs.createdAt}, ${bankWalletTxs.id}) < (${ts.toISOString()}::timestamp, ${m[2]})`) as typeof cond
		}
		const rows = await db.select().from(bankWalletTxs).where(cond).orderBy(desc(bankWalletTxs.createdAt), desc(bankWalletTxs.id)).limit(a.limit + 1)
		const page = rows.slice(0, a.limit)
		await refreshPending(db, page)
		const last = page[page.length - 1]
		return {
			items: page.map(view),
			nextCursor: rows.length > a.limit && last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url') : null,
			scope: 'sent_from_this_app' as const,
			incoming: 'not_included' as const,
		}
	})

// Background refresh so statuses settle even if the user never reopens Activity.
registerBankJob('wallet-tx-refresh', 30, async () => {
	const { runEffect } = await import('../../runtime')
	await runEffect(bankDb(async (db) => {
		const rows = await db.select().from(bankWalletTxs).where(eq(bankWalletTxs.status, 'pending')).orderBy(bankWalletTxs.createdAt).limit(50)
		await refreshPending(db, rows, 50)
	}))
})

// ------------------------------------------------------------------ custody opt-in (B5)
/**
 * MONEY-PATH + SECURITY. Gives a wallet-only user a SUWAPPU custody wallet (Turnkey sub-org, same TurnkeyService path as org/agent custody).
 * The user's external wallet is NEVER used as custody: the new wallets row is provider 'turnkey', non-default, with its own sub-org ids.
 * Fails typed: CUSTODY_UNAVAILABLE (503) when Turnkey credentials are absent or Turnkey errors. Idempotent per user (re-read before and after).
 * Concurrency: serialised per user by pg_advisory_xact_lock (cross-replica); the lowest wallet id wins in resolveCustodyWallet.
 */
export const ensureUserCustodyWallet = (uid: number) =>
	Effect.gen(function* () {
		const find = bankDb(async (db) => (await db.select({ id: wallets.id }).from(wallets).where(and(eq(wallets.userId, uid), eq(wallets.chainType, 'evm'), eq(wallets.walletProvider, 'turnkey'), eq(wallets.isActive, true), sql`${wallets.turnkeySubOrgId} is not null`)).orderBy(wallets.id).limit(1))[0])
		if (yield* find) return { created: false as const }
		const db0 = yield* requireDb.pipe(Effect.mapError((e) => bankErr('DB', e.message)))
		const env = yield* EnvService
		const missing = [!env.TURNKEY_API_PUBLIC_KEY && 'TURNKEY_API_PUBLIC_KEY', !env.TURNKEY_API_PRIVATE_KEY && 'TURNKEY_API_PRIVATE_KEY', !env.TURNKEY_ORGANIZATION_ID && 'TURNKEY_ORGANIZATION_ID'].filter(Boolean) as string[]
		if (missing.length) return yield* Effect.fail((logger.warn({ missing }, '[wallet-custody] Turnkey not configured'), bankErr('CUSTODY_UNAVAILABLE', 'Suwappu account custody is not available right now')))
		const turnkey = yield* TurnkeyService
		// MONEY-PATH: per-user transaction-level advisory lock serialises check -> Turnkey create -> insert across processes/replicas. The provider call
		// runs INSIDE the transaction on purpose (simplest correct option: the lock is released by commit/rollback, so no unlock can be leaked and a
		// concurrent opener blocks, then its in-lock re-check sees the committed row and never calls Turnkey). Cost: one pooled connection held for the
		// Turnkey latency of this rare, per-user operation. Residual: a crash between Turnkey create and commit leaves an unreferenced sub-org (never funded).
		// R3: try-lock (waiters never hold a pooled connection), 15s Turnkey timeout, orphan log if the DB rolls back after Turnkey succeeded.
		const orphan: { subOrgId?: string; walletId?: string } = {}
		const created = yield* Effect.tryPromise({
			try: () => db0.transaction(async (tx) => {
				const got = (await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext(${'bank-custody-open:' + String(uid)})) as ok`)) as unknown as Array<{ ok: boolean }>
				if (!got[0]?.ok) throw bankErr('ACCOUNT_OPENING_IN_PROGRESS', 'Your account is already being opened; try again in a few seconds')
				if ((await tx.select({ id: wallets.id }).from(wallets).where(and(eq(wallets.userId, uid), eq(wallets.walletProvider, 'turnkey'), eq(wallets.chainType, 'evm'), eq(wallets.isActive, true), sql`${wallets.turnkeySubOrgId} is not null`)).limit(1)).length) return false
				const ac = new AbortController()
				const timer = setTimeout(() => ac.abort(), 15_000)
				let tk: { address: string; subOrgId: string; walletId: string; accountId: string }
				try {
					tk = await Promise.race([
						Effect.runPromise(turnkey.createOrgWallet(`walletuser-${uid}`, 'evm')),
						new Promise<never>((_, rej) => ac.signal.addEventListener('abort', () => rej(new Error('TURNKEY_TIMEOUT')))),
					])
				} finally { clearTimeout(timer) }
				orphan.subOrgId = tk.subOrgId
				orphan.walletId = tk.walletId
				await tx.insert(wallets).values({ userId: uid, name: 'Suwappu account', address: tk.address, walletProvider: 'turnkey', turnkeySubOrgId: tk.subOrgId, turnkeyWalletId: tk.walletId, turnkeyAccountId: tk.accountId, chainType: 'evm', isActive: true, isDefault: false })
				return true
			}),
			catch: (e) => {
				if (orphan.subOrgId) logger.warn({ uid, subOrgId: orphan.subOrgId, walletId: orphan.walletId }, 'bank.custody.orphan_suborg: turnkey wallet created but DB rolled back; reconcile/clean up')
				if (e instanceof BankError) return e
				const timedOut = e instanceof Error && e.message === 'TURNKEY_TIMEOUT'
				logger.error({ err: String(e), uid, timedOut }, '[wallet-custody] turnkey create failed')
				return bankErr('CUSTODY_UNAVAILABLE', timedOut ? 'Account setup timed out; please retry' : 'Suwappu account custody is not available right now')
			},
		})
		if (!created) return { created: false as const }
		return { created: true as const }
	})
