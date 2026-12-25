/**
 * Bank web-session token. USELESS outside the bank by construction:
 *  - signed with a key HKDF-derived from JWT_SECRET with a fixed context string, so every other verifier in the system
 *    (flexAuth, trustedSpend, agentFlexAuth, adminSessionAuth, Python get_current_user_from_token / webapp) fails on the SIGNATURE;
 *  - claims `src: 'bank_web'`, `aud: 'suwappu-bank-web'` (neither is an accepted session source anywhere else).
 */
import { hkdfSync, randomBytes } from 'node:crypto'
import jwt from 'jsonwebtoken'

export const BANK_WEB_COOKIE = 'suwappu_bank_web'
export const BANK_WEB_COOKIE_PATH = '/bank'
export const BANK_WEB_SRC = 'bank_web'
export const BANK_WEB_AUD = 'suwappu-bank-web'
export const BANK_WEB_SESSION_SECONDS = 12 * 60 * 60
const HKDF_INFO = 'suwappu-bank-web-session-v1'

const keyCache = new Map<string, Buffer>()
export function deriveBankWebKey(jwtSecret: string): Buffer {
	let k = keyCache.get(jwtSecret)
	if (!k) {
		k = Buffer.from(hkdfSync('sha256', jwtSecret, 'suwappu-bank-web', HKDF_INFO, 32))
		keyCache.clear()
		keyCache.set(jwtSecret, k)
	}
	return k
}

export const newSessionId = (): string => `bws_${randomBytes(24).toString('base64url')}`

export interface BankWebClaims {
	userId: number
	jti: string
	iat: number
	exp: number
	/** 'telegram' unless the token carries `am: 'wallet'` (then `wa` = lower-case wallet address, `wc` = chain id; both fixed for the session). */
	authMethod: 'telegram' | 'wallet'
	walletAddress?: string
	walletChainId?: number
	/** Wallet session: how the wallet proved itself. 'contract' proofs (ERC-1271/6492) are valid on walletChainId ONLY. */
	walletProof?: 'eoa' | 'contract'
}

export function signBankWebToken(
	jwtSecret: string,
	a: { userId: number; jti: string; iat: number; wallet?: { address: string; chainId: number; proof: 'eoa' | 'contract' } },
): { token: string; exp: number } {
	const exp = a.iat + BANK_WEB_SESSION_SECONDS
	const wallet = a.wallet ? { am: 'wallet', wa: a.wallet.address.toLowerCase(), wc: a.wallet.chainId, wp: a.wallet.proof } : {}
	const token = jwt.sign({ userId: a.userId, src: BANK_WEB_SRC, aud: BANK_WEB_AUD, jti: a.jti, iat: a.iat, exp, ...wallet }, deriveBankWebKey(jwtSecret), { algorithm: 'HS256' })
	return { token, exp }
}

/** Throws on any failure (signature, alg, aud, src, expiry, shape). */
export function verifyBankWebToken(token: string, jwtSecret: string): BankWebClaims {
	const d = jwt.verify(token, deriveBankWebKey(jwtSecret), { algorithms: ['HS256'], audience: BANK_WEB_AUD }) as Record<string, unknown>
	if (d.src !== BANK_WEB_SRC) throw new Error('wrong src')
	const { userId, jti, iat, exp } = d
	if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) throw new Error('bad userId')
	if (typeof jti !== 'string' || !jti.startsWith('bws_') || typeof iat !== 'number' || typeof exp !== 'number') throw new Error('bad claims')
	if (d.am === 'wallet') {
		const wa = d.wa
		const wc = d.wc
		if (typeof wa !== 'string' || !/^0x[0-9a-f]{40}$/.test(wa) || typeof wc !== 'number' || !Number.isSafeInteger(wc) || wc <= 0) throw new Error('bad wallet claims')
		const wp = d.wp
		if (wp !== 'eoa' && wp !== 'contract') throw new Error('bad wallet proof') // pre-security-round tokens carry no proof kind: re-sign-in required
		return { userId, jti, iat, exp, authMethod: 'wallet', walletAddress: wa, walletChainId: wc, walletProof: wp }
	}
	if (d.am !== undefined) throw new Error('bad auth method')
	return { userId, jti, iat, exp, authMethod: 'telegram' }
}
