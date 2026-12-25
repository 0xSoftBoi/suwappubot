/**
 * `/v1/orgs/:orgId/bots`: the dashboard's API for hosted white-label bots.
 *
 * Off by default (TENANT_BOTS_ENABLED); app.ts does not mount it otherwise.
 * Auth matches enterprise.ts: flexAuth plus an org-membership check on every
 * request. Reading needs any role, changing a bot needs owner or admin.
 * Nothing here can spend money.
 */
import { and, desc, eq } from 'drizzle-orm'
import { Effect, Either, Option } from 'effect'
import { type Context, Hono } from 'hono'
import { z } from 'zod'
import { EnvService } from '../config/EnvService'
import {
	organizationMembers,
	requireDb,
	type TenantBot,
	type TenantBotAutomation,
	tenantBotRuns,
} from '../db'
import { mapErrorToResponse } from '../errors'
import { SlidingWindowRateLimiter } from '../lib/cache'
import { flexAuth } from '../middleware'
import { ipRateLimit } from '../middleware/ipRateLimit'
import { runEffectEither } from '../runtime'
import { UserService } from '../services'
import { TenantBotService } from '../services/TenantBotService'
import { composeBlueprint, SKILL_CATALOG, type SkillKey } from '../services/tenantBots/blueprint'
import { parseCron } from '../services/tenantBots/cron'
import { checkBroadcastCopy, checkImpersonation, checkTokenSymbol } from '../services/tenantBots/impersonation'

export const tenantBotRoutes = new Hono()

tenantBotRoutes.use('*', flexAuth())

const READ_ROLES = ['owner', 'admin', 'member', 'viewer']
const WRITE_ROLES = ['owner', 'admin']

// biome-ignore lint/suspicious/noExplicitAny: flexAuth sets untyped context keys, as in enterprise.ts
async function resolveUserId(c: any): Promise<number | null> {
	const authUser = c.get('authUser')
	if (authUser?.userId) return authUser.userId
	const telegramUser = c.get('telegramUser')
	if (!telegramUser) return null
	const result = await runEffectEither(
		Effect.flatMap(UserService, (users) => users.getUserByTelegramId(telegramUser.id)),
	)
	return Either.isRight(result) && Option.isSome(result.right) ? result.right.value.id : null
}

/** The caller's user id if they hold one of `roles` in this org, else null. */
async function requireMember(c: Context, orgId: string, roles: string[]): Promise<number | null> {
	const userId = await resolveUserId(c)
	if (!userId || !UUID.safeParse(orgId).success) return null
	const result = await runEffectEither(
		Effect.gen(function* () {
			const db = yield* requireDb
			return yield* Effect.tryPromise(() =>
				db
					.select({ role: organizationMembers.role })
					.from(organizationMembers)
					.where(
						and(
							eq(organizationMembers.organizationId, orgId),
							eq(organizationMembers.userId, userId),
						),
					)
					.limit(1),
			)
		}),
	)
	const role = Either.isRight(result) ? result.right[0]?.role : undefined
	return role && roles.includes(role) ? userId : null
}

const forbidden = (c: Context) => c.json({ error: 'forbidden', message: 'You cannot do that here.' }, 403)
const invalid = (c: Context, message: string) => c.json({ error: 'invalid_request', message }, 400)

function respond<T>(c: Context, result: Either.Either<T, unknown>, shape: (value: T) => object) {
	if (Either.isLeft(result)) {
		const { status, body } = mapErrorToResponse(result.left)
		return c.json(body, status as 400)
	}
	return c.json({ success: true, ...shape(result.right) })
}

// ─── shapes ────────────────────────────────────────────────────────────────

const UUID = z.string().uuid()
const CRON = z
	.string()
	.max(64)
	.refine((v) => parseCron(v) !== null, 'Use a 5-field cron schedule in UTC')
const text = (max: number) => z.string().trim().max(max)
const SKILLS = z.array(z.enum(Object.keys(SKILL_CATALOG) as [SkillKey, ...SkillKey[]])).max(12)

const BotFields = z.object({
	name: text(120).min(1),
	tagline: text(160).optional(),
	mark: text(8).optional(),
	footer: text(120).optional(),
	links: z
		.array(z.object({ label: text(40).min(1), url: z.string().url().startsWith('https://').max(300) }))
		.max(5)
		.optional(),
	skills: SKILLS,
	token_symbol: text(32).optional(),
	token_chain: text(32).toLowerCase().optional(),
	token_address: z
		.string()
		.trim()
		.regex(/^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})?$/, 'That is not a token address')
		.optional(),
})
type BotFields = z.infer<typeof BotFields>

const CreateBot = BotFields.extend({
	brief: text(4000).optional(),
	post: z.object({ name: text(120).min(1), cron: CRON }).nullish(),
})

/** Why this name or copy is refused, or null. */
function refusal(p: BotFields): string | null {
	const name = checkImpersonation(p.name)
	if (!name.allowed) return name.message ?? 'That name is not allowed.'
	// The mark leads every message, so "USDC" there would say the same as in the symbol.
	for (const [label, address] of [
		[p.token_symbol, p.token_address || null],
		[p.mark, null],
	] as const) {
		const symbol = label ? checkTokenSymbol(label, p.token_chain || null, address) : null
		if (symbol && !symbol.allowed) return symbol.message ?? 'That symbol is not allowed.'
	}
	for (const label of [p.tagline, p.footer, ...(p.links ?? []).map((l) => l.label)]) {
		const copy = checkBroadcastCopy(label ?? '')
		if (!copy.allowed) return copy.message ?? 'That text is not allowed.'
	}
	return null
}

const toColumns = (p: BotFields) => ({
	name: p.name,
	branding: {
		displayName: p.name,
		tagline: p.tagline,
		mark: p.mark,
		footer: p.footer,
		links: p.links,
	},
	skills: [...new Set(p.skills)].map((key) => ({ key, enabled: true })),
	tokenSymbol: p.token_symbol || null,
	tokenChain: p.token_chain || null,
	tokenAddress: p.token_address || null,
})

/** Never carries the token, its ciphertext or the webhook secret. */
const botView = (b: TenantBot) => ({
	id: b.id,
	name: b.name,
	status: b.status,
	telegram_username: b.telegramUsername,
	branding: b.branding,
	skills: b.skills.filter((s) => s.enabled).map((s) => s.key),
	token_symbol: b.tokenSymbol,
	token_chain: b.tokenChain,
	token_address: b.tokenAddress,
	messages_handled: b.messagesHandled,
	created_at: b.createdAt.toISOString(),
})

const automationView = (a: TenantBotAutomation) => ({
	id: a.id,
	name: a.name,
	enabled: a.enabled,
	cron: a.cron,
	chat_id: a.chatId,
	last_run_at: a.lastRunAt?.toISOString() ?? null,
	next_run_at: a.nextRunAt?.toISOString() ?? null,
})

// ─── compose ───────────────────────────────────────────────────────────────

const Compose = z.object({
	brief: text(4000).min(1),
	project_name: text(120).optional(),
	token_symbol: text(32).optional(),
})

/** Model-written proposals per organisation, and per person across organisations, in 24 hours. */
const COMPOSE_PER_DAY = 30
const composeDaily = new SlidingWindowRateLimiter(24 * 60 * 60 * 1000, 60 * 60 * 1000)

/**
 * Turn a brief into a proposal. Writes nothing. Each call can cost a model request, hence the
 * limits. Past the daily one the keyword matcher answers, so nobody is locked out of the page.
 */
tenantBotRoutes.post('/:orgId/bots/compose', ipRateLimit(10), async (c) => {
	const orgId = c.req.param('orgId') ?? ''
	const userId = await requireMember(c, orgId, WRITE_ROLES)
	if (!userId) return forbidden(c)
	const parsed = Compose.safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) return invalid(c, 'Describe what the bot should do.')
	const p = parsed.data
	const env = await runEffectEither(EnvService)
	const apiKey = Either.isRight(env) ? env.right.ANTHROPIC_API_KEY : undefined
	const withinDay =
		!!apiKey &&
		[`org:${orgId}`, `user:${userId}`].every((key) => composeDaily.check(key, COMPOSE_PER_DAY).allowed)
	const blueprint = await composeBlueprint(
		{ brief: p.brief, projectName: p.project_name, tokenSymbol: p.token_symbol },
		withinDay ? apiKey : undefined,
	)
	return c.json({ success: true, blueprint, skills: SKILL_CATALOG })
})

// ─── bots ──────────────────────────────────────────────────────────────────

tenantBotRoutes.get('/:orgId/bots', async (c) => {
	const orgId = c.req.param('orgId')
	if (!(await requireMember(c, orgId, READ_ROLES))) return forbidden(c)
	const result = await runEffectEither(Effect.flatMap(TenantBotService, (bots) => bots.list(orgId)))
	return respond(c, result, (rows) => ({ bots: rows.map(botView) }))
})

tenantBotRoutes.post('/:orgId/bots', async (c) => {
	const orgId = c.req.param('orgId')
	const userId = await requireMember(c, orgId, WRITE_ROLES)
	if (!userId) return forbidden(c)
	const parsed = CreateBot.safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message ?? 'Check the form.')
	const p = parsed.data
	const refused = refusal(p)
	if (refused) return invalid(c, refused)
	const result = await runEffectEither(
		Effect.flatMap(TenantBotService, (bots) =>
			bots.create({
				...toColumns(p),
				organizationId: orgId,
				createdBy: userId,
				brief: p.brief,
				post: p.post ?? undefined,
			}),
		),
	)
	return respond(c, result, (bot) => ({ bot: botView(bot) }))
})

/** Every route below names a bot: check the id's shape once. */
tenantBotRoutes.use('/:orgId/bots/:botId/*', async (c, next) => {
	if (c.req.param('botId') !== 'compose' && !UUID.safeParse(c.req.param('botId')).success) {
		return c.json({ error: 'not_found', message: 'Bot not found' }, 404)
	}
	await next()
})

tenantBotRoutes.get('/:orgId/bots/:botId', async (c) => {
	const { orgId, botId } = c.req.param()
	if (!(await requireMember(c, orgId, READ_ROLES))) return forbidden(c)
	const result = await runEffectEither(
		Effect.gen(function* () {
			const bots = yield* TenantBotService
			const bot = yield* bots.get(orgId, botId)
			const db = yield* requireDb
			return {
				bot,
				automations: yield* bots.listAutomations(botId),
				runs: yield* Effect.tryPromise(() =>
					db
						.select()
						.from(tenantBotRuns)
						.where(eq(tenantBotRuns.botId, botId))
						.orderBy(desc(tenantBotRuns.startedAt))
						.limit(20),
				),
			}
		}),
	)
	return respond(c, result, ({ bot, automations, runs }) => ({
		bot: {
			...botView(bot),
			automations: automations.map(automationView),
			runs: runs.map((r) => ({
				id: r.id,
				status: r.status,
				reason: r.reason,
				started_at: r.startedAt.toISOString(),
			})),
		},
	}))
})

tenantBotRoutes.put('/:orgId/bots/:botId', async (c) => {
	const { orgId, botId } = c.req.param()
	if (!(await requireMember(c, orgId, WRITE_ROLES))) return forbidden(c)
	const parsed = BotFields.safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message ?? 'Check the form.')
	const refused = refusal(parsed.data)
	if (refused) return invalid(c, refused)
	const result = await runEffectEither(
		Effect.flatMap(TenantBotService, (bots) => bots.update(orgId, botId, toColumns(parsed.data))),
	)
	return respond(c, result, (bot) => ({ bot: botView(bot) }))
})

tenantBotRoutes.delete('/:orgId/bots/:botId', async (c) => {
	const { orgId, botId } = c.req.param()
	if (!(await requireMember(c, orgId, WRITE_ROLES))) return forbidden(c)
	const result = await runEffectEither(
		Effect.flatMap(TenantBotService, (bots) => bots.remove(orgId, botId)),
	)
	return respond(c, result, () => ({ deleted: true }))
})

/** Attach a BotFather token and go live, or replace the current one. */
tenantBotRoutes.post('/:orgId/bots/:botId/token', async (c) => {
	const { orgId, botId } = c.req.param()
	if (!(await requireMember(c, orgId, WRITE_ROLES))) return forbidden(c)
	const parsed = z.object({ token: text(200).min(1) }).safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) return invalid(c, 'Paste the token BotFather gave you.')
	const result = await runEffectEither(
		Effect.flatMap(TenantBotService, (bots) => bots.attachToken(orgId, botId, parsed.data.token)),
	)
	return respond(c, result, (bot) => ({ bot: botView(bot) }))
})

for (const action of ['pause', 'resume'] as const) {
	tenantBotRoutes.post(`/:orgId/bots/:botId/${action}`, async (c) => {
		const orgId = c.req.param('orgId') as string
		const botId = c.req.param('botId') as string
		if (!(await requireMember(c, orgId, WRITE_ROLES))) return forbidden(c)
		const result = await runEffectEither(
			Effect.flatMap(TenantBotService, (bots) => bots.setPaused(orgId, botId, action === 'pause')),
		)
		return respond(c, result, (bot) => ({ bot: botView(bot) }))
	})
}

/** What Telegram says about delivering messages to this bot. */
tenantBotRoutes.get('/:orgId/bots/:botId/health', async (c) => {
	const { orgId, botId } = c.req.param()
	if (!(await requireMember(c, orgId, READ_ROLES))) return forbidden(c)
	const result = await runEffectEither(
		Effect.flatMap(TenantBotService, (bots) => bots.webhookHealth(orgId, botId)),
	)
	return respond(c, result, (health) => ({ health }))
})

const Automation = z.object({
	enabled: z.boolean(),
	cron: CRON,
	chat_id: z
		.string()
		.trim()
		.regex(/^(-?\d{1,20}|@[A-Za-z0-9_]{4,32})$/, 'Use a chat id such as -1001234567890, or @channelname')
		.nullable(),
})

tenantBotRoutes.put('/:orgId/bots/:botId/automations/:automationId', async (c) => {
	const { orgId, botId, automationId } = c.req.param()
	if (!(await requireMember(c, orgId, WRITE_ROLES))) return forbidden(c)
	if (!UUID.safeParse(automationId).success) return invalid(c, 'Scheduled post not found')
	const parsed = Automation.safeParse(await c.req.json().catch(() => null))
	if (!parsed.success) return invalid(c, parsed.error.issues[0]?.message ?? 'Check the form.')
	const { enabled, cron, chat_id: chatId } = parsed.data
	const result = await runEffectEither(
		Effect.flatMap(TenantBotService, (bots) =>
			bots.updateAutomation(orgId, botId, automationId, { enabled, cron, chatId }),
		),
	)
	return respond(c, result, (row) => ({ automation: automationView(row) }))
})
