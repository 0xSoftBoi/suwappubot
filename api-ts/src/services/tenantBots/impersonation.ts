/**
 * Impersonation guardrails for tenant bots.
 *
 * Why this file exists, plainly: the product lets anyone stand up an
 * official-looking Telegram bot under a name of their choosing in about two
 * minutes. That is the same primitive currently being abused at scale — the
 * "Safeguard" verification bot is a live malware campaign that works precisely
 * because it imitates the verification bots crypto communities are trained to
 * trust, then asks victims to paste code that steals their session and wallet.
 *
 * We cannot stop someone writing that bot. We can decline to be the place they
 * host it, and we can refuse to hand them our infrastructure and our uptime.
 *
 * The design is deliberately conservative in one direction only:
 *
 * - **Blocking is narrow.** Only names that claim to BE a protected identity or
 *   a security/verification function are refused, because those are the ones
 *   that convert a name into a credential in a victim's mind. "Pepe Burn Bot"
 *   is fine. "USDC Verification" is not.
 * - **Refusals explain themselves.** A team hitting this by accident (a project
 *   genuinely called Guardian, say) gets told what triggered and what to change,
 *   rather than a generic 400. A guardrail people cannot understand becomes a
 *   guardrail people route around.
 * - **This is not a trademark system.** We are not adjudicating who owns a name.
 *   We are refusing the specific naming patterns that make a scam work.
 */

import { COMMON_TOKENS, SOLANA_TOKENS } from '../../config/tokenRegistry'

/** Names that assert a security/verification/support function.
 *
 * This is the pattern that does the damage. A bot called "Verify" is granted
 * authority by its name alone, and the whole attack is getting the victim to
 * follow instructions from something that sounds official. There is no
 * legitimate reason for a *community token bot* to be called this, so the
 * false-positive cost is low and the abuse it prevents is the exact live one. */
const AUTHORITY_TERMS = [
	'safeguard',
	'verify',
	'verification',
	'verifier',
	'verified',
	'authenticate',
	'authentication',
	'authenticator',
	'validate',
	'validation',
	'validator', // in this position: "OFFICIAL VALIDATOR", not a staking validator
	'official',
	'security',
	'antibot',
	'anti-bot',
	'guardian',
	'moderator',
	'admin',
	'administrator',
	'support',
	'helpdesk',
	'help center',
	'help centre',
	'customer service',
	'wallet connect',
	'walletconnect',
	'restore',
	'recovery',
	'migration',
	'claim', // portal, center, page, airdrop: every one of them ends at a drainer
	'kyc',
]

/** Identities a tenant bot must not present itself as.
 *
 * Impersonating any of these turns the bot into a phishing surface with our
 * uptime behind it. Includes us: a tenant bot calling itself "Suwappu Support"
 * would borrow trust we did not extend. */
const PROTECTED_IDENTITIES = [
	// Us.
	'suwappu',
	// Telegram itself — the highest-authority name in the room.
	'telegram',
	'tg support',
	// Major venues and issuers, the usual phishing targets.
	'binance',
	'coinbase',
	'kraken',
	'okx',
	'bybit',
	'bitget',
	'metamask',
	'phantom',
	'trust wallet',
	'ledger',
	'trezor',
	'solflare',
	'rabby wallet',
	'uniswap',
	'pancakeswap',
	'sushiswap',
	'raydium',
	'jupiter',
	'aave',
	'chainlink',
	'eigenlayer',
	'hyperliquid',
	'tether',
	'usdt',
	'usdc',
	'circle',
	'opensea',
	'blur',
	'etherscan',
	'basescan',
	'solscan',
	'dexscreener',
	'coingecko',
	'coinmarketcap',
	'kucoin',
	'robinhood',
	'paypal',
	'revolut',
]

/** Identities too short to look for inside other words ("Solid Octopus" holds "lido"). */
const PROTECTED_WORDS = ['lido', '1inch']

/** Tickers everyone knows that the token registry has no address for, so no bot may use them. */
const MAJOR_SYMBOLS = ['BTC', 'SOL', 'XRP', 'STETH', 'WSTETH', 'CBBTC', 'UNI', 'LINK', 'AAVE', 'USDS', 'PYUSD', 'EURC']

/** Small capitals are letters of their own in Unicode, so NFKD leaves them alone. */
const SMALL_CAPS: Record<string, string> = {
	ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ꜰ: 'f', ɢ: 'g', ʜ: 'h', ɪ: 'i', ᴊ: 'j', ᴋ: 'k', ʟ: 'l', ᴍ: 'm',
	ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ʀ: 'r', ꜱ: 's', ᴛ: 't', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ʏ: 'y', ᴢ: 'z',
}

export type ImpersonationReason =
	| 'protected_identity'
	| 'authority_role'
	| 'unicode_spoofing'
	| 'empty'

export interface ImpersonationVerdict {
	allowed: boolean
	reason?: ImpersonationReason
	/** What the operator should be told. Written to be actionable. */
	message?: string
	/** The specific term that triggered it, for the audit log. */
	matched?: string
}

/**
 * Fold the confusable tricks a name can hide behind before matching.
 *
 * `Ѕafeguard` with a Cyrillic Ѕ, `Safe­guard` with a soft hyphen, and
 * `S a f e g u a r d` all read as the same word to a human being deciding
 * whether to trust a bot, so they have to read as the same word here. Matching
 * the raw string would let every one of them through.
 */
export function normalizeName(input: string): string {
	return (
		input
			.normalize('NFKD')
			// Strip combining marks left by the decomposition.
			.replace(/[̀-ͯ]/g, '')
			.toLowerCase()
			.replace(/[ʀ-ʟɢɪɴᴀ-ᴢꜰꜱ]/g, (ch) => SMALL_CAPS[ch] ?? ch)
			// Homoglyphs: Cyrillic and Greek letters that render as Latin ones.
			.replace(/[аӑ]/g, 'a')
			.replace(/[еёє]/g, 'e')
			.replace(/[оө]/g, 'o')
			.replace(/[рρ]/g, 'p')
			.replace(/[сϲ]/g, 'c')
			.replace(/[ѕ]/g, 's')
			.replace(/[іїi]/g, 'i')
			.replace(/[ху]/g, 'x')
			.replace(/[кκ]/g, 'k')
			.replace(/[мμ]/g, 'm')
			.replace(/[тτ]/g, 't')
			.replace(/[νv]/g, 'v')
			// Leetspeak, which is how most casual evasion is spelled.
			.replace(/0/g, 'o')
			.replace(/1/g, 'l')
			.replace(/3/g, 'e')
			.replace(/4/g, 'a')
			.replace(/5/g, 's')
			.replace(/7/g, 't')
			.replace(/8/g, 'b')
			.replace(/9/g, 'g')
			.replace(/\$/g, 's')
			.replace(/(?<=[a-z])[!|](?=[a-z])/g, 'i')
			.replace(/(?<=[a-z])@/g, 'a')
			// Zero-width and formatting characters used to split words invisibly.
			.replace(/[​-‏⁠﻿­]/g, '')
			// Everything that is not a letter or digit becomes a single space, so
			// "S-a-f-e_g u a r d" collapses toward the word it is imitating.
			.replace(/[^a-z0-9]+/g, ' ')
			.trim()
	)
}

/** The de-spaced form, which catches letter-by-letter spacing evasion. */
function squashed(normalized: string): string {
	return normalized.replace(/\s+/g, '')
}

/** What two names are compared by: no spaces, and i, l and 1 are one letter ("B1nance"). */
const fold = (raw: string): string => squashed(normalizeName(raw)).replace(/i/g, 'l')

/** The separate words of a name or @handle, folded, without a "bot"-like ending. */
const foldedWords = (raw: string): string[] =>
	normalizeName(raw.replace(/([a-z])([A-Z])/g, '$1 $2'))
		.split(' ')
		.map((word) => fold(word).replace(/(?<=.)(bot|app|fl|flnance|dao)$/, ''))

/** True if a name is dominated by characters from a non-Latin script while
 *  still reading as Latin — a strong signal of deliberate spoofing rather than
 *  a genuinely non-English project name. */
function looksLikeScriptSpoof(raw: string): boolean {
	const latin = (raw.match(/[a-zA-Z]/g) ?? []).length
	const confusable = (raw.match(/[Ѐ-ӿͰ-Ͽ]/g) ?? []).length
	// Mixed scripts inside one name, with Latin dominant, is the spoof shape. A
	// wholly Cyrillic or Greek name is just a name in that language.
	return confusable > 0 && latin > 0 && confusable <= latin
}

/**
 * Decide whether a tenant may present a bot under this name.
 *
 * Checks the display name and, when given, the Telegram @handle — the handle is
 * what a victim actually sees in a forwarded message, so a clean display name
 * over a `@usdc_verify_bot` handle must still be refused.
 */
export function checkImpersonation(
	name: string,
	telegramUsername?: string | null,
): ImpersonationVerdict {
	const candidates = [name, telegramUsername ?? ''].filter((s) => s.trim().length > 0)
	if (candidates.length === 0) {
		return { allowed: false, reason: 'empty', message: 'A name is required.' }
	}

	for (const raw of candidates) {
		if (looksLikeScriptSpoof(raw)) {
			return {
				allowed: false,
				reason: 'unicode_spoofing',
				matched: raw,
				message:
					'That name mixes look-alike characters from another alphabet, which is how ' +
					'impersonation bots disguise themselves. Please use plain characters.',
			}
		}

		const flat = fold(raw)
		const words = foldedWords(raw)

		for (const identity of [...PROTECTED_IDENTITIES, ...PROTECTED_WORDS]) {
			const target = fold(identity)
			if (PROTECTED_WORDS.includes(identity) ? words.includes(target) : flat.includes(target)) {
				return {
					allowed: false,
					reason: 'protected_identity',
					matched: identity,
					message:
						`This bot can't be named after "${identity}". Bots that borrow a known ` +
						`name are the main way holders get phished, so we don't host them. ` +
						`Name it after your own project instead.`,
				}
			}
		}

		for (const term of AUTHORITY_TERMS) {
			if (flat.replaceAll(fold('unofficial'), '').includes(fold(term))) {
				return {
					allowed: false,
					reason: 'authority_role',
					matched: term,
					message:
						`"${term}" isn't available in a bot name. Bots that sound like security, ` +
						`verification or support are being actively used to steal wallets, so we ` +
						`don't host them — and a community bot named this way gets reported. ` +
						`Try a name built on your token or project instead.`,
				}
			}
		}
	}

	return { allowed: true }
}

/** Chain names as DexScreener and the dashboard spell them. */
const EVM_CHAIN_IDS: Record<string, number> = {
	ethereum: 1,
	optimism: 10,
	bsc: 56,
	polygon: 137,
	arbitrum: 42161,
	base: 8453,
	avalanche: 43114,
}

/** The addresses we know a well-known symbol by, on one chain or (chain null) on any. */
function canonicalAddresses(symbol: string, chain: string | null): string[] {
	const target = fold(symbol)
	const found: string[] = []
	for (const [id, tokens] of Object.entries(COMMON_TOKENS)) {
		if (chain && EVM_CHAIN_IDS[chain] !== Number(id)) continue
		// EVM addresses are case-insensitive, Solana ones are not.
		for (const [s, address] of Object.entries(tokens)) if (fold(s) === target) found.push(address.toLowerCase())
	}
	if (!chain || chain === 'solana') {
		for (const [s, token] of Object.entries(SOLANA_TOKENS)) if (fold(s) === target) found.push(token.address)
	}
	return found
}

/**
 * Decide whether a bot may put this symbol on its price posts and buy button.
 *
 * Anyone can deploy a token called USDC, so a symbol people already trust is
 * allowed only for the address we know it by. The symbol DexScreener reports is
 * no help: it is whatever the token's deployer typed.
 */
export function checkTokenSymbol(
	symbol: string,
	chain: string | null,
	address: string | null,
): ImpersonationVerdict {
	const ticker = symbol.replace(/^\s*\$/, '')
	const known = (s: string) =>
		canonicalAddresses(s, null).length > 0 || MAJOR_SYMBOLS.some((major) => fold(major) === fold(s))
	// The whole of it, or any word of it: "WETH" and "WETH token" read the same in a chat.
	const wellKnown = [ticker, ...normalizeName(ticker).split(' ')].some(known)
	if (!wellKnown && checkImpersonation(ticker).allowed) return { allowed: true }
	const given = address?.startsWith('0x') ? address.toLowerCase() : address
	if (given && canonicalAddresses(ticker, chain).includes(given)) return { allowed: true }
	return {
		allowed: false,
		reason: 'protected_identity',
		matched: symbol,
		message:
			`"${symbol}" is a symbol people already trust, and the token address you gave is not one we ` +
			`know it by. Use your own token's symbol, or leave it empty.`,
	}
}

/**
 * Text a tenant bot may not send, regardless of its name.
 *
 * The name is only half the attack; the payload is an instruction to run code
 * or hand over a seed phrase. Branding fields are operator-supplied and get
 * broadcast to a whole community by us, so they are checked too.
 */
const SCAM_PAYLOAD_PATTERNS: [RegExp, string][] = [
	[/seed\s*phrase|recovery\s*phrase|mnemonic|private\s*key/i, 'asks for wallet secrets'],
	[/\b(powershell|cmd\.exe|iex\s*\(|curl\s+[^\s]+\s*\|\s*(ba)?sh)\b/i, 'asks the reader to run code'],
	[/win\s*\+\s*r|press\s+windows\s*\+\s*r/i, 'walks the reader through the Windows Run dialog'],
	[/verify\s+your\s+(wallet|identity|account)/i, 'imitates a verification flow'],
	[/connect\s+your\s+wallet\s+to\s+(claim|verify|restore)/i, 'imitates a wallet-drainer prompt'],
]

/** Screen operator-authored copy before we broadcast it for them. */
export function checkBroadcastCopy(text: string): ImpersonationVerdict {
	for (const [pattern, why] of SCAM_PAYLOAD_PATTERNS) {
		if (pattern.test(text)) {
			return {
				allowed: false,
				reason: 'authority_role',
				matched: pattern.source,
				message: `We can't send that — the wording ${why}, which is the shape of a wallet-drainer message.`,
			}
		}
	}
	return { allowed: true }
}
