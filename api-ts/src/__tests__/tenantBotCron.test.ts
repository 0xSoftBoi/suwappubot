import { describe, expect, it } from 'bun:test'
import { nextRunAfter, parseCron } from '../services/tenantBots/cron'

describe('cron', () => {
	const from = new Date('2026-03-10T08:17:30Z') // a Tuesday

	it('computes common schedules', () => {
		const cases: [string, string][] = [
			['0 * * * *', '2026-03-10T09:00:00.000Z'],
			['*/15 * * * *', '2026-03-10T08:30:00.000Z'],
			['0 */6 * * *', '2026-03-10T12:00:00.000Z'],
			['0 13 * * *', '2026-03-10T13:00:00.000Z'],
			['30 9 * * 1', '2026-03-16T09:30:00.000Z'], // next Monday
			['0 0 1 * *', '2026-04-01T00:00:00.000Z'],
		]
		for (const [expr, expected] of cases) {
			expect(nextRunAfter(expr, from)?.toISOString()).toBe(expected)
		}
	})

	it('is strictly after `from`, so walking never repeats a slot', () => {
		const exact = new Date('2026-03-10T09:00:00.000Z')
		expect(nextRunAfter('0 * * * *', exact)?.toISOString()).toBe('2026-03-10T10:00:00.000Z')
	})

	it('returns null rather than guessing', () => {
		const bad = [
			'@hourly',
			'0 * * *',
			'0 * * * * *',
			'60 * * * *',
			'0 24 * * *',
			'0 * * * 7',
			'0 * * * *; rm -rf /',
			'$(whoami) * * * *',
			'',
			'   ',
			null,
			undefined,
		]
		for (const expr of bad) {
			expect(nextRunAfter(expr as string, from)).toBeNull()
		}
	})

	it('implements the day-of-month / day-of-week OR rule', () => {
		// Classic cron: both restricted means EITHER matches. 2026-03-10 is a
		// Tuesday, so a "1st of the month OR Monday" schedule hits Monday the 16th.
		const f = parseCron('0 0 1 * 1')
		expect(f?.domRestricted && f?.dowRestricted).toBe(true)
		expect(nextRunAfter('0 0 1 * 1', from)?.toISOString()).toBe('2026-03-16T00:00:00.000Z')
	})

	it('handles a leap-day schedule without hanging', () => {
		expect(nextRunAfter('0 0 29 2 *', from)?.toISOString()).toBe('2028-02-29T00:00:00.000Z')
	})

	it('gives up on a date that never comes', () => {
		// 30 February. Must return null rather than search forever.
		expect(nextRunAfter('0 0 30 2 *', from)).toBeNull()
	})
})
