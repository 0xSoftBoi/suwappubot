import { Turnkey } from '@turnkey/sdk-server'
import { Context, Effect, Layer } from 'effect'
import { EnvService } from '../config/EnvService'
import { logger } from '../lib/logger'

/** Turnkey could not be asked who owns the wallet. Not a mismatch: nothing is known either way. */
export class WalletCheckUnavailableError extends Error {
	constructor(cause: unknown) {
		super('Could not verify the managed wallet with Turnkey', { cause })
		this.name = 'WalletCheckUnavailableError'
	}
}

export interface TurnkeyWallet {
	subOrgId: string
	walletId: string
	accountId: string
	address: string
}

export interface RawSignatureResult {
	r: string
	s: string
	v: string
	signature: string
}

export interface TurnkeyServiceInterface {
	readonly createSubOrgForTelegramUser: (
		telegramUserId: number,
		userName?: string,
	) => Effect.Effect<TurnkeyWallet, Error>
	readonly createSubOrgWithOAuth: (
		provider: string,
		oauthToken: string,
		telegramUserId: string
	) => Effect.Effect<TurnkeyWallet, Error>
	readonly createSubOrgWithPasskey: (
		userName: string,
		telegramUserId: string | number,
		attestation: {
			credentialId: string
			attestationObject: string
			clientDataJson: string
			transports?: string[]
		},
		challenge: string,
	) => Effect.Effect<TurnkeyWallet, Error>
	readonly createWalletInSubOrg: (
		subOrgId: string,
		chainType: 'evm' | 'solana',
	) => Effect.Effect<TurnkeyWallet, Error>
	readonly signTransactionForAgent: (
		subOrgId: string,
		unsignedTransaction: string,
		signWith: string,
		chainType: 'evm' | 'solana'
	) => Effect.Effect<string, Error>
	readonly signRawPayload: (
		subOrgId: string,
		payload: string,
		signWith: string,
		hashFunction: 'HASH_FUNCTION_NO_OP' | 'HASH_FUNCTION_SHA256' | 'HASH_FUNCTION_KECCAK256',
		encoding: 'PAYLOAD_ENCODING_HEXADECIMAL' | 'PAYLOAD_ENCODING_TEXT_UTF8'
	) => Effect.Effect<RawSignatureResult, Error>
	readonly createAgentWallet: (
		agentId: number,
		chainType: 'evm' | 'solana'
	) => Effect.Effect<TurnkeyWallet, Error>
	/**
	 * MONEY-PATH. Fails unless Turnkey says `subOrgId` carries the name we give this
	 * agent's sub-org and holds `address`. Call it before signing with a sub-org id
	 * read from agents.metadata, which is a cache of the identity, not proof of it.
	 * Fails with WalletCheckUnavailableError when Turnkey could not be read.
	 */
	readonly verifyAgentWallet: (
		agentId: number,
		subOrgId: string,
		address: string,
		chainType: 'evm' | 'solana',
	) => Effect.Effect<void, Error>
	readonly createOrgWallet: (
		orgId: string,
		chainType: 'evm' | 'solana'
	) => Effect.Effect<TurnkeyWallet, Error>
	readonly createPolicy: (
		subOrgId: string,
		policyName: string,
		effect: string,
		condition: string,
	) => Effect.Effect<string, Error>
	readonly listPolicies: (
		subOrgId: string,
	) => Effect.Effect<Array<{ policyId: string; policyName: string; effect: string; condition: string }>, Error>
	readonly deletePolicy: (
		subOrgId: string,
		policyId: string,
	) => Effect.Effect<boolean, Error>
}

export class TurnkeyService extends Context.Tag('TurnkeyService')<
	TurnkeyService,
	TurnkeyServiceInterface
>() {}

export const TurnkeyServiceLive = Layer.effect(
	TurnkeyService,
	Effect.gen(function* () {
		const env = yield* EnvService

		const turnkeyClient = new Turnkey({
			apiBaseUrl: env.TURNKEY_BASE_URL || 'https://api.turnkey.com',
			apiPublicKey: env.TURNKEY_API_PUBLIC_KEY || '',
			apiPrivateKey: env.TURNKEY_API_PRIVATE_KEY || '',
			defaultOrganizationId: env.TURNKEY_ORGANIZATION_ID || '',
		})

		const createSubOrgForTelegramUser = (telegramUserId: number, userName?: string) =>
			Effect.gen(function* () {
				if (
					!env.TURNKEY_API_PUBLIC_KEY ||
					!env.TURNKEY_API_PRIVATE_KEY ||
					!env.TURNKEY_ORGANIZATION_ID
				) {
					return yield* Effect.fail(new Error('Turnkey credentials not configured'))
				}

				const subOrgName = userName
					? `telegram-${telegramUserId}-${userName}`
					: `telegram-${telegramUserId}`

				// Create sub-organization with a wallet
				const createSubOrgResult = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().createSubOrganization({
							organizationId: env.TURNKEY_ORGANIZATION_ID!,
							subOrganizationName: subOrgName,
							rootUsers: [
								{
									userName: `user-${telegramUserId}`,
									apiKeys: [
										{
											apiKeyName: `key-${telegramUserId}`,
											publicKey: env.TURNKEY_API_PUBLIC_KEY!,
											curveType: 'API_KEY_CURVE_P256' as const,
										},
									],
									authenticators: [],
									oauthProviders: [],
								},
							],
							rootQuorumThreshold: 1,
							wallet: {
								walletName: 'Default Wallet',
								accounts: [
									{
										curve: 'CURVE_SECP256K1',
										pathFormat: 'PATH_FORMAT_BIP32',
										path: "m/44'/60'/0'/0/0",
										addressFormat: 'ADDRESS_FORMAT_ETHEREUM',
									},
								],
							},
						})
						return response
					},
					catch: (err) => new Error(`Failed to create sub-org: ${err}`),
				})

				const subOrgId = createSubOrgResult.subOrganizationId
				const wallet = createSubOrgResult.wallet

				if (!wallet || !wallet.walletId || !wallet.addresses || wallet.addresses.length === 0) {
					return yield* Effect.fail(new Error('Wallet creation failed - no wallet returned'))
				}

				// addresses is an array of address strings
				const address = wallet.addresses[0]
				if (!address) {
					return yield* Effect.fail(new Error('Wallet creation failed - no address returned'))
				}

				return {
					subOrgId,
					walletId: wallet.walletId,
					accountId: wallet.walletId, // Use walletId as accountId for now
					address,
				}
			})

		const createSubOrgWithOAuth = (provider: string, oauthToken: string, telegramUserId: string) =>
			Effect.gen(function* () {
				if (!env.TURNKEY_API_PUBLIC_KEY || !env.TURNKEY_API_PRIVATE_KEY || !env.TURNKEY_ORGANIZATION_ID) {
					return yield* Effect.fail(new Error('Turnkey credentials not configured'))
				}

				const createSubOrgResult = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().createSubOrganization({
							organizationId: env.TURNKEY_ORGANIZATION_ID!,
							subOrganizationName: `suwappu-${telegramUserId}-oauth`,
							rootUsers: [{
								userName: `user-${telegramUserId}`,
								apiKeys: [
									{
										apiKeyName: `server-key-${telegramUserId}`,
										publicKey: env.TURNKEY_API_PUBLIC_KEY!,
										curveType: 'API_KEY_CURVE_P256' as const,
									},
								],
								authenticators: [],
								oauthProviders: [{
									providerName: provider,
									oidcToken: oauthToken,
								}],
							}],
							rootQuorumThreshold: 1,
							wallet: {
								walletName: `wallet-${telegramUserId}`,
								accounts: [
									{
										curve: 'CURVE_SECP256K1',
										pathFormat: 'PATH_FORMAT_BIP32',
										path: "m/44'/60'/0'/0/0",
										addressFormat: 'ADDRESS_FORMAT_ETHEREUM',
									},
								],
							},
						})
						return response
					},
					catch: (err) => new Error(`Failed to create OAuth sub-org: ${err}`),
				})

				const subOrgId = createSubOrgResult.subOrganizationId
				const wallet = createSubOrgResult.wallet

				if (!wallet || !wallet.walletId || !wallet.addresses || wallet.addresses.length === 0) {
					return yield* Effect.fail(new Error('OAuth wallet creation failed - no wallet returned'))
				}

				const address = wallet.addresses[0]
				if (!address) {
					return yield* Effect.fail(new Error('OAuth wallet creation failed - no address returned'))
				}

				return {
					subOrgId,
					walletId: wallet.walletId,
					accountId: wallet.walletId,
					address,
				}
			})

		const createSubOrgWithPasskey = (
			userName: string,
			telegramUserId: string | number,
			attestation: {
				credentialId: string
				attestationObject: string
				clientDataJson: string
				transports?: string[]
			},
			challenge: string,
		) =>
			Effect.gen(function* () {
				if (!env.TURNKEY_API_PUBLIC_KEY || !env.TURNKEY_API_PRIVATE_KEY || !env.TURNKEY_ORGANIZATION_ID) {
					return yield* Effect.fail(new Error('Turnkey credentials not configured'))
				}

				const createSubOrgResult = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().createSubOrganization({
							organizationId: env.TURNKEY_ORGANIZATION_ID!,
							subOrganizationName: `suwappu-${telegramUserId}-passkey`,
							rootUsers: [{
								userName,
								apiKeys: [
									{
										apiKeyName: `server-key-${telegramUserId}`,
										publicKey: env.TURNKEY_API_PUBLIC_KEY!,
										curveType: 'API_KEY_CURVE_P256' as const,
									},
								],
								authenticators: [{
									authenticatorName: 'passkey',
									challenge,
									attestation: {
										credentialId: attestation.credentialId,
										clientDataJson: attestation.clientDataJson,
										attestationObject: attestation.attestationObject,
										transports: (attestation.transports ?? []) as Array<
										'AUTHENTICATOR_TRANSPORT_BLE' |
										'AUTHENTICATOR_TRANSPORT_INTERNAL' |
										'AUTHENTICATOR_TRANSPORT_NFC' |
										'AUTHENTICATOR_TRANSPORT_USB' |
										'AUTHENTICATOR_TRANSPORT_HYBRID'
									>,
									},
								}],
								oauthProviders: [],
							}],
							rootQuorumThreshold: 1,
							wallet: {
								walletName: `wallet-${telegramUserId}`,
								accounts: [
									{
										curve: 'CURVE_SECP256K1',
										pathFormat: 'PATH_FORMAT_BIP32',
										path: "m/44'/60'/0'/0/0",
										addressFormat: 'ADDRESS_FORMAT_ETHEREUM',
									},
								],
							},
						})
						return response
					},
					catch: (err) => new Error(`Failed to create passkey sub-org: ${err}`),
				})

				const subOrgId = createSubOrgResult.subOrganizationId
				const wallet = createSubOrgResult.wallet

				if (!wallet || !wallet.walletId || !wallet.addresses || wallet.addresses.length === 0) {
					return yield* Effect.fail(new Error('Passkey wallet creation failed - no wallet returned'))
				}

				const address = wallet.addresses[0]
				if (!address) {
					return yield* Effect.fail(new Error('Passkey wallet creation failed - no address returned'))
				}

				return {
					subOrgId,
					walletId: wallet.walletId,
					accountId: wallet.walletId,
					address,
				}
			})

		const createWalletInSubOrg = (subOrgId: string, chainType: 'evm' | 'solana') =>
			Effect.gen(function* () {
				const isEvm = chainType === 'evm'

				const result = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().createWallet({
							organizationId: subOrgId,
							walletName: `wallet-${Date.now()}-${chainType}`,
							accounts: [
								isEvm
									? {
										curve: 'CURVE_SECP256K1',
										pathFormat: 'PATH_FORMAT_BIP32',
										path: "m/44'/60'/0'/0/0",
										addressFormat: 'ADDRESS_FORMAT_ETHEREUM',
									}
									: {
										curve: 'CURVE_ED25519',
										pathFormat: 'PATH_FORMAT_BIP32',
										path: "m/44'/501'/0'/0'",
										addressFormat: 'ADDRESS_FORMAT_SOLANA',
									},
							],
						})
						return response
					},
					catch: (err) => new Error(`Failed to create wallet in sub-org: ${err}`),
				})

				if (!result.walletId || !result.addresses || result.addresses.length === 0) {
					return yield* Effect.fail(new Error('Wallet creation failed - no wallet returned'))
				}

				const address = result.addresses[0]
				if (!address) {
					return yield* Effect.fail(new Error('Wallet creation failed - no address returned'))
				}

				return {
					subOrgId,
					walletId: result.walletId,
					accountId: result.walletId,
					address,
				}
			})

		const signTransactionForAgent = (
			subOrgId: string,
			unsignedTransaction: string,
			signWith: string,
			chainType: 'evm' | 'solana'
		) =>
			Effect.gen(function* () {
				const transactionType = chainType === 'solana'
					? 'TRANSACTION_TYPE_SOLANA'
					: 'TRANSACTION_TYPE_ETHEREUM'

				const signResult = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().signTransaction({
							organizationId: subOrgId,
							signWith,
							unsignedTransaction,
							type: transactionType,
						})
						return response
					},
					catch: (err) => new Error(`Failed to sign transaction: ${err}`),
				})

				return signResult.signedTransaction
			})

		const createManagedCustodyWallet = (label: string, chainType: 'evm' | 'solana') =>
			Effect.gen(function* () {
				if (!env.TURNKEY_API_PUBLIC_KEY || !env.TURNKEY_API_PRIVATE_KEY || !env.TURNKEY_ORGANIZATION_ID) {
					return yield* Effect.fail(new Error('Turnkey credentials not configured'))
				}

				const isEvm = chainType === 'evm'
				const subOrgName = `${label}-${chainType}`

				const createSubOrgResult = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().createSubOrganization({
							organizationId: env.TURNKEY_ORGANIZATION_ID!,
							subOrganizationName: subOrgName,
							rootUsers: [
								{
									userName: label,
									apiKeys: [
										{
											apiKeyName: `${label}-key`,
											publicKey: env.TURNKEY_API_PUBLIC_KEY!,
											curveType: 'API_KEY_CURVE_P256' as const,
										},
									],
									authenticators: [],
									oauthProviders: [],
								},
							],
							rootQuorumThreshold: 1,
							wallet: {
								walletName: `${label}-wallet`,
								accounts: [
									isEvm
										? {
											curve: 'CURVE_SECP256K1',
											pathFormat: 'PATH_FORMAT_BIP32',
											path: "m/44'/60'/0'/0/0",
											addressFormat: 'ADDRESS_FORMAT_ETHEREUM',
										}
										: {
											curve: 'CURVE_ED25519',
											pathFormat: 'PATH_FORMAT_BIP32',
											path: "m/44'/501'/0'/0'",
											addressFormat: 'ADDRESS_FORMAT_SOLANA',
										},
								],
							},
						})
						return response
					},
					catch: (err) => new Error(`Failed to create agent wallet: ${err}`),
				})

				const subOrgId = createSubOrgResult.subOrganizationId
				const wallet = createSubOrgResult.wallet

				if (!wallet || !wallet.walletId || !wallet.addresses || wallet.addresses.length === 0) {
					return yield* Effect.fail(new Error('Agent wallet creation failed - no wallet returned'))
				}

				const address = wallet.addresses[0]
				if (!address) {
					return yield* Effect.fail(new Error('Agent wallet creation failed - no address returned'))
				}

				return {
					subOrgId,
					walletId: wallet.walletId,
					accountId: wallet.walletId,
					address,
				}
			})

		const createAgentWallet = (agentId: number, chainType: 'evm' | 'solana') =>
			createManagedCustodyWallet(`agent-${agentId}`, chainType)

		// A pass is remembered per process, to keep signing at one Turnkey call. Nothing
		// here renames a sub-org or removes an account, but Turnkey allows both, so a
		// change made there is only seen after a restart. Failures are not remembered.
		const verifiedAgentWallets = new Set<string>()
		const verifyAgentWallet = (
			agentId: number,
			subOrgId: string,
			address: string,
			chainType: 'evm' | 'solana',
		) =>
			Effect.gen(function* () {
				const key = `${agentId}:${chainType}:${subOrgId}:${address}`
				if (verifiedAgentWallets.has(key)) return

				const [whoami, { accounts }] = yield* Effect.tryPromise({
					try: () =>
						Promise.all([
							turnkeyClient.apiClient().getWhoami({ organizationId: subOrgId }),
							turnkeyClient.apiClient().getWalletAccounts({ organizationId: subOrgId }),
						]),
					catch: (err) => new WalletCheckUnavailableError(err),
				})
				// The name createManagedCustodyWallet gives an agent's sub-org. A wallet made
				// any other way is refused, including one made directly in the parent org, as
				// commit 636dd185 (2026-03-31, replaced the same night) did.
				const ownedByAgent =
					whoami.organizationId === subOrgId && whoami.organizationName === `agent-${agentId}-${chainType}`
				const holdsAddress = accounts.some((a) =>
					chainType === 'evm' ? a.address.toLowerCase() === address.toLowerCase() : a.address === address,
				)
				if (!ownedByAgent || !holdsAddress) {
					logger.error(
						{ event: 'agent_wallet_mismatch', agentId, chainType, ownedByAgent, holdsAddress },
						'[turnkey] agent metadata names a wallet that is not this agent\'s; refusing',
					)
					return yield* Effect.fail(new Error('Managed wallet does not belong to this agent'))
				}
				if (verifiedAgentWallets.size >= 10_000) verifiedAgentWallets.clear()
				verifiedAgentWallets.add(key)
			})

		/** Dedicated custody wallet for a bank organisation (same Turnkey sub-org path as agents). */
		const createOrgWallet = (orgId: string, chainType: 'evm' | 'solana') =>
			createManagedCustodyWallet(`bankorg-${orgId}`, chainType)

		const createPolicy = (
			subOrgId: string,
			policyName: string,
			policyEffect: string,
			condition: string,
		) =>
			Effect.gen(function* () {
				const result = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().createPolicy({
							organizationId: subOrgId,
							policyName,
							effect: policyEffect as 'EFFECT_ALLOW' | 'EFFECT_DENY',
							condition,
							notes: `Created via Suwappu Agent API`,
						})
						return response
					},
					// Keep the original error as `cause` so callers can branch on the
					// upstream status code (TurnkeyRequestError.code, a gRPC status).
					catch: (err) => new Error(`Failed to create policy: ${err}`, { cause: err }),
				})

				return result.policyId
			})

		const listPolicies = (subOrgId: string) =>
			Effect.gen(function* () {
				const result = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().getPolicies({
							organizationId: subOrgId,
						})
						return response
					},
					catch: (err) => new Error(`Failed to list policies: ${err}`),
				})

				return (result.policies || []).map((p: any) => ({
					policyId: p.policyId,
					policyName: p.policyName,
					effect: p.effect,
					condition: p.condition,
				}))
			})

		const signRawPayload = (
			subOrgId: string,
			payload: string,
			signWith: string,
			hashFunction: 'HASH_FUNCTION_NO_OP' | 'HASH_FUNCTION_SHA256' | 'HASH_FUNCTION_KECCAK256',
			encoding: 'PAYLOAD_ENCODING_HEXADECIMAL' | 'PAYLOAD_ENCODING_TEXT_UTF8'
		) =>
			Effect.gen(function* () {
				const signResult = yield* Effect.tryPromise({
					try: async () => {
						const response = await turnkeyClient.apiClient().signRawPayload({
							organizationId: subOrgId,
							signWith,
							payload,
							encoding,
							hashFunction,
						})
						return response
					},
					catch: (err) => new Error(`Failed to sign raw payload: ${err}`),
				})

				const r = signResult.r
				const s = signResult.s
				const v = signResult.v

				// Combine into 65-byte hex signature: r (32 bytes) + s (32 bytes) + v (1 byte)
				const rHex = r.startsWith('0x') ? r.slice(2) : r
				const sHex = s.startsWith('0x') ? s.slice(2) : s
				const vInt = parseInt(v, 16) || parseInt(v, 10)
				const vHex = (vInt < 27 ? vInt + 27 : vInt).toString(16).padStart(2, '0')
				const signature = '0x' + rHex.padStart(64, '0') + sHex.padStart(64, '0') + vHex

				return { r, s, v, signature }
			})

		const deletePolicy = (subOrgId: string, policyId: string) =>
			Effect.gen(function* () {
				yield* Effect.tryPromise({
					try: async () => {
						await turnkeyClient.apiClient().deletePolicy({
							organizationId: subOrgId,
							policyId,
						})
					},
					catch: (err) => new Error(`Failed to delete policy: ${err}`),
				})

				return true
			})

		return {
			createSubOrgForTelegramUser,
			createSubOrgWithOAuth,
			createSubOrgWithPasskey,
			createWalletInSubOrg,
			signTransactionForAgent,
			signRawPayload,
			createAgentWallet,
			verifyAgentWallet,
			createOrgWallet,
			createPolicy,
			listPolicies,
			deletePolicy,
		}
	})
)
