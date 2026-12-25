/**
 * TenantBotService: the lifecycle of a hosted white-label bot.
 *
 * A raw BotFather token enters only through `attachToken`, which checks it with
 * Telegram's `getMe` before anything is stored. It is then encrypted at rest;
 * no org-facing route returns it. bot/services/tenant_bot_runtime.py decrypts
 * the same ciphertext to answer messages.
 */
import crypto from 'crypto'
import { and, desc, eq, lte } from 'drizzle-orm'
import { Context, Effect, Layer } from 'effect'
import { EnvService } from '../config/EnvService'
import {
	type DrizzleService,
	requireDb,
	type TenantBot,
	type TenantBotAutomation,
	type TenantBotBranding,
	type TenantBotSkill,
	tenantBotAutomations,
	tenantBotRuns,
	tenantBots,
} from '../db'
import { DatabaseError, ExternalServiceError, NotFoundError, ValidationError } from '../errors'
import { logger } from '../lib/logger'
import { nextRunAfter } from './tenantBots/cron'
import { checkImpersonation } from './tenantBots/impersonation'
import { fetchTokenFacts, formatPricePost } from './tenantBots/pricePost'
import { redactBotToken } from './tenantBots/redact'

const TELEGRAM_API = 'https://api.telegram.org'
const AUTH_TAG_LENGTH = 16
const MAX_BOTS_PER_ORG = 10
/** Telegram's default is 40 per bot; one Python process serves every tenant. */
const WEBHOOK_MAX_CONNECTIONS = 4
/** Failed posts in a row after which a schedule switches itself off. */
const MAX_POST_FAILURES = 3

const TOKEN_RE = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/

type BotError = ValidationError | NotFoundError | ExternalServiceError | DatabaseError
type BotEffect<A> = Effect.Effect<A, Error | BotError, DrizzleService>

export interface CreateBotInput {
	organizationId: string
	createdBy: number
	name: string
	brief?: string | undefined
	branding: TenantBotBranding
	skills: TenantBotSkill[]
	tokenChain: string | null
	tokenAddress: string | null
	tokenSymbol: string | null
	post?: { name: string; cron: string } | undefined
}

export type UpdateBotInput = Partial<
	Pick<
		CreateBotInput,
		'name' | 'branding' | 'skills' | 'tokenChain' | 'tokenAddress' | 'tokenSymbol'
	>
>

export interface WebhookHealth {
	healthy: boolean
	pendingUpdates: number
	summary: string
}

export interface PostResult {
	status: 'posted' | 'failed'
	reason: string | null
}

export interface TenantBotServiceInterface {
	readonly list: (orgId: string) => BotEffect<TenantBot[]>
	readonly get: (orgId: string, botId: string) => BotEffect<TenantBot>
	readonly create: (input: CreateBotInput) => BotEffect<TenantBot>
	readonly update: (orgId: string, botId: string, patch: UpdateBotInput) => BotEffect<TenantBot>
	readonly remove: (orgId: string, botId: string) => BotEffect<void>
	/** Attach a token and go live, or replace the token of a bot that has one. */
	readonly attachToken: (orgId: string, botId: string, rawToken: string) => BotEffect<TenantBot>
	readonly setPaused: (orgId: string, botId: string, paused: boolean) => BotEffect<TenantBot>
	readonly webhookHealth: (orgId: string, botId: string) => BotEffect<WebhookHealth>
	readonly listAutomations: (botId: string) => BotEffect<TenantBotAutomation[]>
	readonly updateAutomation: (
		orgId: string,
		botId: string,
		automationId: string,
		patch: { enabled: boolean; cron: string; chatId: string | null },
	) => BotEffect<TenantBotAutomation>
	/** Post everything whose next_run_at has passed. Returns how many were attempted. */
	readonly runDuePosts: (now?: Date) => BotEffect<number>
}

export class TenantBotService extends Context.Tag('TenantBotService')<
	TenantBotService,
	TenantBotServiceInterface
>() {}

/** Postgres unique_violation, wherever drizzle put the original error. */
const isUniqueViolation = (e: unknown): boolean => {
	const err = e as { code?: string; cause?: { code?: string } } | null
	return err?.code === '23505' || err?.cause?.code === '23505'
}

export const TenantBotServiceLive = Layer.effect(
	TenantBotService,
	Effect.gen(function* () {
		const env = yield* EnvService

		const query = <T>(what: string, run: () => Promise<T>) =>
			Effect.tryPromise({
				try: run,
				catch: (cause) => new DatabaseError({ message: `Could not ${what}`, cause }),
			})

		const encryptionKey = Effect.suspend(() => {
			const material = env.TENANT_BOT_ENC_KEY ?? ''
			if (material.length < 32) {
				logger.error('TENANT_BOT_ENC_KEY is missing or shorter than 32 characters')
				return Effect.fail(
					new ExternalServiceError({
						service: 'telegram',
						message: 'Connecting bots is not set up on this server.',
					}),
				)
			}
			return Effect.succeed(crypto.createHash('sha256').update(material).digest())
		})

		const encrypt = (plaintext: string, key: Buffer) => {
			const iv = crypto.randomBytes(12)
			const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
			const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
			return {
				ciphertext: Buffer.concat([body, cipher.getAuthTag()]).toString('base64'),
				nonce: iv.toString('base64'),
			}
		}

		/** The stored token, or null for a bot that never had one. */
		const readToken = (bot: TenantBot) =>
			Effect.gen(function* () {
				const { botTokenCiphertext, botTokenNonce } = bot
				if (!botTokenCiphertext || !botTokenNonce) return null
				const key = yield* encryptionKey
				return yield* Effect.try({
					try: () => {
						const raw = Buffer.from(botTokenCiphertext, 'base64')
						const split = raw.length - AUTH_TAG_LENGTH
						const decipher = crypto.createDecipheriv(
							'aes-256-gcm',
							key,
							Buffer.from(botTokenNonce, 'base64'),
						)
						decipher.setAuthTag(raw.subarray(split))
						return decipher.update(raw.subarray(0, split), undefined, 'utf8') + decipher.final('utf8')
					},
					catch: () =>
						new ExternalServiceError({
							service: 'telegram',
							message: 'The stored bot token cannot be read. Connect the bot again.',
						}),
				})
			})

		const telegram = <T>(token: string, method: string, body: unknown = {}) =>
			Effect.tryPromise({
				try: async (): Promise<T> => {
					const res = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body),
						signal: AbortSignal.timeout(10_000),
					})
					const json = (await res.json()) as { ok: boolean; result?: T; description?: string }
					if (!json.ok) throw new Error(json.description || `Telegram ${method} failed`)
					return json.result as T
				},
				// The token is in the URL, so a transport error can carry it.
				catch: (e) =>
					new ExternalServiceError({
						service: 'telegram',
						message: redactBotToken(e instanceof Error ? e.message : e),
					}),
			})

		const setWebhook = (token: string, botId: string, secret: string) =>
			Effect.gen(function* () {
				const base = env.TENANT_BOT_WEBHOOK_BASE_URL?.replace(/\/+$/, '')
				if (!base) {
					logger.error('TENANT_BOT_WEBHOOK_BASE_URL is not set')
					return yield* Effect.fail(
						new ExternalServiceError({
							service: 'telegram',
							message: 'Connecting bots is not set up on this server.',
						}),
					)
				}
				yield* telegram(token, 'setWebhook', {
					url: `${base}/telegram/tbot/${botId}`,
					secret_token: secret,
					allowed_updates: ['message'],
					drop_pending_updates: true,
					max_connections: WEBHOOK_MAX_CONNECTIONS,
				})
			})

		/**
		 * Who Telegram says this bot is, refused if it poses as someone. The display name
		 * and @handle are set in BotFather, not here, and are what members see.
		 */
		const identify = (token: string, botId: string) =>
			Effect.gen(function* () {
				const me = yield* telegram<{ id: number; first_name?: string; username?: string }>(token, 'getMe')
				const verdict = checkImpersonation(me.first_name ?? '', me.username)
				if (!verdict.allowed) {
					logger.warn(
						{ botId, name: me.first_name, username: me.username, matched: verdict.matched },
						'tenant bot: Telegram name refused',
					)
					return yield* Effect.fail(
						new ValidationError({
							message:
								`Telegram shows this bot as "${me.first_name ?? ''}" (@${me.username ?? ''}). ` +
								(verdict.message ?? 'That name is not allowed.'),
						}),
					)
				}
				return me
			})

		/** Best effort: a revoked token must not make a bot impossible to pause or delete. */
		const dropWebhook = (bot: TenantBot) =>
			readToken(bot).pipe(
				Effect.flatMap((token) => (token ? telegram(token, 'deleteWebhook') : Effect.void)),
				Effect.catchAll((e) =>
					Effect.sync(() => logger.warn({ botId: bot.id, err: e.message }, 'tenant bot: deleteWebhook failed')),
				),
			)

		const get = (orgId: string, botId: string) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				const rows = yield* query('load the bot', () =>
					db
						.select()
						.from(tenantBots)
						.where(and(eq(tenantBots.id, botId), eq(tenantBots.organizationId, orgId)))
						.limit(1),
				)
				const bot = rows[0]
				if (!bot) return yield* Effect.fail(new NotFoundError({ resource: 'bot', message: 'Bot not found' }))
				return bot
			})

		const save = (botId: string, set: Partial<typeof tenantBots.$inferInsert>) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				const rows = yield* query('save the bot', () =>
					db
						.update(tenantBots)
						.set({ ...set, updatedAt: new Date() })
						.where(eq(tenantBots.id, botId))
						.returning(),
				)
				const bot = rows[0]
				if (!bot) return yield* Effect.fail(new NotFoundError({ resource: 'bot', message: 'Bot not found' }))
				return bot
			})

		const list = (orgId: string) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				return yield* query('list bots', () =>
					db
						.select()
						.from(tenantBots)
						.where(eq(tenantBots.organizationId, orgId))
						.orderBy(desc(tenantBots.createdAt)),
				)
			})

		const create = (input: CreateBotInput) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				const existing = yield* list(input.organizationId)
				if (existing.length >= MAX_BOTS_PER_ORG) {
					return yield* Effect.fail(
						new ValidationError({
							message: `An organisation can have ${MAX_BOTS_PER_ORG} bots. Delete one first.`,
						}),
					)
				}
				const { post, ...bot } = input
				return yield* query('create the bot', () =>
					db.transaction(async (tx) => {
						const [row] = await tx.insert(tenantBots).values(bot).returning()
						if (!row) throw new Error('insert returned no row')
						if (post) {
							await tx.insert(tenantBotAutomations).values({ botId: row.id, kind: 'price_post', ...post })
						}
						return row
					}),
				)
			})

		const update = (orgId: string, botId: string, patch: UpdateBotInput) =>
			get(orgId, botId).pipe(Effect.flatMap(() => save(botId, patch)))

		const remove = (orgId: string, botId: string) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				const bot = yield* get(orgId, botId)
				yield* dropWebhook(bot)
				yield* query('delete the bot', () => db.delete(tenantBots).where(eq(tenantBots.id, botId)))
			})

		const attachToken = (orgId: string, botId: string, rawToken: string) =>
			Effect.gen(function* () {
				const bot = yield* get(orgId, botId)
				const token = rawToken.trim()
				if (!TOKEN_RE.test(token)) {
					return yield* Effect.fail(
						new ValidationError({
							message: 'That does not look like a BotFather token (expected 123456:ABC...).',
						}),
					)
				}
				const key = yield* encryptionKey
				const me = yield* identify(token, botId)
				if (bot.telegramBotId && bot.telegramBotId !== me.id) {
					return yield* Effect.fail(
						new ValidationError({
							message: 'That token belongs to a different Telegram bot. Create a new bot for it instead.',
						}),
					)
				}

				const secret = crypto.randomBytes(24).toString('hex')
				const enc = encrypt(token, key)
				// Store before setWebhook: the unique token hash is what stops one
				// Telegram bot being pulled over to a second row.
				const saved = yield* save(botId, {
					telegramBotId: me.id,
					telegramUsername: me.username ?? null,
					botTokenCiphertext: enc.ciphertext,
					botTokenNonce: enc.nonce,
					botTokenHash: crypto.createHash('sha256').update(token).digest('hex'),
					webhookSecret: secret,
					status: 'paused',
				}).pipe(
					Effect.catchTag('DatabaseError', (e) =>
						Effect.fail(
							isUniqueViolation(e.cause)
								? new ValidationError({ message: 'That token is already connected to another bot.' })
								: e,
						),
					),
				)
				yield* setWebhook(token, botId, secret)
				logger.info({ botId, username: saved.telegramUsername }, 'tenant bot connected')
				return yield* save(botId, { status: 'live', provisionedAt: new Date() })
			})

		const setPaused = (orgId: string, botId: string, paused: boolean) =>
			Effect.gen(function* () {
				const bot = yield* get(orgId, botId)
				if (!bot.botTokenCiphertext || !bot.webhookSecret) {
					return yield* Effect.fail(new ValidationError({ message: 'Connect the bot to Telegram first.' }))
				}
				if (paused) {
					// The status is what stops replies and posts, so it is saved first.
					const saved = yield* save(botId, { status: 'paused' })
					yield* dropWebhook(bot)
					return saved
				}
				const token = yield* readToken(bot)
				if (!token) {
					return yield* Effect.fail(new ValidationError({ message: 'Connect the bot to Telegram first.' }))
				}
				yield* identify(token, botId)
				yield* setWebhook(token, botId, bot.webhookSecret)
				return yield* save(botId, { status: 'live' })
			})

		const webhookHealth = (orgId: string, botId: string) =>
			Effect.gen(function* () {
				const bot = yield* get(orgId, botId)
				const token = yield* readToken(bot)
				if (!token) {
					return { healthy: false, pendingUpdates: 0, summary: 'Not connected to Telegram yet.' }
				}
				const info = yield* telegram<{
					url?: string
					pending_update_count?: number
					last_error_message?: string
				}>(token, 'getWebhookInfo')
				const pendingUpdates = info.pending_update_count ?? 0
				if (!info.url) {
					return { healthy: false, pendingUpdates, summary: 'Telegram is not sending this bot any messages.' }
				}
				// An old error with an empty queue is history; a queue is a problem now.
				if (pendingUpdates > 0 && info.last_error_message) {
					return {
						healthy: false,
						pendingUpdates,
						summary: `Telegram cannot deliver: ${info.last_error_message}`,
					}
				}
				return { healthy: pendingUpdates < 20, pendingUpdates, summary: 'Delivering normally.' }
			})

		const listAutomations = (botId: string) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				return yield* query('list scheduled posts', () =>
					db.select().from(tenantBotAutomations).where(eq(tenantBotAutomations.botId, botId)),
				)
			})

		const updateAutomation = (
			orgId: string,
			botId: string,
			automationId: string,
			patch: { enabled: boolean; cron: string; chatId: string | null },
		) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				yield* get(orgId, botId)
				const next = nextRunAfter(patch.cron, new Date())
				if (!next) {
					return yield* Effect.fail(new ValidationError({ message: 'That schedule is not valid.' }))
				}
				if (patch.enabled && !patch.chatId) {
					return yield* Effect.fail(
						new ValidationError({ message: 'Say which chat to post to before switching this on.' }),
					)
				}
				const rows = yield* query('save the scheduled post', () =>
					db
						.update(tenantBotAutomations)
						.set({
							...patch,
							nextRunAt: patch.enabled ? next : null,
							consecutiveFailures: 0,
							updatedAt: new Date(),
						})
						.where(
							and(eq(tenantBotAutomations.id, automationId), eq(tenantBotAutomations.botId, botId)),
						)
						.returning(),
				)
				const row = rows[0]
				if (!row) {
					return yield* Effect.fail(
						new NotFoundError({ resource: 'automation', message: 'Scheduled post not found' }),
					)
				}
				return row
			})

		const sendPost = (automation: TenantBotAutomation, bot: TenantBot) =>
			Effect.gen(function* () {
				const token = yield* readToken(bot)
				if (!token || !automation.chatId || !bot.tokenAddress) {
					return yield* Effect.fail(
						new ValidationError({ message: 'The bot needs a token, a chat and a project token address.' }),
					)
				}
				const { tokenChain, tokenAddress } = bot
				const facts = yield* Effect.promise(() => fetchTokenFacts(tokenChain, tokenAddress))
				if (!facts) {
					return yield* Effect.fail(
						new ExternalServiceError({ service: 'dexscreener', message: 'No market data for this token.' }),
					)
				}
				yield* telegram(token, 'sendMessage', {
					chat_id: automation.chatId,
					text: formatPricePost(facts, bot.tokenSymbol, bot.branding),
				})
			})

		const runDuePosts = (now = new Date()) =>
			Effect.gen(function* () {
				const db = yield* requireDb
				const due = yield* query('find due posts', () =>
					db
						.select({ automation: tenantBotAutomations, bot: tenantBots })
						.from(tenantBotAutomations)
						.innerJoin(tenantBots, eq(tenantBots.id, tenantBotAutomations.botId))
						.where(
							and(
								eq(tenantBotAutomations.enabled, true),
								eq(tenantBots.status, 'live'),
								lte(tenantBotAutomations.nextRunAt, now),
							),
						)
						.limit(200),
				)

				let attempted = 0
				for (const { automation, bot } of due) {
					// Moving next_run_at is the claim: of two replicas, only the one
					// that still sees the old value gets a row back.
					const claimed = yield* query('claim a post', () =>
						db
							.update(tenantBotAutomations)
							.set({ nextRunAt: nextRunAfter(automation.cron, now), lastRunAt: now })
							.where(
								and(
									eq(tenantBotAutomations.id, automation.id),
									eq(tenantBotAutomations.nextRunAt, automation.nextRunAt as Date),
								),
							)
							.returning({ id: tenantBotAutomations.id }),
					)
					if (claimed.length === 0) continue
					attempted += 1

					const failure = yield* sendPost(automation, bot).pipe(
						Effect.as(null),
						Effect.catchAll((e) => Effect.succeed(e.message ?? 'Unknown error')),
					)
					const failures = failure === null ? 0 : automation.consecutiveFailures + 1
					yield* query('record a post', async () => {
						await db.insert(tenantBotRuns).values({
							automationId: automation.id,
							botId: bot.id,
							status: failure === null ? 'posted' : 'failed',
							reason: failure,
						})
						await db
							.update(tenantBotAutomations)
							.set({
								consecutiveFailures: failures,
								...(failures >= MAX_POST_FAILURES ? { enabled: false, nextRunAt: null } : {}),
							})
							.where(eq(tenantBotAutomations.id, automation.id))
					}).pipe(
						Effect.catchAll((e) =>
							Effect.sync(() =>
								logger.error({ automationId: automation.id, err: e.message }, 'tenant bot: run not recorded'),
							),
						),
					)
				}
				return attempted
			})

		return {
			list,
			get,
			create,
			update,
			remove,
			attachToken,
			setPaused,
			webhookHealth,
			listAutomations,
			updateAutomation,
			runDuePosts,
		} satisfies TenantBotServiceInterface
	}),
)
