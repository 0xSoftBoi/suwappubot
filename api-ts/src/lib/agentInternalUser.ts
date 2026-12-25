import { createHash } from 'node:crypto'

/**
 * The users row python-api creates for an agent (api/routes/internal.py,
 * provision_agent_wallet). These two must match `_agent_telegram_id` and the
 * `agent_<uuid8>` name there.
 */
export function agentInternalUsername(agentUuid: string): string {
	return `agent_${agentUuid.slice(0, 8)}`
}

/** Synthetic negative telegram_id, as a string: it can exceed 2^53, so compare it in SQL as bigint. */
export function agentInternalTelegramId(agentUuid: string): string {
	const digest = createHash('sha256').update(agentUuid).digest('hex')
	return (-(BigInt(`0x${digest.slice(0, 14)}`) + 1n)).toString()
}
