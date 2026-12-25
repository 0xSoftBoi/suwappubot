import type { Context, MiddlewareHandler } from 'hono'
import { getConnInfo } from 'hono/bun'
import { isBankWebHost } from '../lib/bankWebHost'
import { WEB_LOGIN_PROXY_HOPS, webLoginIp } from '../routes/bankWebLogin'
import { ipRateLimit, resolveClientIp } from './ipRateLimit'

/**
 * Per-IP limits for the terminal wallet sign-in routes (/auth/turnkey/*), which proxy to python-api.
 *
 * ipRateLimit's default key (last x-forwarded-for entry) does not identify a visitor here. Through the terminal the last entry is
 * nginx's own $remote_addr, which is Cloudflare's address for everybody behind it, or whatever a direct caller put first in the header.
 * On this service's own Railway host the last entry is Railway's edge. Either way strangers would share a bucket or could pick their own.
 *
 * Entries are therefore counted from the right, by path (measured in production, see routes/bankWebLogin.ts):
 *   terminal host:  <client-supplied...>, <address Railway saw>, <railway edge>, <nginx remote_addr>
 *   api-ts host:    <client-supplied...>, <address Railway saw>, <railway edge>
 */
const DIRECT_PROXY_HOPS = 2

// A person needs one request to each route per sign-in. 30 a minute leaves room for an office or a mobile carrier behind one address.
const PER_CLIENT_PER_MINUTE = 30
// The address Railway saw cannot be forged, but it is a Cloudflare address shared by many visitors, so this is only a flood backstop.
const PER_PEER_PER_MINUTE = 600

/** The address that connected to Railway's edge. Not forgeable; shared by visitors who come through Cloudflare. */
async function peerIp(c: Context): Promise<string> {
	let socketIp: string | undefined
	try {
		socketIp = getConnInfo(c).remote.address
	} catch {
		socketIp = undefined
	}
	const hops = (await isBankWebHost(c)) ? WEB_LOGIN_PROXY_HOPS : DIRECT_PROXY_HOPS
	return resolveClientIp(c.req.header('x-forwarded-for'), socketIp, hops)
}

/**
 * The visitor's own address. Through the terminal this prefers cf-connecting-ip, which a caller that skips Cloudflare can forge to get
 * a fresh bucket; the peer limit still counts that caller. On the api-ts host the header is never expected, so it is ignored.
 */
async function clientIp(c: Context): Promise<string> {
	return (await isBankWebHost(c)) ? webLoginIp(c) : peerIp(c)
}

/**
 * Two limits for one route. Client first: a request it refuses must not use up the shared peer budget.
 */
export function walletSignInRateLimit(): [MiddlewareHandler, MiddlewareHandler] {
	return [ipRateLimit(PER_CLIENT_PER_MINUTE, clientIp), ipRateLimit(PER_PEER_PER_MINUTE, peerIp)]
}
