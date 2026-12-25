/**
 * AgentSessionService (MONEY-PATH): one-time EIP-7702 setup + revoke + status for agent session keys.
 * I/O only (Turnkey raw signing, RPC, Python internal API, DB). Every byte of delegation / caveat /
 * authorization / calldata construction lives in the pure modules lib/sessionDelegation.ts and
 * lib/agentSessionSetup.ts. Plain async functions with injected deps so the Effect runtime stays at
 * the route boundary.
 */
import { and, desc, eq, inArray } from 'drizzle-orm'
import {
	createPublicClient,
	fallback,
	getAddress,
	http,
	parseSignature,
	recoverAddress,
	recoverTransactionAddress,
	parseAbi,
	serializeTransaction,
	type Address,
	type Hex,
	type PublicClient,
} from 'viem'
import { base } from 'viem/chains'
import { recoverAuthorizationAddress } from 'viem/utils'
import { isUniqueViolation } from './bank/db'
import { getRpcFallbackUrl, getRpcUrl } from '../config/chains'
import type { DbClient } from '../db/client'
import { agentSessionDelegations, type AgentSessionDelegation } from '../db/schema/agentSessionDelegations'
import {
	buildRevokeTx,
	buildSessionPlan,
	buildSetupTx,
	parseStoredDelegation,
	SignedDelegationParseError,
	serializeStoredDelegation,
	setupAuthorizationDigest,
	setupAuthorizationNonce,
	setupCalldata,
	setupDelegatorImpl,
	txDigest,
	attachSignature,
	localTxHash,
} from '../lib/agentSessionSetup'
import { logger } from '../lib/logger'
import { delegationExpiry, delegationHash, describePolicy, getDelegationContracts } from '../lib/sessionDelegation'
import { writeAuditLog } from './audit'
import { randomBytes } from 'crypto'

export const SESSION_CHAIN_ID = 8453
/** Used only when the node rejects estimateGas with an authorizationList. */
const FALLBACK_SETUP_GAS = 300_000n
const FALLBACK_REVOKE_GAS = 250_000n
/** Base charges an L1 data fee on top of gas*price that estimateFeesPerGas does not include. Fixed headroom (wei). */
const L1_FEE_HEADROOM_WEI = 20_000_000_000_000n
const PENDING_NO_TX_TIMEOUT_MS = 5 * 60_000
/** A submitted tx with no receipt after this long, and gone from the node, is treated as dropped. */
const TX_UNCONFIRMED_TIMEOUT_MS = 10 * 60_000
const NO_GAS_REASON = 'session key has no gas after setup; the delegation may be live on-chain, revoke this session (DELETE) to disable its delegation'
const STUCK_PENDING_MS = 30 * 60_000
const DEFAULT_TTL_DAYS = 30
const DEFAULT_MAX_DAILY_CAP_WEI = 10n ** 18n
const managerReadAbi = parseAbi(['function disabledDelegations(bytes32 _delegationHash) view returns (bool)'])

export class SessionServiceError extends Error {
	constructor(
		public status: 400 | 404 | 409 | 502 | 503,
		public reason: string,
		message: string,
		public extra: Record<string, unknown> = {},
	) {
		super(message)
	}
}

export interface SessionAgent {
	id: number
	uuid: string
	metadata: Record<string, unknown> | null
}

export interface SessionDeps {
	db: DbClient
	internalUrl: string
	internalKey: string | undefined
	gasSeedWei: bigint
	/** Session lifetime in days (clamped 1..90). Default 30. */
	ttlDays?: number
	/** Ceiling for daily_cap_wei. Default 1 ETH. */
	maxDailyCapWei?: bigint
	/**
	 * Turnkey raw signing of a 32-byte digest (HASH_FUNCTION_NO_OP) by the owner key.
	 * `revoking`: the digest only takes a delegation away, so it is signed even when the
	 * wallet's ownership could not be checked (never when the check found a mismatch).
	 */
	signDigest: (subOrgId: string, owner: Address, digest: Hex, opts?: { revoking?: boolean }) => Promise<{ signature: Hex }>
	client?: PublicClient
}

export function getClient(): PublicClient {
	const primary = getRpcUrl(SESSION_CHAIN_ID)
	if (!primary) throw new SessionServiceError(503, 'RPC_UNAVAILABLE', 'No RPC configured for Base')
	const fb = getRpcFallbackUrl(SESSION_CHAIN_ID)
	const transports = [http(primary, { timeout: 8000 }), ...(fb ? [http(fb, { timeout: 8000 })] : [])]
	return createPublicClient({ chain: base, transport: fallback(transports) }) as PublicClient
}

function ownerOf(agent: SessionAgent) {
	const m = agent.metadata ?? {}
	const addr = m.wallet_address as string | undefined
	const subOrgId = m.wallet_sub_org_id as string | undefined
	const internalUserId = m.internal_user_id as number | undefined
	if (!addr || !/^0x[0-9a-fA-F]{40}$/.test(addr) || !subOrgId || internalUserId == null) {
		throw new SessionServiceError(404, 'WALLET_NOT_FOUND', 'Agent has no managed EVM wallet. Create one with POST /v1/agent/wallets')
	}
	return { owner: getAddress(addr), subOrgId, internalUserId }
}

/** Scrub upstream/viem error text for server-side logs only: no URLs, no long hex (signatures, raw txs, keys), truncated. */
export function scrub(e: unknown): string {
	const raw = e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message) : String(e)
	return raw.replace(/https?:\/\/\S+/gi, '[url]').replace(/0x[0-9a-fA-F]{40,}/g, '[hex]').replace(/\s+/g, ' ').slice(0, 200)
}

/** A broadcast error meaning the node already has this exact tx: it counts as submitted. */
export function isAlreadyKnown(e: unknown): boolean {
	return /already known|known transaction|already imported|already in (the )?(mempool|pool)|ALREADY_EXISTS/i.test(e instanceof Error ? `${(e as { shortMessage?: string }).shortMessage ?? ''} ${e.message}` : String(e))
}

type RawSig = { signature: Hex }
function rsy(sig: RawSig): { r: Hex; s: Hex; yParity: number } {
	const p = parseSignature(sig.signature)
	return { r: p.r, s: p.s, yParity: Number(p.yParity) }
}

const audit = (agent: SessionAgent, orgId: string | null, eventType: string, details: Record<string, unknown>) =>
	writeAuditLog({ userId: 0, orgId, agentId: agent.uuid, eventType, details })

async function setStatus(db: DbClient, id: number, status: string, patch: Partial<AgentSessionDelegation> = {}) {
	await db.update(agentSessionDelegations).set({ ...patch, status, updatedAt: new Date() }).where(eq(agentSessionDelegations.id, id))
}

async function failRow(deps: SessionDeps, agent: SessionAgent, orgId: string | null, id: number, reason: string, patch: Partial<AgentSessionDelegation> = {}) {
	await setStatus(deps.db, id, 'failed', patch).catch((e) => logger.error({ err: String(e), id }, 'agent_session: failed to mark row failed'))
	audit(agent, orgId, 'agent_session.failed', { session_row: id, reason })
	logger.warn({ id, agentId: agent.id, reason }, 'agent_session: setup failed')
}

/** Turnkey raw signing with the upstream error replaced by a fixed string (detail goes to the server log only). */
async function signSafe(deps: SessionDeps, subOrgId: string, owner: Address, digest: Hex): Promise<{ signature: Hex }> {
	try {
		return await deps.signDigest(subOrgId, owner, digest)
	} catch (e) {
		logger.warn({ err: scrub(e) }, 'agent_session: custody signer error')
		throw new SessionServiceError(502, 'SIGNER_ERROR', 'Custody signer unavailable')
	}
}

/** Sign a digest with Turnkey and PROVE it recovers to the owner before anything uses it. */
async function signVerified(deps: SessionDeps, subOrgId: string, owner: Address, digest: Hex) {
	const sig = await signSafe(deps, subOrgId, owner, digest)
	const recovered = await recoverAddress({ hash: digest, signature: sig.signature }).catch(() => {
		throw new SessionServiceError(502, 'SIGNER_ERROR', 'Custody signer returned an invalid signature')
	})
	if (recovered.toLowerCase() !== owner.toLowerCase()) throw new SessionServiceError(502, 'SIGNER_MISMATCH', 'Custody signer did not recover to the wallet address')
	return sig
}

async function callPythonSessionWallet(deps: SessionDeps, internalUserId: number, agentId: number): Promise<{ walletId: number; address: Address }> {
	if (!deps.internalKey) throw new SessionServiceError(503, 'INTERNAL_API_UNCONFIGURED', 'Internal API not configured')
	const res = await fetch(`${deps.internalUrl}/internal/agent/session-wallet`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Internal-Key': deps.internalKey },
		body: JSON.stringify({ user_id: internalUserId, agent_id: agentId }),
		signal: AbortSignal.timeout(15_000),
	}).catch((e) => {
		throw new SessionServiceError(502, 'SESSION_WALLET_UNAVAILABLE', (logger.warn({ err: scrub(e) }, 'agent_session: session wallet service unreachable'), 'Session wallet service unreachable'))
	})
	if (!res.ok) throw new SessionServiceError(502, 'SESSION_WALLET_UNAVAILABLE', 'Session wallet service returned an error')
	const j = (await res.json()) as { wallet_id?: number; address?: string }
	if (typeof j.wallet_id !== 'number' || !j.address || !/^0x[0-9a-fA-F]{40}$/.test(j.address)) {
		throw new SessionServiceError(502, 'SESSION_WALLET_UNAVAILABLE', 'Session wallet service returned a malformed response')
	}
	return { walletId: j.wallet_id, address: getAddress(j.address) }
}

const nowSec = () => Math.floor(Date.now() / 1000)

/** Expiry of a stored row (decoded from the swap delegation's TimestampEnforcer caveat), or null. */
function rowExpiry(r: AgentSessionDelegation): number | null {
	if (!r.swapDelegation || r.swapDelegation === '{}') return null
	try {
		return delegationExpiry(parseStoredDelegation(r.swapDelegation))
	} catch {
		return null
	}
}

/** 'active' rows past their on-chain expiry are reported (and must be treated) as 'expired'. */
export function effectiveStatus(r: AgentSessionDelegation): string {
	if (r.status !== 'active') return r.status
	const exp = rowExpiry(r)
	return exp !== null && nowSec() >= exp ? 'expired' : r.status
}

export function publicRow(r: AgentSessionDelegation, expiresAtOverride?: number) {
	// Never expose delegation JSON (signatures) or any key material.
	const owner = getAddress(r.ownerAddress)
	const expiresAt = expiresAtOverride ?? rowExpiry(r)
	const policy = describePolicy({
		chainId: r.chainId,
		owner,
		perTxCapWei: BigInt(r.perTxCapWei),
		dailyCapWei: BigInt(r.dailyCapWei),
		periodStart: Math.floor(r.periodStart.getTime() / 1000),
		expiresAt: expiresAt ?? 0,
	})
	return {
		id: r.id,
		chain: 'base',
		chain_id: r.chainId,
		status: effectiveStatus(r),
		owner_address: owner,
		session_address: r.sessionAddress,
		delegator_impl: r.delegatorImpl,
		per_tx_cap_wei: r.perTxCapWei,
		daily_cap_wei: r.dailyCapWei,
		expires_at: expiresAt,
		setup_tx_hash: r.setupTxHash,
		revoke_tx_hash: r.revokeTxHash,
		created_at: r.createdAt,
		revoked_at: r.revokedAt,
		policy,
	}
}

export async function createSession(
	deps: SessionDeps,
	agent: SessionAgent,
	orgId: string | null,
	input: { perTxCapWei: bigint; dailyCapWei: bigint },
) {
	const maxDaily = deps.maxDailyCapWei ?? DEFAULT_MAX_DAILY_CAP_WEI
	if (input.perTxCapWei > input.dailyCapWei || input.dailyCapWei > maxDaily) {
		throw new SessionServiceError(400, 'CAP_ABOVE_CEILING', `Caps must satisfy per_tx_cap_wei <= daily_cap_wei <= ${maxDaily.toString()} wei (platform ceiling)`, { max_daily_cap_wei: maxDaily.toString() })
	}
	const ttlDays = Math.min(90, Math.max(1, Math.floor(deps.ttlDays ?? DEFAULT_TTL_DAYS) || DEFAULT_TTL_DAYS))
	const { owner, subOrgId, internalUserId } = ownerOf(agent)
	const chainId = SESSION_CHAIN_ID
	const contracts = getDelegationContracts(chainId)
	const live = await deps.db
		.select({ id: agentSessionDelegations.id })
		.from(agentSessionDelegations)
		.where(and(eq(agentSessionDelegations.agentId, agent.id), eq(agentSessionDelegations.chainId, chainId), inArray(agentSessionDelegations.status, ['active', 'pending'])))
		.limit(1)
	if (live.length) throw new SessionServiceError(409, 'SESSION_EXISTS', 'An active or pending session already exists for this chain. DELETE it first.')

	const session = await callPythonSessionWallet(deps, internalUserId, agent.id)
	const periodStartSec = nowSec()
	const expiresAt = periodStartSec + ttlDays * 86400
	let row: AgentSessionDelegation | undefined
	try {
		;[row] = await deps.db
		.insert(agentSessionDelegations)
		.values({
			agentId: agent.id,
			chainId,
			ownerAddress: owner,
			sessionWalletId: session.walletId,
			sessionAddress: session.address,
			delegatorImpl: contracts.eip7702StatelessDeleGator,
			// Placeholder until signed; consumers must only read rows with status 'active'.
			swapDelegation: '{}',
			perTxCapWei: input.perTxCapWei.toString(),
			dailyCapWei: input.dailyCapWei.toString(),
			periodStart: new Date(periodStartSec * 1000),
			status: 'pending',
		})
		.returning()
	} catch (e) {
		// Partial unique index (agent, chain) WHERE status IN ('active','pending'): a concurrent POST won the slot.
		if (isUniqueViolation(e)) throw new SessionServiceError(409, 'SESSION_EXISTS', 'A session is already active or being set up for this chain')
		throw e
	}
	if (!row) throw new SessionServiceError(502, 'DB_ERROR', 'Failed to create session row')

	// Race guard: a concurrent POST may have inserted too. Lower id wins; the loser fails without broadcasting.
	const dupes = await deps.db
		.select({ id: agentSessionDelegations.id })
		.from(agentSessionDelegations)
		.where(and(eq(agentSessionDelegations.agentId, agent.id), eq(agentSessionDelegations.chainId, chainId), inArray(agentSessionDelegations.status, ['active', 'pending'])))
	if (dupes.some((d) => d.id < row.id)) {
		await setStatus(deps.db, row.id, 'failed')
		throw new SessionServiceError(409, 'SESSION_EXISTS', 'A concurrent session setup is already in progress')
	}
	audit(agent, orgId, 'agent_session.create', { session_row: row.id, chain_id: chainId, owner, session: session.address, per_tx_cap_wei: row.perTxCapWei, daily_cap_wei: row.dailyCapWei, expires_at: expiresAt })

	// Stage 1: everything up to (and including) persisting the signed material. Nothing is broadcast, so any
	// failure here is a clean 'failed'.
	let serialized: Hex
	let txHash: Hex
	try {
		const client = deps.client ?? getClient()
		const plan = buildSessionPlan({
			chainId,
			owner,
			session: session.address,
			perTxCapWei: input.perTxCapWei,
			dailyCapWei: input.dailyCapWei,
			periodStart: periodStartSec,
			expiresAt,
			gasSeedWei: deps.gasSeedWei,
			swapSalt: BigInt('0x' + randomBytes(16).toString('hex')),
			gasSalt: BigInt('0x' + randomBytes(16).toString('hex')),
		})
		const swapSig = await signVerified(deps, subOrgId, owner, plan.swapDigest)
		const gasSig = await signVerified(deps, subOrgId, owner, plan.gasDigest)
		const swapDelegation = attachSignature(plan.swap, rsy(swapSig))
		const gasDelegation = attachSignature(plan.gas, rsy(gasSig))

		// EIP-7702 setup tx, sent by the owner to itself. Authority is also the sender => authorization nonce = N + 1.
		const txNonce = await client.getTransactionCount({ address: owner, blockTag: 'pending' })
		const authDigest = setupAuthorizationDigest(chainId, txNonce)
		const authRaw = await signSafe(deps, subOrgId, owner, authDigest)
		const authSig = rsy(authRaw)
		const authorization = { chainId, address: setupDelegatorImpl(chainId), nonce: setupAuthorizationNonce(txNonce), ...authSig }
		const recAuth = await recoverAuthorizationAddress({ authorization })
		if (recAuth.toLowerCase() !== owner.toLowerCase()) throw new SessionServiceError(502, 'SIGNER_MISMATCH', 'Authorization signature did not recover to the wallet address')

		const fees = await client.estimateFeesPerGas()
		let gas = FALLBACK_SETUP_GAS
		try {
			const est = await client.estimateGas({ account: owner, to: owner, value: 0n, data: setupCalldata(session.address, deps.gasSeedWei), authorizationList: [authorization] })
			gas = (est * 12n) / 10n
		} catch {
			// Node rejected estimateGas with an authorizationList: use the fixed 300000 limit (unused gas is refunded).
			gas = FALLBACK_SETUP_GAS
		}
		const unsigned = {
			chainId,
			owner,
			session: session.address,
			gasSeedWei: deps.gasSeedWei,
			txNonce,
			gas,
			maxFeePerGas: fees.maxFeePerGas!,
			maxPriorityFeePerGas: fees.maxPriorityFeePerGas!,
		}
		const balance = await client.getBalance({ address: owner })
		const required = deps.gasSeedWei + gas * unsigned.maxFeePerGas + L1_FEE_HEADROOM_WEI
		if (balance < required) {
			await failRow(deps, agent, orgId, row.id, 'insufficient_balance')
			throw new SessionServiceError(400, 'INSUFFICIENT_BALANCE', `Owner balance ${balance} wei is below the ${required} wei needed (seed ${deps.gasSeedWei} + max fee + L1 headroom)`, {
				balance_wei: balance.toString(),
				required_wei: required.toString(),
				seed_wei: deps.gasSeedWei.toString(),
			})
		}
		const tx = buildSetupTx(unsigned, authSig)
		const txSig = rsy(await signSafe(deps, subOrgId, owner, txDigest(tx)))
		serialized = serializeTransaction(tx, { r: txSig.r, s: txSig.s, yParity: txSig.yParity }) as Hex
		const recTx = await recoverTransactionAddress({ serializedTransaction: serialized as any })
		if (recTx.toLowerCase() !== owner.toLowerCase()) throw new SessionServiceError(502, 'SIGNER_MISMATCH', 'Setup transaction signature did not recover to the wallet address')

		// Persist the signed delegations AND the locally computed tx hash BEFORE broadcasting: whatever happens to the
		// broadcast call, the row can be resolved from the receipt and the delegations can be revoked.
		txHash = localTxHash(serialized)
		await deps.db
			.update(agentSessionDelegations)
			.set({ swapDelegation: serializeStoredDelegation(swapDelegation), gasDelegation: serializeStoredDelegation(gasDelegation), setupTxHash: txHash, updatedAt: new Date() })
			.where(eq(agentSessionDelegations.id, row.id))
	} catch (e) {
		const reason = e instanceof SessionServiceError ? e.reason : 'setup_error'
		const [cur] = await deps.db.select({ status: agentSessionDelegations.status }).from(agentSessionDelegations).where(eq(agentSessionDelegations.id, row.id)).limit(1)
		if (cur?.status === 'pending') await failRow(deps, agent, orgId, row.id, reason)
		if (e instanceof SessionServiceError) throw e
		logger.error({ err: scrub(e), id: row.id }, 'agent_session: setup error')
		throw new SessionServiceError(502, 'SETUP_FAILED', 'Session setup failed; nothing is active. Check status and retry.')
	}

	// Stage 2: broadcast. From here the row is NEVER marked 'failed' by this function.
	let broadcast: 'submitted' | 'unconfirmed' = 'submitted'
	try {
		const client = deps.client ?? getClient()
		await client.sendRawTransaction({ serializedTransaction: serialized })
	} catch (e) {
		if (isAlreadyKnown(e)) {
			logger.info({ id: row.id }, 'agent_session: setup tx already known to the node; counting as submitted')
		} else {
			broadcast = 'unconfirmed'
			logger.warn({ id: row.id, err: scrub(e) }, 'agent_session: setup broadcast errored; row stays pending, GET resolves it from the receipt')
		}
	}
	audit(agent, orgId, broadcast === 'submitted' ? 'agent_session.setup_submitted' : 'agent_session.setup_broadcast_unconfirmed', { session_row: row.id, setup_tx_hash: txHash })
	logger.info({ id: row.id, agentId: agent.id, txHash, broadcast }, 'agent_session: setup tx handled')
	return { ...publicRow({ ...row, setupTxHash: txHash }, expiresAt), broadcast }
}

async function readOnchain(client: PublicClient, owner: Address, session: Address, impl: Address) {
	try {
		const [code, bal] = await Promise.all([client.getCode({ address: owner }), client.getBalance({ address: session })])
		return { delegated: (code ?? '0x').toLowerCase() === `0xef0100${impl.slice(2)}`.toLowerCase(), session_gas_wei: bal.toString(), _bal: bal }
	} catch {
		return null
	}
}

type TxState = 'confirmed' | 'pending' | 'failed' | 'unverified'
/** Resolve a submitted tx: receipt first; with no receipt after the timeout and no sign of it in the node => dropped. */
async function txState(client: PublicClient, hash: Hex, sinceMs: number): Promise<TxState> {
	try {
		const receipt = await client.getTransactionReceipt({ hash }).catch(() => null)
		if (receipt) return receipt.status === 'success' ? 'confirmed' : 'failed'
		if (Date.now() - sinceMs < TX_UNCONFIRMED_TIMEOUT_MS) return 'pending'
		const tx = await client.getTransaction({ hash }).catch(() => null)
		return tx ? 'pending' : 'failed'
	} catch {
		return 'unverified'
	}
}

export async function getSession(deps: SessionDeps, agent: SessionAgent, orgId: string | null) {
	const chainId = SESSION_CHAIN_ID
	const [r0] = await deps.db
		.select()
		.from(agentSessionDelegations)
		.where(and(eq(agentSessionDelegations.agentId, agent.id), eq(agentSessionDelegations.chainId, chainId)))
		.orderBy(desc(agentSessionDelegations.id))
		.limit(1)
	if (!r0) throw new SessionServiceError(404, 'SESSION_NOT_FOUND', 'No session for this chain')
	let r = r0
	const client = deps.client ?? getClient()
	let failureReason: string | undefined
	const owner = getAddress(r.ownerAddress)
	const session = getAddress(r.sessionAddress)
	const live = await readOnchain(client, owner, session, getAddress(r.delegatorImpl))
	const sinceMs = (r.updatedAt ?? r.createdAt)?.getTime() ?? 0

	if (r.status === 'pending') {
		if (!r.setupTxHash) {
			if (Date.now() - (r.createdAt?.getTime() ?? 0) > PENDING_NO_TX_TIMEOUT_MS) failureReason = 'setup transaction was never submitted'
		} else {
			const st = await txState(client, r.setupTxHash as Hex, sinceMs)
			if (st === 'confirmed') {
				if (!live) {
					// cannot verify the owner's code now; stay pending
				} else if (!live.delegated) failureReason = 'owner account code does not match the delegator after setup'
				else if (live._bal <= 0n) failureReason = NO_GAS_REASON
				else {
					await setStatus(deps.db, r.id, 'active')
					audit(agent, orgId, 'agent_session.activate', { session_row: r.id, setup_tx_hash: r.setupTxHash })
					r = { ...r, status: 'active' }
				}
			} else if (st === 'failed') {
				// No receipt and gone from the node (or reverted). On-chain truth wins: if the owner is already delegated
				// the setup effect exists, so the delegations may be live and the row must not be 'failed'.
				// `delegated` alone proves nothing about THIS session's gas seed (earlier session, or a 7702 authorization
				// that applied while the tx reverted): require the session key to hold gas too.
				if (live?.delegated && live._bal > 0n) {
					await setStatus(deps.db, r.id, 'active')
					audit(agent, orgId, 'agent_session.activate', { session_row: r.id, setup_tx_hash: r.setupTxHash, via: 'onchain_code' })
					r = { ...r, status: 'active' }
				} else if (live?.delegated) {
					failureReason = NO_GAS_REASON
				} else if (!live) {
					// unverifiable: stay pending
				} else {
					// Only call it dropped if nothing from the owner is still queued (pending nonce == latest nonce).
					const [latest, pend] = await Promise.all([
						client.getTransactionCount({ address: owner, blockTag: 'latest' }).catch(() => null),
						client.getTransactionCount({ address: owner, blockTag: 'pending' }).catch(() => null),
					])
					if (latest !== null && pend !== null && latest === pend) failureReason = 'setup transaction was not mined and is no longer pending'
				}
			}
		}
		if (failureReason) {
			await failRow(deps, agent, orgId, r.id, failureReason)
			r = { ...r, status: 'failed' }
		}
	}

	let revoke: Record<string, unknown> | undefined
	if (r.status === 'revoked') {
		let state: TxState | 'not_submitted' = 'not_submitted'
		if (r.revokeTxHash) state = await txState(client, r.revokeTxHash as Hex, sinceMs)
		revoke = { revoke: state === 'failed' || state === 'unverified' || state === 'pending' || state === 'confirmed' ? state : 'not_submitted' }
		if (state === 'confirmed' && r.swapDelegation !== '{}') {
			try {
				const h = delegationHash(parseStoredDelegation(r.swapDelegation), chainId)
				revoke.swap_delegation_disabled = await client.readContract({ address: getDelegationContracts(chainId).delegationManager, abi: managerReadAbi, functionName: 'disabledDelegations', args: [h] })
			} catch (e) {
				logger.warn({ id: r.id, err: scrub(e) }, 'agent_session: disabledDelegations read failed')
				revoke.swap_delegation_disabled = 'unverified'
			}
		}
	}
	// No active/pending row, but an older un-revoked one that DELETE would act on: surface it (id-free summary).
	let unrevokedPrevious: Record<string, unknown> | undefined
	if (r.status !== 'active' && r.status !== 'pending') {
		try {
			const sel = (await selectRevocable(deps, agent, client)).row
			if (sel && sel.id !== r.id) {
				unrevokedPrevious = { status: effectiveStatus(sel), session_address: sel.sessionAddress, setup_tx_hash: sel.setupTxHash, created_at: sel.createdAt }
			}
		} catch (e) {
			logger.warn({ err: scrub(e) }, 'agent_session: unrevoked-previous lookup failed')
		}
	}
	return {
		...publicRow(r),
		...(failureReason ? { failure_reason: failureReason } : {}),
		...(unrevokedPrevious ? { unrevoked_previous: true, unrevoked_previous_session: unrevokedPrevious } : {}),
		onchain: { ...(live ? { delegated: live.delegated, session_gas_wei: live.session_gas_wei } : { delegated: 'unverified', session_gas_wei: 'unverified' }), ...(revoke ?? {}) },
	}
}

/**
 * Which row DELETE acts on: (i) an 'active' row, else (ii) the newest row with stored signed delegations whose
 * on-chain revoke is not confirmed. `pendingUnsigned` is set when no row qualifies but a setup is mid-flight.
 */
async function selectRevocable(deps: SessionDeps, agent: SessionAgent, client: PublicClient): Promise<{ row: AgentSessionDelegation | null; pendingUnsigned: boolean }> {
	const rows = await deps.db
		.select()
		.from(agentSessionDelegations)
		.where(and(eq(agentSessionDelegations.agentId, agent.id), eq(agentSessionDelegations.chainId, SESSION_CHAIN_ID)))
		.orderBy(desc(agentSessionDelegations.id))
		.limit(50)
	const active = rows.find((x) => x.status === 'active')
	if (active) return { row: active, pendingUnsigned: false }
	for (const x of rows) {
		if (x.swapDelegation === '{}') continue
		if (x.status === 'revoked' && x.revokeTxHash) {
			const st = await txState(client, x.revokeTxHash as Hex, (x.updatedAt ?? x.createdAt)?.getTime() ?? 0)
			if (st === 'confirmed') continue
		} else if (x.status === 'revoked' && !x.revokeTxHash) {
			// revoked in the API only; on-chain disable never submitted => still revocable
		} else if (x.status !== 'pending' && x.status !== 'failed') continue
		return { row: x, pendingUnsigned: false }
	}
	return { row: null, pendingUnsigned: rows.some((x) => x.status === 'pending') }
}

export async function revokeSession(deps: SessionDeps, agent: SessionAgent, orgId: string | null) {
	const chainId = SESSION_CHAIN_ID
	const sel = await selectRevocable(deps, agent, deps.client ?? getClient())
	const r = sel.row
	if (!r) {
		if (sel.pendingUnsigned) throw new SessionServiceError(409, 'SETUP_PENDING', 'setup still pending; wait for it to settle')
		throw new SessionServiceError(404, 'SESSION_NOT_FOUND', 'No session to revoke for this chain')
	}
	const hasSigned = r.swapDelegation !== '{}'
	if (r.status === 'pending') {
		// Escape hatch: broadcast hash recorded, no receipt, and stuck for > 30 minutes => allow revoke.
		const stuck = !!r.setupTxHash && Date.now() - ((r.updatedAt ?? r.createdAt)?.getTime() ?? Date.now()) > STUCK_PENDING_MS
		let noReceipt = false
		if (stuck) {
			const client = deps.client ?? getClient()
			noReceipt = await client
				.getTransactionReceipt({ hash: r.setupTxHash as Hex })
				.then(() => false)
				.catch((e) => /not found|could not be found/i.test(String((e as Error)?.name ?? '') + String((e as Error)?.message ?? '')))
		}
		if (!noReceipt) throw new SessionServiceError(409, 'SETUP_PENDING', 'setup still pending; wait for it to settle')
	}
	if (r.status === 'revoked' && r.revokeTxHash) {
		const client = deps.client ?? getClient()
		const st = await txState(client, r.revokeTxHash as Hex, (r.updatedAt ?? r.createdAt)?.getTime() ?? 0)
		if (st === 'pending' || st === 'unverified') throw new SessionServiceError(409, 'REVOKE_PENDING', 'revoke transaction still pending; wait for it to settle')
	}
	// 1. API-side revoke FIRST so the session key stops being used even if the chain step fails.
	if (r.status !== 'revoked') {
		await setStatus(deps.db, r.id, 'revoked', { revokedAt: new Date() })
		audit(agent, orgId, 'agent_session.revoke', { session_row: r.id, prior_status: r.status })
	}

	const onchain: { submitted: boolean; tx_hash?: string; reason?: string } = { submitted: false }
	const bail = (reason: string, detail?: unknown) => {
		onchain.reason = reason
		audit(agent, orgId, 'agent_session.revoke_onchain_failed', { session_row: r.id, reason })
		logger.warn({ id: r.id, reason, err: detail === undefined ? undefined : scrub(detail) }, 'agent_session: on-chain revoke not submitted; delegation may remain valid on-chain')
		return { revoked_in_api: true, onchain }
	}
	if (!hasSigned) {
		onchain.reason = 'NO_SIGNED_DELEGATION'
		return { revoked_in_api: true, onchain }
	}
	let owner: Address
	let subOrgId: string
	try {
		;({ owner, subOrgId } = ownerOf(agent))
	} catch (e) {
		return bail('WALLET_NOT_FOUND', e)
	}
	let serialized: Hex
	let txHash: Hex
	try {
		const client = deps.client ?? getClient()
		const swap = parseStoredDelegation(r.swapDelegation)
		const gasD = r.gasDelegation ? parseStoredDelegation(r.gasDelegation) : null
		const nonce = await client.getTransactionCount({ address: owner, blockTag: 'pending' })
		const fees = await client.estimateFeesPerGas()
		const base1559 = { chainId, owner, nonce, maxFeePerGas: fees.maxFeePerGas!, maxPriorityFeePerGas: fees.maxPriorityFeePerGas!, swap, gasDelegation: gasD }
		let gas = FALLBACK_REVOKE_GAS
		try {
			const probe = buildRevokeTx({ ...base1559, gas: 0n })
			const est = await client.estimateGas({ account: owner, to: owner, data: probe.data, value: 0n })
			gas = (est * 12n) / 10n
		} catch {
			gas = FALLBACK_REVOKE_GAS
		}
		const tx = buildRevokeTx({ ...base1559, gas })
		let sig: { r: Hex; s: Hex; yParity: number }
		try {
			sig = rsy(await deps.signDigest(subOrgId, owner, txDigest(tx), { revoking: true }))
		} catch (e) {
			return bail('SIGNER_ERROR', e)
		}
		serialized = serializeTransaction(tx, sig) as Hex
		const rec = await recoverTransactionAddress({ serializedTransaction: serialized as any })
		if (rec.toLowerCase() !== owner.toLowerCase()) return bail('SIGNER_MISMATCH')
		// Persist the locally computed hash BEFORE broadcasting (a thrown broadcast may still have propagated).
		txHash = localTxHash(serialized)
		await deps.db.update(agentSessionDelegations).set({ revokeTxHash: txHash, updatedAt: new Date() }).where(eq(agentSessionDelegations.id, r.id))
	} catch (e) {
		return bail(e instanceof SignedDelegationParseError ? 'STORED_DELEGATION_INVALID' : 'RPC_ERROR', e)
	}
	onchain.tx_hash = txHash
	try {
		const client = deps.client ?? getClient()
		await client.sendRawTransaction({ serializedTransaction: serialized })
		onchain.submitted = true
	} catch (e) {
		if (isAlreadyKnown(e)) onchain.submitted = true
		else {
			onchain.reason = 'BROADCAST_UNCONFIRMED'
			logger.warn({ id: r.id, err: scrub(e) }, 'agent_session: revoke broadcast errored; tx may still have propagated (GET resolves via receipt)')
		}
	}
	audit(agent, orgId, onchain.submitted ? 'agent_session.revoke_onchain_submitted' : 'agent_session.revoke_onchain_unconfirmed', { session_row: r.id, revoke_tx_hash: txHash })
	return { revoked_in_api: true, onchain }
}
