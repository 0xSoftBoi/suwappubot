import { isIP } from 'node:net'
import type { Context, MiddlewareHandler } from 'hono'
import { getConnInfo } from 'hono/bun'
import { isBankWebHost } from '../lib/bankWebHost'
import { isCloudflareIp } from '../lib/cloudflareIps'
import { WEB_LOGIN_PROXY_HOPS } from '../routes/bankWebLogin'
import { ipRateLimit, resolveClientIp } from './ipRateLimit'

/**
 * Per-IP limits for the terminal wallet sign-in routes (/auth/turnkey/*), which proxy to python-api.
 *
 * ipRateLimit's default key (last x-forwarded-for entry) does not identify a visitor here. Through the terminal the last entry is
 * nginx's own $remote_addr, which is Cloudflare's address for everybody behind it, or whatever a direct caller put first in the header.
 * On this service's own Railway host the last entry is Railway's edge. Either way strangers would share a bucket or could pick their own.
 *
 * The peer (the address that connected to Railway's edge) is counted from the right, by path (measured in production, see
 * routes/bankWebLogin.ts):
 *   terminal host:  <client-supplied...>, <peer>, <railway edge>, <nginx remote_addr>
 *   api-ts host:    <client-supplied...>, <peer>, <railway edge>
 */
const DIRECT_PROXY_HOPS = 2

// A person needs one request to each route per sign-in. 30 a minute leaves room for an office or a mobile carrier behind one address.
const PER_VISITOR_PER_MINUTE = 30
// For an address that may stand for many visitors we cannot tell apart, so it is only a flood backstop.
const PER_SHARED_PEER_PER_MINUTE = 600

function peerIp(c: Context, viaTerminal: boolean): string {
	let socketIp: string | undefined
	try {
		socketIp = getConnInfo(c).remote.address
	} catch {
		socketIp = undefined
	}
	return resolveClientIp(c.req.header('x-forwarded-for'), socketIp, viaTerminal ? WEB_LOGIN_PROXY_HOPS : DIRECT_PROXY_HOPS)
}

/** One subscriber usually holds a whole IPv6 /64 and can use any address in it, so count the /64. Anything else is returned as is. */
function rateLimitKey(ip: string): string {
	if (isIP(ip) !== 6 || ip.includes('%')) return ip
	// The URL parser gives the canonical form: lower case, hex groups only.
	const [head = '', tail = ''] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::')
	const left = head ? head.split(':') : []
	const right = tail ? tail.split(':') : []
	const groups = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
	if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff') {
		// IPv4-mapped (::ffff:a.b.c.d): one IPv4 host, not part of a shared /64.
		return groups.slice(6).flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]).join('.')
	}
	return `${groups.slice(0, 4).join(':')}::/64`
}

/**
 * Who to count, and whether that address may stand for several visitors.
 *
 * cf-connecting-ip names the visitor only when Cloudflare set it, so it is used only when the peer is a Cloudflare address. From any
 * other peer it could name somebody else, so the peer itself is counted. That peer gets the shared allowance: if Cloudflare adds a range
 * that our list lacks, its visitors all look like this, and they must not share one visitor's allowance.
 */
async function resolveCaller(c: Context): Promise<{ key: string; shared: boolean }> {
	const viaTerminal = await isBankWebHost(c)
	const peer = peerIp(c, viaTerminal)
	// Sign-in traffic is not routed through Cloudflare to the api-ts host, so the header means nothing there.
	if (!viaTerminal) return { key: rateLimitKey(peer), shared: false }

	const visitor = (c.req.header('cf-connecting-ip') ?? '').trim()
	const fromCloudflare = isCloudflareIp(peer)
	if (fromCloudflare && isIP(visitor)) return { key: rateLimitKey(visitor), shared: false }
	return { key: rateLimitKey(peer), shared: fromCloudflare || visitor !== '' }
}

/**
 * Limit for one route: per visitor where we know the visitor, otherwise per peer. Visitors who come through Cloudflare have no combined
 * limit on purpose, because one caller could use it up for everybody else.
 */
export function walletSignInRateLimit(): MiddlewareHandler {
	const key = async (c: Context) => (await resolveCaller(c)).key
	const perVisitor = ipRateLimit(PER_VISITOR_PER_MINUTE, key)
	const perSharedPeer = ipRateLimit(PER_SHARED_PEER_PER_MINUTE, key)
	return async (c, next) => ((await resolveCaller(c)).shared ? perSharedPeer : perVisitor)(c, next)
}
