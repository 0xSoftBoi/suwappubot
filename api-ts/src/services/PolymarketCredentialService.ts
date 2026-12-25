import crypto from 'crypto'
import { eq } from 'drizzle-orm'
import { Context, Effect, Layer } from 'effect'
import { EnvService } from '../config/EnvService'
import { type DrizzleService, type PolymarketAccount, requireDb, polymarketAccounts } from '../db'
import type { ClobApiCredentials } from './PolymarketService'

const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 12
const AUTH_TAG_LENGTH = 16
const KEY_LENGTH = 32
const SALT_LENGTH = 32
const HKDF_INFO = 'suwappu-polymarket-credential-key-v1'

// Values of `polymarket_accounts.encryption_scheme`. The cipher is AES-256-GCM in
// both; the scheme selects how the key is derived from POLYMARKET_CREDENTIAL_KEY.
// Neither string, nor HKDF_INFO, may change while a row written with it exists.
//   legacy: SHA-256(secret), one key for every row. Read-only: never written now.
//   hkdf:   HKDF-SHA256 with a random salt per write, one key per row.
//           `api_key_encrypted` holds "<base64 salt>.<base64 ciphertext+tag>".
const SCHEME_LEGACY_SHA256 = 'aes-256-gcm'
const SCHEME_HKDF_SHA256 = 'aes-256-gcm-hkdf-sha256'
const SALT_SEPARATOR = '.' // not in the base64 alphabet

function encrypt(plaintext: string, key: Buffer): { encrypted: string; nonce: string } {
	const iv = crypto.randomBytes(IV_LENGTH)
	const cipher = crypto.createCipheriv(ALGORITHM, key, iv)
	const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
	const authTag = cipher.getAuthTag()
	return {
		encrypted: Buffer.concat([encrypted, authTag]).toString('base64'),
		nonce: iv.toString('base64'),
	}
}

function decrypt(ciphertext: string, nonce: string, key: Buffer): string {
	const iv = Buffer.from(nonce, 'base64')
	const raw = Buffer.from(ciphertext, 'base64')
	const authTag = raw.subarray(raw.length - AUTH_TAG_LENGTH)
	const encrypted = raw.subarray(0, raw.length - AUTH_TAG_LENGTH)
	const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
	decipher.setAuthTag(authTag)
	return decipher.update(encrypted) + decipher.final('utf8')
}

function deriveLegacyKey(secret: string): Buffer {
	return crypto.createHash('sha256').update(secret).digest()
}

function deriveHkdfKey(secret: string, salt: Buffer): Buffer {
	return Buffer.from(crypto.hkdfSync('sha256', secret, salt, HKDF_INFO, KEY_LENGTH))
}

function encryptWithHkdf(plaintext: string, secret: string): { encrypted: string; nonce: string } {
	const salt = crypto.randomBytes(SALT_LENGTH)
	const enc = encrypt(plaintext, deriveHkdfKey(secret, salt))
	return { encrypted: `${salt.toString('base64')}${SALT_SEPARATOR}${enc.encrypted}`, nonce: enc.nonce }
}

function decryptWithHkdf(packed: string, nonce: string, secret: string): string {
	const [saltB64, ciphertext, ...rest] = packed.split(SALT_SEPARATOR)
	const salt = Buffer.from(saltB64 ?? '', 'base64')
	if (!ciphertext || rest.length > 0 || salt.length !== SALT_LENGTH) {
		throw new Error('Malformed polymarket credential row')
	}
	return decrypt(ciphertext, nonce, deriveHkdfKey(secret, salt))
}

function decryptRow(row: PolymarketAccount, secret: string): ClobApiCredentials {
	const nonce = row.aesgcmNonce || ''
	const scheme = row.encryptionScheme ?? SCHEME_LEGACY_SHA256

	switch (scheme) {
		case SCHEME_HKDF_SHA256:
			return JSON.parse(decryptWithHkdf(row.apiKeyEncrypted, nonce, secret)) as ClobApiCredentials

		case SCHEME_LEGACY_SHA256: {
			const key = deriveLegacyKey(secret)
			// Single encrypted JSON blob (sentinel __BLOB__ in other columns)
			if (row.apiSecretEncrypted === '__BLOB__') {
				return JSON.parse(decrypt(row.apiKeyEncrypted, nonce, key)) as ClobApiCredentials
			}
			// Per-field decryption (should not exist in practice)
			return {
				apiKey: decrypt(row.apiKeyEncrypted, nonce, key),
				secret: decrypt(row.apiSecretEncrypted, nonce, key),
				passphrase: decrypt(row.passphraseEncrypted, nonce, key),
			}
		}

		default:
			// Never guess a derivation: the row was written by code this build lacks.
			throw new Error(`Unknown polymarket credential encryption scheme: ${scheme}`)
	}
}

export interface PolymarketCredentialServiceInterface {
	readonly getCredentials: (agentId: string, expectedWallet: string | undefined) => Effect.Effect<ClobApiCredentials | null, Error, DrizzleService>
	readonly storeCredentials: (agentId: string, walletAddress: string, credentials: ClobApiCredentials) => Effect.Effect<void, Error, DrizzleService>
	readonly deleteCredentials: (agentId: string) => Effect.Effect<void, Error, DrizzleService>
}

export class PolymarketCredentialService extends Context.Tag('PolymarketCredentialService')<
	PolymarketCredentialService,
	PolymarketCredentialServiceInterface
>() {}

export const PolymarketCredentialServiceLive = Layer.effect(
	PolymarketCredentialService,
	Effect.gen(function* () {
		const env = yield* EnvService

		const getKeyMaterial = () => {
			const keyMaterial = env.POLYMARKET_CREDENTIAL_KEY
			if (!keyMaterial) throw new Error('POLYMARKET_CREDENTIAL_KEY not configured')
			return keyMaterial
		}

		// `expectedWallet` is the agent's server-provisioned managed wallet. Stored
		// credentials are only usable for that wallet: a row created for any other
		// address (possible before the routes stopped trusting agent-supplied
		// metadata) is treated as if no account existed.
		const getCredentials = (agentId: string, expectedWallet: string | undefined) =>
			Effect.gen(function* () {
				const db = yield* requireDb

				const rows = yield* Effect.tryPromise({
					try: () =>
						db
							.select()
							.from(polymarketAccounts)
							.where(eq(polymarketAccounts.agentId, agentId))
							.limit(1),
					catch: (e) => new Error(`Failed to fetch polymarket credentials: ${e}`),
				})

				const row = rows[0]
				// No account yet: nothing to decrypt, so don't require the key.
				if (!row || !row.isActive) return null
				if (!expectedWallet || (row.walletAddress ?? '').toLowerCase() !== expectedWallet.toLowerCase()) return null
				return yield* Effect.try({
					try: () => decryptRow(row, getKeyMaterial()),
					catch: (e) => (e instanceof Error ? e : new Error(String(e))),
				})
			})

		const storeCredentials = (agentId: string, walletAddress: string, credentials: ClobApiCredentials) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				const keyMaterial = getKeyMaterial()

				// Encrypt as single JSON blob to avoid AES-GCM nonce reuse
				const blob = JSON.stringify({
					apiKey: credentials.apiKey,
					secret: credentials.secret,
					passphrase: credentials.passphrase,
				})
				const enc = encryptWithHkdf(blob, keyMaterial)

				yield* Effect.tryPromise({
					try: () =>
						db
							.insert(polymarketAccounts)
							.values({
								agentId,
								walletAddress,
								apiKeyEncrypted: enc.encrypted,
								apiSecretEncrypted: '__BLOB__',
								passphraseEncrypted: '__BLOB__',
								encryptionScheme: SCHEME_HKDF_SHA256,
								aesgcmNonce: enc.nonce,
								isActive: true,
								updatedAt: new Date(),
							})
							.onConflictDoUpdate({
								target: polymarketAccounts.agentId,
								set: {
									walletAddress,
									apiKeyEncrypted: enc.encrypted,
									apiSecretEncrypted: '__BLOB__',
									passphraseEncrypted: '__BLOB__',
									encryptionScheme: SCHEME_HKDF_SHA256,
									aesgcmNonce: enc.nonce,
									isActive: true,
									updatedAt: new Date(),
								},
							}),
					catch: (e) => new Error(`Failed to store polymarket credentials: ${e}`),
				})
			})

		const deleteCredentials = (agentId: string) =>
			Effect.gen(function* () {
				const db = yield* requireDb

				yield* Effect.tryPromise({
					try: () =>
						db
							.delete(polymarketAccounts)
							.where(eq(polymarketAccounts.agentId, agentId)),
					catch: (e) => new Error(`Failed to delete polymarket credentials: ${e}`),
				})
			})

		return {
			getCredentials,
			storeCredentials,
			deleteCredentials,
		}
	}),
)
