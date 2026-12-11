/**
 * MONEY-PATH: shared quote safety gates for server-side signing.
 *
 * SwapService.getQuote defaults `toAddress` to `fromAddress`, and Li.Fi bakes
 * that receiver into the quote calldata (`_rawQuote.action.toAddress`). A
 * quote built for any address other than the signing wallet (e.g. the
 * quote-only placeholder) must never be signed. Kept dependency-free so it is
 * unit-testable and importable from both routes/publicSwap.ts and routes/swap.ts.
 */
export function assertQuoteReceiverMatchesWallet(
	quote: { _rawQuote?: { action?: { toAddress?: string } } },
	walletAddress: string,
): { ok: true } | { ok: false; reason: string } {
	const receiver = quote._rawQuote?.action?.toAddress
	if (!receiver || !walletAddress || receiver.toLowerCase() !== walletAddress.toLowerCase()) {
		return {
			ok: false,
			reason: 'Quote receiver does not match the executing wallet. Please request a new quote.',
		}
	}
	return { ok: true }
}

/**
 * Fail-closed price-movement check for a re-quote. `slippage` is a fraction
 * (0.03 = 3%). Raw integer amounts only; missing/unparseable => not ok.
 */
export function assertRequoteWithinSlippage(
	cachedToAmount: string | undefined,
	freshToAmount: string | undefined,
	slippage: number | undefined,
): { ok: true } | { ok: false; reason: string } {
	const fail = (reason: string) => ({ ok: false as const, reason })
	if (!cachedToAmount || !freshToAmount || !/^\d+$/.test(cachedToAmount) || !/^\d+$/.test(freshToAmount)) {
		return fail('Could not compare quote output amounts. Price check failed, request a new quote.')
	}
	if (typeof slippage !== 'number' || !Number.isFinite(slippage) || slippage < 0 || slippage > 1) {
		return fail('Invalid quote slippage. Request a new quote.')
	}
	const bps = BigInt(Math.round(slippage * 10000))
	const floor = (BigInt(cachedToAmount) * (10000n - bps)) / 10000n
	if (BigInt(freshToAmount) < floor) {
		return fail('Price moved beyond your slippage tolerance since the quote. Please request a new quote.')
	}
	return { ok: true }
}
