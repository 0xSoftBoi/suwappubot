import crypto from 'crypto'
import { Effect, Either, Option } from 'effect'
import type { Context, Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { runEffectEither } from '../runtime'
import { UserService } from '../services'

function safeCompare(a: string, b: string): boolean {
	if (a.length !== b.length) return false
	return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/**
 * Middleware for internal service-to-service authentication.
 * Validates X-Internal-Key header against INTERNAL_API_KEY env var.
 * Used by Python bot to call api-ts internal endpoints.
 */
export function internalAuth(validKey: string | undefined) {
	return async (c: Context, next: Next) => {
		if (!validKey) {
			throw new HTTPException(500, { message: 'Internal API key not configured' })
		}

		const apiKey = c.req.header('X-Internal-Key')

		if (!apiKey) {
			throw new HTTPException(401, { message: 'Missing X-Internal-Key header' })
		}

		if (!safeCompare(apiKey, validKey)) {
			throw new HTTPException(401, { message: 'Invalid internal key' })
		}

		await next()
	}
}

/**
 * Runs AFTER internalAuth, for internal routes that act for a person. The
 * internal key identifies the calling service, not a user, so the caller must
 * also name the Telegram user it acts for in X-Acting-Telegram-Id. Sets
 * `authUser` to that user's account. It grants nothing by itself: the route
 * still has to check what this user may do (e.g. their role in an organisation).
 */
export function internalActingUser() {
	return async (c: Context, next: Next) => {
		const header = c.req.header('X-Acting-Telegram-Id') ?? ''
		const telegramId = /^[1-9]\d*$/.test(header) ? Number(header) : Number.NaN
		if (!Number.isSafeInteger(telegramId)) {
			throw new HTTPException(401, { message: 'X-Acting-Telegram-Id header is required' })
		}

		const result = await runEffectEither(
			Effect.gen(function* () {
				const userService = yield* UserService
				return yield* userService.getUserByTelegramId(telegramId)
			}),
		)
		if (Either.isLeft(result)) {
			throw new HTTPException(503, { message: 'User lookup failed' })
		}
		if (Option.isNone(result.right)) {
			throw new HTTPException(404, { message: 'User not found' })
		}

		c.set('authUser', { userId: result.right.value.id, walletAddress: null })
		await next()
	}
}
