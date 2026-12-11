/**
 * MONEY-PATH. Shared, fail-closed lookup of an agent wallet's native-value cap.
 * Used by POST /v1/agent/swap/execute and POST /v1/agent/predict/order so both read
 * the cap identically (cache first, else list Turnkey policies and derive).
 * I/O wrapper around the pure helpers in ./agentWalletCap.
 */
import { Effect, Either } from 'effect'
import { runEffectEither } from '../runtime'
import { TurnkeyService } from '../services/TurnkeyService'
import {
	capGeneration,
	deriveNativeCap,
	getCachedCap,
	type NativeCap,
	setCachedCap,
} from './agentWalletCap'

const listPoliciesEither = (subOrgId: string) =>
	runEffectEither(
		Effect.gen(function* () {
			const turnkeyService = yield* TurnkeyService
			return yield* turnkeyService.listPolicies(subOrgId)
		}),
	)

/** Right = the cap (possibly kind 'none'); Left = the lookup failed (caller must fail closed). */
export async function lookupAgentNativeCap(
	subOrgId: string,
): Promise<Either.Either<NativeCap, unknown>> {
	const cached = getCachedCap(subOrgId)
	if (cached) return Either.right(cached)
	// At most two reads: if a policy was created or deleted while the first read
	// was in flight, its result may predate the write, so read once more. If the
	// second read is also overtaken, return it without caching (never stale-cache).
	for (let attempt = 0; ; attempt++) {
		const gen = capGeneration(subOrgId)
		// A thrown defect must also fail closed, not surface as a generic 500.
		let listed: Awaited<ReturnType<typeof listPoliciesEither>>
		try {
			listed = await listPoliciesEither(subOrgId)
		} catch (err) {
			return Either.left(err)
		}
		if (Either.isLeft(listed)) return Either.left(listed.left)
		const cap = deriveNativeCap(listed.right)
		if (capGeneration(subOrgId) === gen) {
			setCachedCap(subOrgId, cap)
			return Either.right(cap)
		}
		if (attempt >= 1) return Either.right(cap)
	}
}
