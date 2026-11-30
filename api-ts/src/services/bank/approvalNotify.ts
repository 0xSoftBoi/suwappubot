/**
 * Telegram notification for a pending web approval (WP-B). Bot API sendMessage straight from api-ts: no notifier/outbox existed here.
 * Never throws; a failure only means the web UI shows an "Open Telegram" link instead.
 */
import { eq } from 'drizzle-orm'
import { Either } from 'effect'
import { EnvService } from '../../config/EnvService'
import { users } from '../../db/schema'
import { logger } from '../../lib/logger'
import { runEffectEither } from '../../runtime'
import { type ApprovalSummary, notificationText } from './approvalSummary'
import { getDb } from './webApprovals'

export async function deepLinkFor(kind: 'approve' | 'weblogin', id: string): Promise<string> {
	const env = await runEffectEither(EnvService)
	const bot = Either.isRight(env) ? env.right.TELEGRAM_BOT_USERNAME : 'suwappubot'
	return `https://t.me/${bot}?start=${kind}_${id}`
}

export async function notifyApproval(userId: number, approvalId: string, summary: ApprovalSummary): Promise<boolean> {
	try {
		const env = await runEffectEither(EnvService)
		if (Either.isLeft(env) || !env.right.TELEGRAM_BOT_TOKEN) return false
		const db = await getDb()
		const [u] = await db.select({ tg: users.telegramId }).from(users).where(eq(users.id, userId)).limit(1)
		if (!u?.tg) return false
		const res = await fetch(`https://api.telegram.org/bot${env.right.TELEGRAM_BOT_TOKEN}/sendMessage`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			signal: AbortSignal.timeout(5000),
			body: JSON.stringify({
				chat_id: u.tg,
				text: notificationText(summary),
				reply_markup: { inline_keyboard: [[{ text: 'Review and approve', url: await deepLinkFor('approve', approvalId) }]] },
			}),
		})
		if (!res.ok) {
			logger.warn({ status: res.status }, '[bank] approval notification rejected by Telegram')
			return false
		}
		return true
	} catch (e) {
		logger.warn({ err: String(e).replace(/bot\d+:[\w-]+/g, 'bot<redacted>') }, '[bank] approval notification failed')
		return false
	}
}

/** After a successful browser sign-in. Never throws. */
export async function notifyWebSignIn(userId: number, browser: string, ipMasked: string): Promise<boolean> {
	try {
		const env = await runEffectEither(EnvService)
		if (Either.isLeft(env) || !env.right.TELEGRAM_BOT_TOKEN) return false
		const db = await getDb()
		const [u] = await db.select({ tg: users.telegramId }).from(users).where(eq(users.id, userId)).limit(1)
		if (!u?.tg) return false
		const res = await fetch(`https://api.telegram.org/bot${env.right.TELEGRAM_BOT_TOKEN}/sendMessage`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			signal: AbortSignal.timeout(5000),
			body: JSON.stringify({ chat_id: u.tg, text: `A browser just signed in to your Suwappu Bank (${browser}, ${ipMasked}). If this wasn't you, open Settings → Signed-in browsers and sign it out.` }),
		})
		if (!res.ok) logger.warn({ status: res.status }, '[bank] sign-in notification rejected by Telegram')
		return res.ok
	} catch (e) {
		logger.warn({ err: String(e).replace(/bot\d+:[\w-]+/g, 'bot<redacted>') }, '[bank] sign-in notification failed')
		return false
	}
}
