/** The scheduled price post of a hosted bot: measured facts, no predictions. */
import type { TenantBotBranding } from '../../db'

const DEXSCREENER_TOKENS = 'https://api.dexscreener.com/latest/dex/tokens'

export interface TokenFacts {
	priceUsd: number
	change24hPct: number | null
	volume24hUsd: number | null
	liquidityUsd: number | null
}

interface DexPair {
	chainId?: string
	baseToken?: { address?: string }
	priceUsd?: string
	priceChange?: { h24?: number }
	volume?: { h24?: number }
	liquidity?: { usd?: number }
}

/** Facts from the deepest pool where this token is the one being priced. Null when there is none. */
export async function fetchTokenFacts(
	chain: string | null,
	address: string,
): Promise<TokenFacts | null> {
	try {
		const res = await fetch(`${DEXSCREENER_TOKENS}/${encodeURIComponent(address)}`, {
			signal: AbortSignal.timeout(10_000),
		})
		if (!res.ok) return null
		const { pairs } = (await res.json()) as { pairs?: DexPair[] | null }
		const best = (pairs ?? [])
			.filter(
				(p) =>
					p.baseToken?.address?.toLowerCase() === address.toLowerCase() &&
					(!chain || p.chainId === chain) &&
					Number(p.priceUsd) > 0,
			)
			.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0]
		if (!best) return null
		return {
			priceUsd: Number(best.priceUsd),
			change24hPct: best.priceChange?.h24 ?? null,
			volume24hUsd: best.volume?.h24 ?? null,
			liquidityUsd: best.liquidity?.usd ?? null,
		}
	} catch {
		return null
	}
}

export function formatUsd(value: number): string {
	if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`
	if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`
	if (value >= 1) return `$${value.toFixed(2)}`
	// Small prices keep four significant digits, so a sub-cent token never reads as $0.
	const decimals = value > 0 ? Math.min(18, 3 - Math.floor(Math.log10(value))) : 2
	return `$${value.toFixed(decimals)}`
}

/**
 * Plain text on purpose: token symbols and branding can contain Markdown characters.
 * `symbol` is the screened one from the bot's settings, never DexScreener's, which is
 * whatever the token's deployer typed.
 */
export function formatPricePost(
	facts: TokenFacts,
	symbol: string | null,
	branding: TenantBotBranding,
): string {
	const lines = [
		[branding.mark, symbol ?? 'Token'].filter(Boolean).join(' '),
		'',
		`Price: ${formatUsd(facts.priceUsd)}`,
	]
	if (facts.change24hPct !== null) {
		lines.push(`24h: ${facts.change24hPct > 0 ? '+' : ''}${facts.change24hPct}%`)
	}
	if (facts.volume24hUsd !== null) lines.push(`24h volume: ${formatUsd(facts.volume24hUsd)}`)
	if (facts.liquidityUsd !== null) lines.push(`Liquidity: ${formatUsd(facts.liquidityUsd)}`)
	if (branding.footer) lines.push('', branding.footer)
	return lines.join('\n')
}
