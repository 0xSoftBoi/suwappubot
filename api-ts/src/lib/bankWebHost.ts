/**
 * Bank web surface host gate. The browser bank (web login + web cookie) works ONLY when the request arrives through the terminal host
 * (nginx there forwards the Host it received: terminal.suwappu.bot or, via the Cloudflare Worker, terminal-production-7906.up.railway.app). Anything else (e.g. api.suwappu.bot directly) gets 404 on /bank/web-login/* and the web cookie is ignored.
 * Only the `Host` header is trusted: a browser cannot forge it, and X-Forwarded-Host is client-settable, so it is never consulted.
 */
import type { Context } from 'hono'
import { Either } from 'effect'
import { EnvService } from '../config/EnvService'
import { runEffectEither } from '../runtime'

const hostOnly = (h: string | undefined): string => (h ?? '').trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '')

export async function isBankWebHost(c: Context): Promise<boolean> {
	const env = await runEffectEither(EnvService)
	const list = Either.isRight(env) ? env.right.BANK_WEB_HOSTS : 'terminal.suwappu.bot,terminal-production-7906.up.railway.app'
	const allowed = new Set(list.split(',').map((x) => hostOnly(x)).filter(Boolean))
	const host = hostOnly(c.req.header('Host'))
	return host !== '' && allowed.has(host)
}
