import { Data } from 'effect'

export type BankErrorCode =
	| 'VALIDATION'
	| 'NOT_FOUND'
	| 'FORBIDDEN'
	| 'CLAIM_USERNAME_REQUIRED'
	| 'CLAIM_USERNAME_MISMATCH'
	| 'CLAIM_TELEGRAM_REQUIRED'
	| 'CLAIM_WALLET_REQUIRED'
	| 'CLAIM_WALLET_MISMATCH'
	| 'CONFLICT'
	| 'APPROVAL_CHANGED'
	| 'INSUFFICIENT_FUNDS'
	| 'LIMIT_EXCEEDED'
	| 'POLICY_BLOCKED'
	| 'ACCOUNT_STATE'
	| 'ASSET_UNSUPPORTED'
	| 'WALLET_UNAVAILABLE'
	| 'CUSTODY_WALLET_REQUIRED'
	| 'SIGNING_UNAVAILABLE'
	| 'UPSTREAM'
	| 'DB'
	| 'NOT_CONFIGURED'
	| 'LENDER_POOL_UNFUNDED'
	| 'POOL_UNFUNDED'
	| 'EXPOSURE_LIMIT'
	| 'RAMP_UNAVAILABLE'
	| 'RECEIVABLES_UNAVAILABLE'
	| 'PROVIDER_NOT_CONFIGURED'
	| 'PROVIDER_DOCS_REQUIRED'
	| 'RAIL_NO_PROVIDER'
	| 'ISSUER_NOT_CONFIGURED'
	| 'INSUFFICIENT_AVAILABLE'
	| 'LOCK_BUSY'
	| 'RATE_LIMITED'
	| 'SOURCE_UNAVAILABLE'
	| 'WALLET_SESSION_REQUIRED'
	| 'RECIPIENT_REFUSED'
	| 'CHAIN_UNAVAILABLE'
	| 'CUSTODY_UNAVAILABLE'
	| 'ACCOUNT_OPENING_IN_PROGRESS'
	| 'TX_NOT_FROM_WALLET'
	| 'TX_NOT_A_TRANSFER'

const STATUS: Record<BankErrorCode, number> = {
	VALIDATION: 400,
	NOT_FOUND: 404,
	FORBIDDEN: 403,
	CLAIM_USERNAME_REQUIRED: 403,
	CLAIM_USERNAME_MISMATCH: 403,
	CLAIM_TELEGRAM_REQUIRED: 403,
	CLAIM_WALLET_REQUIRED: 403,
	CLAIM_WALLET_MISMATCH: 403,
	CONFLICT: 409,
	APPROVAL_CHANGED: 409, // web approval was bound to a recipient that no longer resolves the same way; the approval stays consumed, start again
	INSUFFICIENT_FUNDS: 422,
	LIMIT_EXCEEDED: 422,
	POLICY_BLOCKED: 403,
	ACCOUNT_STATE: 409,
	ASSET_UNSUPPORTED: 400,
	WALLET_UNAVAILABLE: 409,
	CUSTODY_WALLET_REQUIRED: 409, // wallet-only user (no Telegram id) with no Suwappu custody wallet yet (WP-W3 creates it on opt-in)
	SIGNING_UNAVAILABLE: 503,
	UPSTREAM: 502,
	DB: 500,
	NOT_CONFIGURED: 503,
	LENDER_POOL_UNFUNDED: 503,
	POOL_UNFUNDED: 503,
	EXPOSURE_LIMIT: 422,
	RAMP_UNAVAILABLE: 503,
	RECEIVABLES_UNAVAILABLE: 503,
	PROVIDER_NOT_CONFIGURED: 503,
	PROVIDER_DOCS_REQUIRED: 422,
	RAIL_NO_PROVIDER: 422,
	ISSUER_NOT_CONFIGURED: 503,
	INSUFFICIENT_AVAILABLE: 422,
	SOURCE_UNAVAILABLE: 503, // retryable: a read source failed; the same request can be retried (never skipped silently)
	WALLET_SESSION_REQUIRED: 403, // /wallet/* is for wallet sign-ins only
	RECIPIENT_REFUSED: 400, // zero address / token contract as a transfer recipient
	CHAIN_UNAVAILABLE: 503,
	ACCOUNT_OPENING_IN_PROGRESS: 409, // another account-opening request for this user holds the custody lock
	CUSTODY_UNAVAILABLE: 503, // custody provider (Turnkey) not reachable / not configured
	TX_NOT_FROM_WALLET: 409,
	TX_NOT_A_TRANSFER: 409,
	RATE_LIMITED: 429, // per-owner read-endpoint limiter; retry after the window
	LOCK_BUSY: 503, // retryable (Retry-After set by routes/bank.ts): a per-wallet lock could not be acquired in time; retry with the SAME idempotency key
}

/** Typed bank failure. `missing` names the exact external input when code is NOT_CONFIGURED. */
export class BankError extends Data.TaggedError('BankError')<{
	readonly code: BankErrorCode
	readonly message: string
	readonly missing?: string
	/** Stable machine-readable refusal reason (e.g. credit/receivables refusals); clients match on this, not on `message`. */
	readonly reason?: string
	readonly cause?: unknown
	/** Set on DB failures: the server-side log line carries the detail; clients only ever see this id. */
	readonly correlationId?: string
}> {
	get status(): number {
		return STATUS[this.code]
	}
}

export const bankErr = (code: BankErrorCode, message: string, extra?: { missing?: string; reason?: string; cause?: unknown; correlationId?: string }) =>
	new BankError({ code, message, ...extra })
