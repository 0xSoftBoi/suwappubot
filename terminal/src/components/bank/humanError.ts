import { BankApiError, describeBankError } from '../../lib/bankApi'
import { errorCause } from './ui'

/** Anything that looks like an internal string: enum codes, query keys, minor units, stack text. Never shown to a person. */
const TECHNICAL = /_|minor|upstream|undefined|\bnull\b|\[|\{|HTTP|TypeError|Error:|\bquery\b|something went wrong/i

/**
 * One sentence a person can act on, for any thrown value. Server copy is used only when it reads like plain language;
 * everything else falls back to a mapped cause. The raw error never renders.
 */
export function humanError(e: unknown): string {
  if (e instanceof BankApiError) {
    if (e.code === 'RATE_LIMITED' || e.code === 'SOURCE_UNAVAILABLE' || e.code === 'INTERNAL') return describeBankError(e.code)
    if (e.code === 'CLAIM_USERNAME_REQUIRED') return 'Set a Telegram username that matches this link in Telegram settings, then open the link again.'
    if (e.code === 'CLAIM_USERNAME_MISMATCH' || e.code === 'CLAIM_NOT_BOUND_TO_YOU' || e.code === 'USERNAME_MISMATCH') return 'This link is for a different Telegram username. Nothing was claimed.'
    if (e.fields && Object.keys(e.fields).length) {
      const msgs = Object.values(e.fields).filter((v) => typeof v === 'string' && !TECHNICAL.test(v))
      return msgs.length ? msgs.join(' ') : 'Check the details you entered and try again.'
    }
    const t = describeBankError(e.code, e.message, e.reason)
    if (t && !TECHNICAL.test(t)) return t
    if (e.status === 400 || e.status === 422) return 'Check the details you entered and try again.'
    if (e.status === 409) return 'That conflicts with something that already exists.'
  }
  if (e instanceof DOMException && e.name === 'TimeoutError') return 'The request timed out. Check your connection and try again.'
  if (e instanceof TypeError) return "Couldn't reach Suwappu Bank. Check your connection and try again."
  return errorCause(e)
}

/** Plain-language label for a camelCase / snake_case key (feature names, checklist items). */
export function humanizeKey(k: string): string {
  const s = k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()
  return s.charAt(0).toUpperCase() + s.slice(1)
}
