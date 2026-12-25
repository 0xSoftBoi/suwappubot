import { describe, expect, it } from 'bun:test'
import { keywordBlueprint, sanitizeBlueprint, SKILL_CATALOG } from '../services/tenantBots/blueprint'

const INPUT = { brief: 'price bot', tokenSymbol: 'PEPE' }

describe('sanitizeBlueprint: skills', () => {
	it('drops skills that are not in the catalogue', () => {
		const bp = sanitizeBlueprint({ skills: ['price', 'drain_treasury', 'toString'] }, INPUT, 'llm')
		expect(bp.skills).toEqual(['price'])
	})

	it('keeps every catalogue key that is offered', () => {
		const keys = Object.keys(SKILL_CATALOG)
		expect(sanitizeBlueprint({ skills: keys }, INPUT, 'llm').skills as string[]).toEqual(keys)
	})

	it('de-duplicates a repeated skill', () => {
		expect(sanitizeBlueprint({ skills: ['price', 'price'] }, INPUT, 'llm').skills).toEqual(['price'])
	})

	it('survives skills being the wrong type entirely', () => {
		for (const skills of ['price', 42, null, { key: 'price' }]) {
			expect(sanitizeBlueprint({ skills }, INPUT, 'llm').skills).toEqual([])
		}
	})
})

describe('sanitizeBlueprint: cron', () => {
	const cronOf = (cron: unknown) => sanitizeBlueprint({ post: { name: 'p', cron } }, INPUT, 'llm').post?.cron

	it('accepts a well-formed 5-field expression', () => {
		expect(cronOf('*/15 9-17 * * 1-5')).toBe('*/15 9-17 * * 1-5')
	})

	it('falls back to once a day for anything that is not five plain fields', () => {
		for (const cron of ['0 * * *', '0 * * * * *', '@hourly', '0 * * * *; rm -rf /', '0 * * * $(whoami)', '']) {
			expect(cronOf(cron)).toBe('0 13 * * *')
		}
	})
})

describe('keywordBlueprint: the no-model fallback', () => {
	it('proposes no scheduled post for a brief that asks for none', () => {
		expect(keywordBlueprint({ brief: 'just show the price and a chart' }).post).toBeNull()
	})

	it('always returns at least one usable skill', () => {
		expect(keywordBlueprint({ brief: '???' }).skills.length).toBeGreaterThan(0)
	})
})
