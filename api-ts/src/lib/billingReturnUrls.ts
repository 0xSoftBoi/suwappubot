/**
 * Stripe checkout return URLs.
 *
 * They used to be built on the first ALLOWED_ORIGINS entry + `/premium`, which in
 * the default configuration is https://app.suwappu.bot/premium — a host with no
 * deployment, so a customer who had just paid landed on a 404. The bot flow now
 * returns to the bot itself (a t.me deep link the /start handler answers), and the
 * web flow returns to the terminal, which serves every path.
 */
const BOT_USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/
// Telegram /start payloads allow [A-Za-z0-9_-], up to 64 chars.
const safeTier = (tier: string) => (/^[a-z]{2,16}$/.test(tier) ? tier : 'plan')

export function botCheckoutReturnUrls(botUsername: string | undefined, tier: string) {
	const bot = botUsername && BOT_USERNAME_RE.test(botUsername) ? botUsername : 'suwappubot'
	return {
		successUrl: `https://t.me/${bot}?start=upgrade_${safeTier(tier)}`,
		cancelUrl: `https://t.me/${bot}?start=upgrade_cancelled`,
	}
}

export function webCheckoutReturnUrls(base: string | undefined, tier: string) {
	let origin = 'https://terminal.suwappu.bot'
	try {
		const u = new URL(base ?? '')
		if (u.protocol === 'https:') origin = u.origin
	} catch {
		// keep the default
	}
	return {
		successUrl: `${origin}/?upgrade=success&tier=${encodeURIComponent(safeTier(tier))}`,
		cancelUrl: `${origin}/?upgrade=cancelled`,
	}
}
