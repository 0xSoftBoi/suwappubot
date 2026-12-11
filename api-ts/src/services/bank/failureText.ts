/** Safe, fixed client-facing failure text. Raw executor/RPC text (may carry provider URLs/keys) stays server-side only. */
export type FeedFailureCode = 'INSUFFICIENT_FUNDS' | 'INSUFFICIENT_GAS' | 'REVERTED' | 'EXPIRED' | 'REJECTED' | 'UNKNOWN'
const FAILURE_TEXT: Record<FeedFailureCode, string> = {
	INSUFFICIENT_FUNDS: 'Not enough available funds to complete this transfer.',
	INSUFFICIENT_GAS: 'Your wallet does not hold enough of the network fee token to pay gas. Add a small amount of it to the same wallet and try again. Nothing was sent.',
	REVERTED: 'The network rejected this transaction when it ran. The transfer amount was not sent, but the network fee for the failed attempt was still spent.',
	EXPIRED: 'The transaction expired before it was confirmed. The transfer amount was not sent.',
	REJECTED: 'The transfer was declined or blocked before completing.',
	UNKNOWN: 'The transfer did not complete.',
}
/** Maps stored failure text to a stable code. The raw text is never returned. */
export const classifyFailure = (raw: unknown): { code: FeedFailureCode; message: string } => {
	const t = typeof raw === 'string' ? raw : ''
	const code: FeedFailureCode = /lacks native gas|insufficient (native )?gas|out of gas for fee/i.test(t) ? 'INSUFFICIENT_GAS'
		: /insufficient|exceeds .*balance|not enough/i.test(t) ? 'INSUFFICIENT_FUNDS'
		: /revert/i.test(t) ? (/estimat|simulat|eth_call|preflight|before broadcast|not broadcast/i.test(t) ? 'REJECTED' : 'REVERTED')
		: /expired|never reached|blockhash|timed? ?out/i.test(t) ? 'EXPIRED'
		: /reject|declin|block|denied|policy|replaced|dropped|authorization/i.test(t) ? 'REJECTED'
		: 'UNKNOWN'
	return { code, message: FAILURE_TEXT[code] }
}
