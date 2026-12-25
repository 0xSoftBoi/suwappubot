/**
 * Keep tenant bot tokens out of logs.
 *
 * Every Bot API call carries the token in the URL path, so a transport error
 * whose message includes the URL carries it too. `lib/sentryRedact.ts` scrubs
 * Telegram tokens only inside Sentry's `beforeSend`, and its pattern is
 * narrower than the tokens we accept, so callers redact here first.
 */

/** Any BotFather-shaped credential, wider than our own validator accepts.
 *  Over-matching costs a redacted log line; under-matching costs a token. */
const BOT_TOKEN = /\b\d{5,16}:[A-Za-z0-9_-]{20,}/g

/** The api.telegram.org form, redacted to keep the method name diagnosable —
 *  knowing the failure was on `sendMessage` vs `setWebhook` matters, and the
 *  token is the only part that must go. */
const TELEGRAM_URL = /(https?:\/\/api\.telegram\.org)\/bot[^/\s"']+(\/[A-Za-z]+)?/gi

/**
 * Scrub token-shaped substrings out of arbitrary text.
 *
 * Safe on anything — errors, URLs, JSON bodies, stack traces. Callers should
 * assume every string they did not construct themselves may carry a credential.
 */
export function redactBotToken(input: unknown): string {
	const text =
		typeof input === 'string'
			? input
			: input instanceof Error
				? `${input.message}${input.stack ? `\n${input.stack}` : ''}`
				: String(input)

	return text
		.replace(TELEGRAM_URL, (_m, host: string, method: string | undefined) =>
			`${host}/bot[REDACTED]${method ?? ''}`,
		)
		.replace(BOT_TOKEN, '[REDACTED]')
}

/** Convenience for the common `catch (e)` shape: a scrubbed Error, ready to log
 *  or wrap, that cannot carry the credential forward. */
export function redactedError(e: unknown, prefix?: string): Error {
	const msg = redactBotToken(e)
	return new Error(prefix ? `${prefix}: ${msg}` : msg)
}
