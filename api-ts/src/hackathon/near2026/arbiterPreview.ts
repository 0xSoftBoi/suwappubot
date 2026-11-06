/**
 * Arbiter live PREVIEW for the `http_json_v1` rubric.
 *
 * What runs: the SAME evaluation + term-validation code as the pinned arbiter (near/arbiter-http),
 * built natively (not the wasm artifact), fed a body that THIS server fetched. So:
 *   - verdict logic = identical source
 *   - evidence = fetched by Suwappu, not by an enclave  => NEVER "attested"
 * The attested path is the NEAR contract + OutLayer enclave; this is the free try-it surface.
 *
 * Safety: outbound fetch on behalf of an anonymous visitor => https-only, 443-only, no userinfo,
 * no IP literals / internal names, resolved addresses must be public, no redirects, 10s timeout,
 * 2 MiB cap. The response body is NEVER returned (only verdict, reason, hashes).
 * Residual risk: DNS can change between our lookup and fetch's own lookup (rebinding). Mitigated by
 * never echoing the body; a pass/fail bit is all that could leak.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const PINNED_HTTP_WASM_SHA256 = '2acc016a94a45d01ef31734a0e1dcca8592048f06013eb74a99a82461b8260a7'
const MAX_BODY = 2 * 1024 * 1024
const FETCH_TIMEOUT_MS = 10_000
const EVAL_TIMEOUT_MS = 5_000

export interface PreviewRequest {
	url?: unknown
	method?: unknown
	body?: unknown
	checks?: unknown
}

export type PreviewResult =
	| { ok: true; status: number; output: Record<string, unknown> }
	| { ok: false; error: string; httpStatus: number }

function bad(error: string, httpStatus = 400): PreviewResult {
	return { ok: false, error, httpStatus }
}

function isPrivateV4(ip: string): boolean {
	const p = ip.split('.').map(Number)
	if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return true
	const [a, b] = p
	return (
		a === 0 || a === 10 || a === 127 || a >= 224 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 192 && b === 0) ||
		(a === 198 && (b === 18 || b === 19))
	)
}

function isPrivateAddress(ip: string): boolean {
	if (isIP(ip) === 4) return isPrivateV4(ip)
	const l = ip.toLowerCase()
	if (l === '::1' || l === '::') return true
	if (l.startsWith('::ffff:')) return isPrivateV4(l.slice(7))
	return l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe8') || l.startsWith('fe9') ||
		l.startsWith('fea') || l.startsWith('feb') || l.startsWith('ff')
}

async function checkUrl(raw: string): Promise<string | null> {
	if (raw.length > 300) return 'url_too_long'
	let u: URL
	try {
		u = new URL(raw)
	} catch {
		return 'bad_url'
	}
	if (u.protocol !== 'https:') return 'https_only'
	if (u.username || u.password) return 'userinfo_not_allowed'
	if (u.port && u.port !== '443') return 'port_not_allowed'
	const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
	if (isIP(host)) return 'ip_literal_not_allowed'
	if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.')) {
		return 'internal_host_not_allowed'
	}
	try {
		const addrs = await lookup(host, { all: true })
		if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) return 'host_resolves_to_private_address'
	} catch {
		return 'dns_failed'
	}
	return null
}

async function fetchBounded(url: string, method: string, body: string): Promise<{ status: number; bytes: Uint8Array } | string> {
	const ac = new AbortController()
	const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS)
	try {
		const res = await fetch(url, {
			method,
			redirect: 'manual', // a redirect is a non-200, exactly like the enclave treats it
			signal: ac.signal,
			headers: {
				'User-Agent': 'suwappu-arbiter/1',
				Accept: 'application/json',
				...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
			},
			body: method === 'POST' ? body : undefined,
		})
		const reader = res.body?.getReader()
		const chunks: Uint8Array[] = []
		let total = 0
		if (reader) {
			for (;;) {
				const { done, value } = await reader.read()
				if (done) break
				total += value.length
				chunks.push(value)
				if (total > MAX_BODY) {
					await reader.cancel()
					break
				}
			}
		}
		const bytes = new Uint8Array(Math.min(total, MAX_BODY + 1))
		let off = 0
		for (const c of chunks) {
			const take = Math.min(c.length, bytes.length - off)
			bytes.set(c.subarray(0, take), off)
			off += take
			if (off >= bytes.length) break
		}
		return { status: res.status, bytes }
	} catch {
		return 'fetch_failed'
	} finally {
		clearTimeout(timer)
	}
}

function runEvaluator(bin: string, input: unknown, fixture: string): Promise<Record<string, unknown> | null> {
	return new Promise((resolve) => {
		const child = spawn(bin, [], { env: { ARBITER_HTTP_FIXTURE: fixture }, stdio: ['pipe', 'pipe', 'ignore'] })
		let out = ''
		const timer = setTimeout(() => child.kill('SIGKILL'), EVAL_TIMEOUT_MS)
		child.stdout.on('data', (d) => {
			out += d
			if (out.length > 4096) child.kill('SIGKILL')
		})
		child.on('error', () => resolve(null))
		child.on('close', () => {
			clearTimeout(timer)
			try {
				resolve(JSON.parse(out.trim()))
			} catch {
				resolve(null)
			}
		})
		child.stdin.end(JSON.stringify(input))
	})
}

export async function runArbiterPreview(req: PreviewRequest, bin: string | undefined): Promise<PreviewResult> {
	if (!bin) return bad('preview_not_configured', 503)
	if (typeof req.url !== 'string') return bad('url_required')
	const method = req.method === 'POST' ? 'POST' : req.method === undefined || req.method === 'GET' ? 'GET' : null
	if (!method) return bad('method_must_be_GET_or_POST')
	const body = typeof req.body === 'string' ? req.body : ''
	if (body.length > 512) return bad('body_too_large')
	if (!Array.isArray(req.checks) || req.checks.length < 1 || req.checks.length > 4) return bad('1_to_4_checks_required')

	const urlErr = await checkUrl(req.url)
	if (urlErr) return bad(urlErr)

	// Terms go through the evaluator's own validator (unknown keys, float values, etc. are rejected there).
	const input = { context: 'http_json_v1', escrow_id: 0, url: req.url, method, body, checks: req.checks }

	const fetched = await fetchBounded(req.url, method, body)
	if (typeof fetched === 'string') {
		const output = await runEvaluator(bin, input, '')
		return output ? { ok: true, status: 0, output: { ...output, reason: output.reason === 'fetch_failed' ? 'fetch_failed' : output.reason } } : bad('evaluator_failed', 502)
	}

	const dir = await mkdtemp(join(tmpdir(), 'arbprev-'))
	try {
		const path = join(dir, 'body')
		await writeFile(path, fetched.bytes)
		const output = await runEvaluator(bin, input, `${fetched.status}:${path}`)
		if (!output) return bad('evaluator_failed', 502)
		return { ok: true, status: fetched.status, output }
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}
