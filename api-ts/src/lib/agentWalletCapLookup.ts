/**
 * MONEY-PATH. Shared, fail-closed lookup of an agent wallet's native-value cap.
 * Used by POST /v1/agent/swap/execute and POST /v1/predict/order so both read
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
		const listed = await runEffectEither(
			Effect.gen(function* () {
				const turnkeyService = yield* TurnkeyService
				return yield* turnkeyService.listPolicies(subOrgId)
			}),
		)
		if (Either.isLeft(listed)) return Either.left(listed.left)
		const cap = deriveNativeCap(listed.right)
		if (capGeneration(subOrgId) === gen) {
			setCachedCap(subOrgId, cap)
			return Either.right(cap)
		}
		if (attempt >= 1) return Either.right(cap)
	}
}
