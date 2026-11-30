/**
 * Gas preflight: READ-ONLY. Tells the user, before they send, whether their custody wallet holds enough NATIVE token to pay network gas.
 *
 * Executor truth (BankTransferService.advance -> sendEvm -> chain.evmBuildCall): every send that leaves a custody wallet is signed by the
 * sender's own wallet and its gas is paid from that wallet's native balance. Suwappu does not sponsor gas; nothing is deducted from the sent
 * amount. Same-wallet moves (incl. funding a claim-link escrow) are ledger-only and need none.
 *
 * `estimatedWei` MIRRORS the executor's own requirement (evmBuildCall: gas = estimateGas*1.2, maxFee = gasPrice*1.5 + tip, cost = gas*maxFee),
 * so "sufficient" here can never be looser than what the executor will demand. `GAS_QUOTE_SAFETY_*` is an extra margin for fee drift
 * between quote and send. Nothing here signs, broadcasts, locks or writes. BigInt only.
 */
import { NATIVE_TOKENS } from '../../config/chains'
import { erc20TransferData } from './chain'
import { findAsset } from './assets'
import { jsonRpc, rpcUrlFor } from './chainRpc'

/** Mirrors chain.evmBuildCall (keep in sync): gas limit buffer 1.2x, max-fee buffer 1.5x over eth_gasPrice, plus priority tip. */
const EXEC_GAS_BUFFER_NUM = 12n, EXEC_GAS_BUFFER_DEN = 10n
const EXEC_FEE_BUFFER_NUM = 15n, EXEC_FEE_BUFFER_DEN = 10n
/** Extra safety multiplier (1.5x) applied to the executor's requirement when deciding `sufficient`, so a fee spike between quote and send does not turn a "sufficient" into a late failure. */
export const GAS_QUOTE_SAFETY_NUM = 15n
export const GAS_QUOTE_SAFETY_DEN = 10n
export const GAS_RPC_TIMEOUT_MS = 5_000
/** Reference gas for one ERC-20 transfer, used ONLY for the cached /summary `lowForSend` hint (no per-account estimateGas). */
export const ERC20_TRANSFER_GAS_REF = 65_000n
export const GAS_SUMMARY_CACHE_MS = 60_000
/** Fresh, never-funded address used when the quote has no recipient yet: estimating to an empty balance slot is the costly (conservative) case. */
const PLACEHOLDER_RECIPIENT = '0x00000000000000000000000000000000000000a1'

export type NetworkFeePaidFrom = 'none' | 'wallet_native_balance' | 'fee_token'

export interface GasPreflight {
	required: boolean
	nativeAsset: string
	nativeDecimals: number
	/** Wallet native balance (wei / base units); null if unknown. */
	balanceWei: string | null
	/** What the executor will require for this send (already includes its own buffers), before the quote safety margin. */
	estimatedWei: string | null
	/** true/false only when balance AND estimate were read; null = unknown (never claims sufficient). */
	sufficient: boolean | null
	shortfallWei?: string
	asOfBlock: number | null
	paidFrom: NetworkFeePaidFrom
	reason?: string
}

const nativeOf = (chain: string): { symbol: string; decimals: number } => {
	const n = NATIVE_TOKENS[chain]
	return n ? { symbol: n.symbol, decimals: n.decimals } : { symbol: 'NATIVE', decimals: 18 }
}
/** Strict JSON-RPC quantity: a missing/malformed value must NOT read as zero (a partial response would then look like "sufficient"). Throws -> caller's outer catch returns `unknown`. */
const big = (h: unknown): bigint => {
	if (typeof h !== 'string' || !/^0x[0-9a-fA-F]+$/.test(h)) throw new Error('invalid rpc quantity')
	return BigInt(h)
}
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/https?:\/\/\S+/g, '[url]').slice(0, 160)

export const gasNotRequired = (chain: string, reason: string): GasPreflight => {
	const n = nativeOf(chain)
	return { required: false, nativeAsset: n.symbol, nativeDecimals: n.decimals, balanceWei: null, estimatedWei: null, sufficient: true, asOfBlock: null, paidFrom: 'none', reason }
}

/** Quote-time gas preflight for an ERC-20 transfer of `amountMinor` of `assetSymbol` from `from` on `chain`. Never throws. */
export async function gasPreflightForTransfer(a: { chain: string; assetSymbol: string; from: string | null; to?: string | null; amountMinor: string }): Promise<GasPreflight> {
	const n = nativeOf(a.chain)
	const base = { required: true, nativeAsset: n.symbol, nativeDecimals: n.decimals, paidFrom: 'wallet_native_balance' as const }
	const unknown = (reason: string, extra: Partial<GasPreflight> = {}): GasPreflight => ({ ...base, balanceWei: null, estimatedWei: null, sufficient: null, asOfBlock: null, reason, ...extra })
	if (a.chain === 'solana') return unknown('gas_preflight_unsupported_for_solana')
	const asset = findAsset(a.assetSymbol, a.chain)
	if (!asset || asset.family !== 'evm') return unknown('gas_preflight_unsupported_asset')
	if (!a.from) return unknown('no_wallet_address')
	try {
		const url = rpcUrlFor(a.chain)
		const call = <T>(method: string, params: unknown[]) => jsonRpc<T>(url, method, params, GAS_RPC_TIMEOUT_MS)
		const data = erc20TransferData(a.to && /^0x[0-9a-fA-F]{40}$/.test(a.to) ? a.to : PLACEHOLDER_RECIPIENT, BigInt(a.amountMinor))
		const [balHex, gpHex, tipHex, blockHex, gasRes] = await Promise.all([
			call<string>('eth_getBalance', [a.from, 'latest']),
			call<string>('eth_gasPrice', []),
			call<string>('eth_maxPriorityFeePerGas', []).catch(() => '0x0'),
			call<string>('eth_blockNumber', []),
			call<string>('eth_estimateGas', [{ from: a.from, to: asset.address, data, value: '0x0' }]).then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e })),
		])
		const balance = big(balHex)
		const block = Number(big(blockHex))
		if (!gasRes.ok) return unknown('gas_estimate_failed: ' + msg(gasRes.e), { balanceWei: balance.toString(), asOfBlock: block })
		const gas = (big(gasRes.v) * EXEC_GAS_BUFFER_NUM) / EXEC_GAS_BUFFER_DEN
		const maxFee = (big(gpHex) * EXEC_FEE_BUFFER_NUM) / EXEC_FEE_BUFFER_DEN + big(tipHex)
		const est = gas * maxFee
		const need = (est * GAS_QUOTE_SAFETY_NUM) / GAS_QUOTE_SAFETY_DEN
		const ok = balance >= need
		return { ...base, balanceWei: balance.toString(), estimatedWei: est.toString(), sufficient: ok, ...(ok ? {} : { shortfallWei: (need - balance).toString() }), asOfBlock: block }
	} catch (e) {
		return unknown('rpc_unavailable: ' + msg(e))
	}
}

// ------------------------------------------------------------------ /summary: cached per-wallet native balance (never per-request RPC)

export interface SummaryGas { nativeAsset: string; balanceWei: string; lowForSend: boolean }
const balCache = new Map<string, { at: number; v: Promise<SummaryGas | null> }>()
const feeCache = new Map<string, { at: number; v: Promise<bigint | null> }>()

const refFee = (chain: string): Promise<bigint | null> => {
	const hit = feeCache.get(chain)
	if (hit && Date.now() - hit.at < GAS_SUMMARY_CACHE_MS) return hit.v
	const v = (async () => {
		try {
			const url = rpcUrlFor(chain)
			const [gp, tip] = await Promise.all([jsonRpc<string>(url, 'eth_gasPrice', [], GAS_RPC_TIMEOUT_MS), jsonRpc<string>(url, 'eth_maxPriorityFeePerGas', [], GAS_RPC_TIMEOUT_MS).catch(() => '0x0')])
			const gas = (ERC20_TRANSFER_GAS_REF * EXEC_GAS_BUFFER_NUM) / EXEC_GAS_BUFFER_DEN
			const est = gas * ((big(gp) * EXEC_FEE_BUFFER_NUM) / EXEC_FEE_BUFFER_DEN + big(tip))
			return (est * GAS_QUOTE_SAFETY_NUM) / GAS_QUOTE_SAFETY_DEN
		} catch {
			return null
		}
	})()
	feeCache.set(chain, { at: Date.now(), v })
	return v
}

/** Cached 60s per (chain, wallet). null on RPC failure / non-EVM (failures are cached for the same window so a dead RPC is not hammered). */
export function summaryGasFor(chain: string, address: string | null): Promise<SummaryGas | null> {
	if (!address || chain === 'solana' || !/^0x[0-9a-fA-F]{40}$/.test(address)) return Promise.resolve(null)
	const key = `${chain}:${address.toLowerCase()}`
	const hit = balCache.get(key)
	if (hit && Date.now() - hit.at < GAS_SUMMARY_CACHE_MS) return hit.v
	const v = (async (): Promise<SummaryGas | null> => {
		try {
			const [bal, need] = await Promise.all([jsonRpc<string>(rpcUrlFor(chain), 'eth_getBalance', [address, 'latest'], GAS_RPC_TIMEOUT_MS), refFee(chain)])
			if (need === null) return null
			const b = big(bal)
			return { nativeAsset: nativeOf(chain).symbol, balanceWei: b.toString(), lowForSend: b < need }
		} catch {
			return null
		}
	})()
	balCache.set(key, { at: Date.now(), v })
	if (balCache.size > 2000) for (const [k, e] of balCache) if (Date.now() - e.at > GAS_SUMMARY_CACHE_MS) balCache.delete(k)
	return v
}
