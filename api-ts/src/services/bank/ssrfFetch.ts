/**
 * SSRF-guarded fetch that returns status + headers + body (routes/ssrfGuard.safeFetch only
 * returns the status). Re-uses the repo guard's vetting (assertUrlSafeForFetch) and pins the
 * socket to the vetted addresses so DNS rebinding cannot swap the target. No redirects are
 * followed: a 3xx is returned to the caller, which treats it as an error.
 */
import http from 'node:http'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import { assertUrlSafeForFetch, isPrivateIp } from '../../routes/ssrfGuard'
import { bankErr } from './errors'

export interface GuardedResponse {
	status: number
	headers: Record<string, string>
	body: string
}

/** Headers owned by the HTTP client. A different `Host` would send the request to another site than the URL that was checked. */
const TRANSPORT_HEADERS = new Set(['host', 'connection', 'content-length', 'expect', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

export const isTransportHeader = (name: string): boolean => {
	const n = name.trim().toLowerCase()
	return TRANSPORT_HEADERS.has(n) || n.startsWith(':') || n.startsWith('proxy-')
}

export async function guardedFetch(
	url: string,
	init: {
		method?: string
		headers?: Record<string, string>
		body?: string
		/** Longest wait with no data. */
		timeoutMs?: number
		/** Longest the whole request may take, however slowly data arrives. */
		totalTimeoutMs?: number
		maxBytes?: number
	} = {},
): Promise<GuardedResponse> {
	let pinned: Awaited<ReturnType<typeof assertUrlSafeForFetch>>
	try {
		pinned = await assertUrlSafeForFetch(url)
	} catch (e) {
		throw bankErr('POLICY_BLOCKED', `URL rejected by SSRF guard: ${(e as Error).message}`)
	}
	if (pinned.length === 0 || pinned.some((p) => isPrivateIp(p.address))) throw bankErr('POLICY_BLOCKED', 'URL resolves to a private address')
	const u = new URL(url)
	const transport = u.protocol === 'https:' ? https : http
	const maxBytes = init.maxBytes ?? 2_000_000
	const lookup: LookupFunction = (_h, options, cb) => {
		const o = typeof options === 'object' && options !== null ? options : {}
		const first = pinned[0]!
		// biome-ignore lint/suspicious/noExplicitAny: node overloaded lookup callback
		if (o.all) (cb as any)(null, pinned.map((p) => ({ address: p.address, family: p.family })))
		else cb(null, first.address, first.family)
	}
	const headers = Object.fromEntries(Object.entries(init.headers ?? {}).filter(([k]) => !isTransportHeader(k)))
	return await new Promise<GuardedResponse>((resolve, reject) => {
		let req: http.ClientRequest | undefined
		const fail = (err: Error) => {
			clearTimeout(timer)
			reject(err)
			req?.destroy()
		}
		// The socket timeout below restarts on every byte; this one does not.
		const timer = setTimeout(() => fail(bankErr('UPSTREAM', 'Request timed out')), init.totalTimeoutMs ?? 60_000)
		// request() throws synchronously on an invalid header; fail() must still clear the timer.
		try {
			req = transport.request(
				url,
				// agent: false = a fresh connection per request, so it always goes to the address vetted above and never to a pooled socket the server may have closed.
				{ method: init.method ?? 'GET', headers, lookup, agent: false, timeout: init.timeoutMs ?? 15_000 },
				(res) => {
					const chunks: Buffer[] = []
					let size = 0
					res.on('data', (d: Buffer) => {
						size += d.length
						if (size > maxBytes) {
							fail(bankErr('UPSTREAM', 'Response too large'))
							return
						}
						chunks.push(d)
					})
					res.on('error', (e) => fail(bankErr('UPSTREAM', `Fetch failed: ${String(e)}`)))
					res.on('close', () => {
						if (!res.complete) fail(bankErr('UPSTREAM', 'Connection closed before the response finished'))
					})
					res.on('end', () => {
						clearTimeout(timer)
						const headers: Record<string, string> = {}
						for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v
						resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8') })
					})
				},
			)
			req.on('timeout', () => fail(bankErr('UPSTREAM', 'Request timed out')))
			req.on('error', (e) => fail(bankErr('UPSTREAM', `Fetch failed: ${String(e)}`)))
			// end(body), not write + end, so the request carries a Content-Length instead of being chunked.
			req.end(init.body || undefined)
		} catch (e) {
			fail(bankErr('VALIDATION', `Request could not be built: ${(e as Error).message}`))
		}
	})
}
