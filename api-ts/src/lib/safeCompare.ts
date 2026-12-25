import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Constant-time string comparison that never throws. Both sides are hashed first
 * because timingSafeEqual needs equal BYTE lengths, and two strings with the same
 * number of characters can have different byte lengths.
 */
export function safeCompare(a: string, b: string): boolean {
	const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()
	return timingSafeEqual(digest(a), digest(b))
}
