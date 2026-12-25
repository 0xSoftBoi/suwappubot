/** Sends hosted bots' scheduled posts. Off unless TENANT_BOT_TICK_SECONDS is set. */
import { Effect } from 'effect'
import { logger } from '../../lib/logger'
import { runEffect } from '../../runtime'
import { TenantBotService } from '../TenantBotService'

let timer: ReturnType<typeof setInterval> | null = null
let running = false

async function tick(): Promise<void> {
	// Skip rather than stack when a tick runs long.
	if (running) return
	running = true
	try {
		const attempted = await runEffect(Effect.flatMap(TenantBotService, (bots) => bots.runDuePosts()))
		if (attempted > 0) logger.info({ attempted }, 'tenant bots: scheduled posts sent')
	} catch (e) {
		logger.error({ err: e instanceof Error ? e.message : String(e) }, 'tenant bots: tick failed')
	} finally {
		running = false
	}
}

export function startTenantBotScheduler(tickSeconds: number): void {
	if (timer || !(tickSeconds > 0)) return
	// Cron resolves to a minute, so a faster tick only adds load.
	timer = setInterval(() => void tick(), Math.max(30, tickSeconds) * 1000)
	logger.info({ tickSeconds }, 'tenant bots: scheduler started')
}

export function stopTenantBotScheduler(): void {
	if (timer) clearInterval(timer)
	timer = null
}
