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
	serializeTransaction,
	type Address,
	type Hex,
	type PublicClient,
} from 'viem'
import { base } from 'viem/chains'
import { recoverAuthorizationAddress } from 'viem/utils'
import { getRpcFallbackUrl, getRpcUrl } from '../config/chains'
import type { DbClient } from '../db/client'
import { agentSessionDelegations, type AgentSessionDelegation } from '../db/schema/agentSessionDelegations'
import {
	buildRevokeTx,
	buildSessionPlan,
	buildSetupTx,
	parseStoredDelegation,
	serializeStoredDelegation,
	setupAuthorizationDigest,
	setupAuthorizationNonce,
	setupCalldata,
	setupDelegatorImpl,
	txDigest,
	attachSignature,
} from '../lib/agentSessionSetup'
import { logger } from '../lib/logger'
import { describePolicy, getDelegationContracts } from '../lib/sessionDelegation'
import { writeAuditLog } from './audit'
import { randomBytes } from 'crypto'

export const SESSION_CHAIN_ID = 8453
/** Used only when the node rejects estimateGas with an authorizationList. */
const FALLBACK_SETUP_GAS = 300_000n
const FALLBACK_REVOKE_GAS = 250_000n
/** Base charges an L1 data fee on top of gas*price that estimateFeesPerGas does not include. Fixed headroom (wei). */
const L1_FEE_HEADROOM_WEI = 20_000_000_000_000n
const PENDING_NO_TX_TIMEOUT_MS = 5 * 60_000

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
	/** Turnkey raw signing of a 32-byte digest (HASH_FUNCTION_NO_OP) by the owner key. */
	signDigest: (subOrgId: string, owner: Address, digest: Hex) => Promise<{ signature: Hex }>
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

/** Sign a digest with Turnkey and PROVE it recovers to the owner before anything uses it. */
async function signVerified(deps: SessionDeps, subOrgId: string, owner: Address, digest: Hex) {
	const sig = await deps.signDigest(subOrgId, owner, digest)
	const recovered = await recoverAddress({ hash: digest, signature: sig.signature })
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
		throw new SessionServiceError(502, 'SESSION_WALLET_UNAVAILABLE', `Session wallet service unreachable: ${String(e)}`)
	})
	if (!res.ok) throw new SessionServiceError(502, 'SESSION_WALLET_UNAVAILABLE', `Session wallet service returned ${res.status}`)
	const j = (await res.json()) as { wallet_id?: number; address?: string }
	if (typeof j.wallet_id !== 'number' || !j.address || !/^0x[0-9a-fA-F]{40}$/.test(j.address)) {
		throw new SessionServiceError(502, 'SESSION_WALLET_UNAVAILABLE', 'Session wallet service returned a malformed response')
	}
	return { walletId: j.wallet_id, address: getAddress(j.address) }
}

export function publicRow(r: AgentSessionDelegation) {
	// Never expose delegation JSON (signatures) or any key material.
	const owner = getAddress(r.ownerAddress)
	const policy = describePolicy({
		chainId: r.chainId,
		owner,
		perTxCapWei: BigInt(r.perTxCapWei),
		dailyCapWei: BigInt(r.dailyCapWei),
		periodStart: Math.floor(r.periodStart.getTime() / 1000),
	})
	return {
		id: r.id,
		chain: 'base',
		chain_id: r.chainId,
		status: r.status,
		owner_address: owner,
		session_address: r.sessionAddress,
		delegator_impl: r.delegatorImpl,
		per_tx_cap_wei: r.perTxCapWei,
		daily_cap_wei: r.dailyCapWei,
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
	const periodStartSec = Math.floor(Date.now() / 1000)
	const [row] = await deps.db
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
	audit(agent, orgId, 'agent_session.create', { session_row: row.id, chain_id: chainId, owner, session: session.address, per_tx_cap_wei: row.perTxCapWei, daily_cap_wei: row.dailyCapWei })

	try {
		const client = deps.client ?? getClient()
		const plan = buildSessionPlan({
			chainId,
			owner,
			session: session.address,
			perTxCapWei: input.perTxCapWei,
			dailyCapWei: input.dailyCapWei,
			periodStart: periodStartSec,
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
		const authRaw = await deps.signDigest(subOrgId, owner, authDigest)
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
			const msg = `Owner balance ${balance} wei is below the ${required} wei needed (seed ${deps.gasSeedWei} + max fee + L1 headroom)`
			await failRow(deps, agent, orgId, row.id, 'insufficient_balance')
			throw new SessionServiceError(400, 'INSUFFICIENT_BALANCE', msg, { balance_wei: balance.toString(), required_wei: required.toString(), seed_wei: deps.gasSeedWei.toString() })
		}
		const tx = buildSetupTx(unsigned, authSig)
		const txRaw = await deps.signDigest(subOrgId, owner, txDigest(tx))
		const txSig = rsy(txRaw)
		const serialized = serializeTransaction(tx, { r: txSig.r, s: txSig.s, yParity: txSig.yParity })
		const recTx = await recoverTransactionAddress({ serializedTransaction: serialized as any })
		if (recTx.toLowerCase() !== owner.toLowerCase()) throw new SessionServiceError(502, 'SIGNER_MISMATCH', 'Setup transaction signature did not recover to the wallet address')

		// Persist signed delegations BEFORE broadcast so a crash after broadcast leaves a recoverable pending row.
		await deps.db
			.update(agentSessionDelegations)
			.set({ swapDelegation: serializeStoredDelegation(swapDelegation), gasDelegation: serializeStoredDelegation(gasDelegation), updatedAt: new Date() })
			.where(eq(agentSessionDelegations.id, row.id))
		const txHash = await client.sendRawTransaction({ serializedTransaction: serialized })
		await deps.db.update(agentSessionDelegations).set({ setupTxHash: txHash, updatedAt: new Date() }).where(eq(agentSessionDelegations.id, row.id))
		audit(agent, orgId, 'agent_session.setup_submitted', { session_row: row.id, setup_tx_hash: txHash })
		logger.info({ id: row.id, agentId: agent.id, txHash }, 'agent_session: setup tx submitted')
		const fresh = { ...row, setupTxHash: txHash as string }
		return publicRow(fresh)
	} catch (e) {
		const reason = e instanceof SessionServiceError ? e.reason : 'setup_error'
		// failRow is idempotent; insufficient-balance path already marked it.
		const [cur] = await deps.db.select({ status: agentSessionDelegations.status }).from(agentSessionDelegations).where(eq(agentSessionDelegations.id, row.id)).limit(1)
		if (cur?.status === 'pending') await failRow(deps, agent, orgId, row.id, reason)
		if (e instanceof SessionServiceError) throw e
		logger.error({ err: String(e), id: row.id }, 'agent_session: setup error')
		throw new SessionServiceError(502, 'SETUP_FAILED', 'Session setup failed; nothing is active. Check status and retry.')
	}
}

async function readOnchain(client: PublicClient, owner: Address, session: Address, impl: Address) {
	try {
		const [code, bal] = await Promise.all([client.getCode({ address: owner }), client.getBalance({ address: session })])
		return { delegated: (code ?? '0x').toLowerCase() === `0xef0100${impl.slice(2)}`.toLowerCase(), session_gas_wei: bal.toString(), _bal: bal }
	} catch {
		return null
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

	if (r.status === 'pending') {
		if (!r.setupTxHash) {
			if (Date.now() - (r.createdAt?.getTime() ?? 0) > PENDING_NO_TX_TIMEOUT_MS) {
				failureReason = 'setup transaction was never submitted'
			}
		} else {
			try {
				const receipt = await client.getTransactionReceipt({ hash: r.setupTxHash as Hex }).catch(() => null)
				if (receipt) {
					if (receipt.status !== 'success') failureReason = 'setup transaction reverted'
					else if (!live) failureReason = undefined // cannot verify now; stay pending
					else if (!live.delegated) failureReason = 'owner account code does not match the delegator after setup'
					else if (live._bal <= 0n) failureReason = 'session address has no gas balance after setup'
					else {
						await setStatus(deps.db, r.id, 'active')
						audit(agent, orgId, 'agent_session.activate', { session_row: r.id, setup_tx_hash: r.setupTxHash })
						r = { ...r, status: 'active' }
					}
				}
			} catch (e) {
				logger.warn({ err: String(e), id: r.id }, 'agent_session: receipt check failed')
			}
		}
		if (failureReason) {
			await failRow(deps, agent, orgId, r.id, failureReason)
			r = { ...r, status: 'failed' }
		}
	}
	return {
		...publicRow(r),
		...(failureReason ? { failure_reason: failureReason } : {}),
		onchain: live ? { delegated: live.delegated, session_gas_wei: live.session_gas_wei } : { delegated: 'unverified', session_gas_wei: 'unverified' },
	}
}

export async function revokeSession(deps: SessionDeps, agent: SessionAgent, orgId: string | null) {
	const chainId = SESSION_CHAIN_ID
	const [r] = await deps.db
		.select()
		.from(agentSessionDelegations)
		.where(and(eq(agentSessionDelegations.agentId, agent.id), eq(agentSessionDelegations.chainId, chainId), inArray(agentSessionDelegations.status, ['active', 'pending'])))
		.orderBy(desc(agentSessionDelegations.id))
		.limit(1)
	if (!r) throw new SessionServiceError(404, 'SESSION_NOT_FOUND', 'No active or pending session for this chain')
	// 1. API-side revoke FIRST so the session key stops being used even if the chain step fails.
	await setStatus(deps.db, r.id, 'revoked', { revokedAt: new Date() })
	audit(agent, orgId, 'agent_session.revoke', { session_row: r.id })

	const onchain: { submitted: boolean; tx_hash?: string; error?: string } = { submitted: false }
	try {
		const { owner, subOrgId } = ownerOf(agent)
		const client = deps.client ?? getClient()
		if (!r.gasDelegation && r.swapDelegation === '{}') {
			onchain.error = 'no signed delegation was ever stored; nothing to disable on-chain'
			return { revoked_in_api: true, onchain }
		}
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
		const sig = rsy(await deps.signDigest(subOrgId, owner, txDigest(tx)))
		const serialized = serializeTransaction(tx, sig)
		const rec = await recoverTransactionAddress({ serializedTransaction: serialized as any })
		if (rec.toLowerCase() !== owner.toLowerCase()) throw new Error('revoke transaction signature did not recover to the wallet address')
		const txHash = await client.sendRawTransaction({ serializedTransaction: serialized })
		await deps.db.update(agentSessionDelegations).set({ revokeTxHash: txHash, updatedAt: new Date() }).where(eq(agentSessionDelegations.id, r.id))
		onchain.submitted = true
		onchain.tx_hash = txHash
		audit(agent, orgId, 'agent_session.revoke_onchain_submitted', { session_row: r.id, revoke_tx_hash: txHash })
	} catch (e) {
		onchain.error = e instanceof Error ? e.message : String(e)
		audit(agent, orgId, 'agent_session.revoke_onchain_failed', { session_row: r.id, error: onchain.error })
		logger.warn({ id: r.id, err: onchain.error }, 'agent_session: on-chain revoke failed; delegation remains valid on-chain')
	}
	return { revoked_in_api: true, onchain }
}
