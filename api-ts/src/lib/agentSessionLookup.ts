import { and, desc, eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { getAddress, isHex, type Address, type Hex } from 'viem'
import { requireDb } from '../db'
import { agentSessionDelegations, type AgentSessionDelegation } from '../db/schema/agentSessionDelegations'
import { runEffectEither } from '../runtime'
import { Either } from 'effect'
import type { Delegation } from './sessionDelegation'

/** DB/lookup failure — distinct from "no active row" (which is `null`). */
export class AgentSessionLookupError extends Error {
	readonly _tag = 'AgentSessionLookupError' as const
	constructor(message: string) {
		super(message)
		this.name = 'AgentSessionLookupError'
	}
}

/** Stored swapDelegation JSON is malformed. */
export class SignedDelegationParseError extends Error {
	readonly _tag = 'SignedDelegationParseError' as const
	constructor(message: string) {
		super(`invalid signed delegation: ${message}`)
		this.name = 'SignedDelegationParseError'
	}
}

/**
 * Active session delegation for (agent, chain), or null when none exists.
 * Throws AgentSessionLookupError when the lookup itself fails.
 */
export async function findActiveSessionDelegation(
	agentId: number,
	chainId: number,
): Promise<AgentSessionDelegation | null> {
	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise({
				try: () =>
					db
						.select()
						.from(agentSessionDelegations)
						.where(
							and(
								eq(agentSessionDelegations.agentId, agentId),
								eq(agentSessionDelegations.chainId, chainId),
								eq(agentSessionDelegations.status, 'active'),
							),
						)
						.orderBy(desc(agentSessionDelegations.id))
						.limit(1),
				catch: (e) => new AgentSessionLookupError(`Database error: ${e instanceof Error ? e.message : String(e)}`),
			})
		}),
	)
	if (Either.isLeft(result)) {
		const left = result.left as unknown
		throw left instanceof AgentSessionLookupError
			? left
			: new AgentSessionLookupError(left instanceof Error ? left.message : String(left))
	}
	return result.right[0] ?? null
}

function asAddress(v: unknown, field: string): Address {
	if (typeof v !== 'string' || !isHex(v) || v.length !== 42) throw new SignedDelegationParseError(`${field} is not an address`)
	return getAddress(v)
}

function asHex(v: unknown, field: string): Hex {
	if (typeof v !== 'string' || !isHex(v)) throw new SignedDelegationParseError(`${field} is not hex`)
	return v
}

function asBigint(v: unknown, field: string): bigint {
	if (typeof v !== 'string' || !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) {
		throw new SignedDelegationParseError(`${field} must be a decimal or hex string`)
	}
	return BigInt(v)
}

/** Parse the stored JSON (salt as decimal/hex string, caveats {enforcer, terms, args}). */
export function parseSignedDelegation(raw: string): Delegation {
	let o: unknown
	try {
		o = JSON.parse(raw)
	} catch {
		throw new SignedDelegationParseError('not valid JSON')
	}
	if (!o || typeof o !== 'object') throw new SignedDelegationParseError('not an object')
	const d = o as Record<string, unknown>
	if (!Array.isArray(d.caveats)) throw new SignedDelegationParseError('caveats is not an array')
	const caveats = d.caveats.map((cv, i) => {
		if (!cv || typeof cv !== 'object') throw new SignedDelegationParseError(`caveats[${i}] is not an object`)
		const c = cv as Record<string, unknown>
		return {
			enforcer: asAddress(c.enforcer, `caveats[${i}].enforcer`),
			terms: asHex(c.terms, `caveats[${i}].terms`),
			args: asHex(c.args ?? '0x', `caveats[${i}].args`),
		}
	})
	const signature = asHex(d.signature, 'signature')
	if (signature === '0x') throw new SignedDelegationParseError('signature is empty')
	return {
		delegate: asAddress(d.delegate, 'delegate'),
		delegator: asAddress(d.delegator, 'delegator'),
		authority: asHex(d.authority, 'authority'),
		caveats,
		salt: asBigint(d.salt, 'salt'),
		signature,
	}
}
