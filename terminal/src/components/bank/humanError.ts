import { BankApiError, describeBankError } from '../../lib/bankApi'
import { errorCause } from './ui'

/** Anything that looks like an internal string: enum codes, query keys, minor units, stack text. Never shown to a person. */
const TECHNICAL = /_|minor|upstream|undefined|\bnull\b|\[|\{|HTTP|TypeError|Error:|\bquery\b|something went wrong/i

/** Browser sessions and "Approve in Telegram" outcomes, in plain words. */
const APPROVAL_TEXT: Record<string, string> = {
  APPROVAL_DECLINED: 'You declined this in Telegram. Nothing was sent.',
  APPROVAL_EXPIRED: 'This request expired. Nothing was sent.',
  APPROVAL_CANCELLED: 'You cancelled this request. Nothing was sent.',
  APPROVAL_NOT_APPROVED: "This hasn't been approved in Telegram yet. Nothing was sent.",
  APPROVAL_MISMATCH: 'What you approved is not what was submitted, so it was stopped. Nothing was sent. Start again.',
  APPROVAL_USED: 'This already went through. Check Activity to see it.',
  APPROVAL_NOT_FOUND: "We couldn't find that approval request. Nothing was sent.",
  APPROVAL_MINIAPP_ONLY: 'This can only be approved inside Telegram.',
  APPROVAL_NOT_PENDING: 'This request was already answered.',
  WEB_APPROVAL_REQUIRED: 'This needs your approval in Telegram. Start it again and approve it there.',
  CSRF: "We couldn't confirm this came from your open Suwappu Bank page. Reload the page and try again.",
  SESSION_UNAVAILABLE: "Can't reach Suwappu Bank right now. You're still signed in. Try again in a moment.",
  SESSION_EXPIRED: "You've been signed out. Sign in again to continue.",
  UNAUTHENTICATED: "You've been signed out. Sign in again to continue.",
  INVALID_SESSION: "You've been signed out. Sign in again to continue.",
  IDEMPOTENCY_KEY_REQUIRED: "We couldn't submit this safely. Reload the page and try again.",
  MINIAPP_ONLY: 'This is only available inside Telegram. Open it there to continue.',
  LOGIN_CODE_LOCKED: 'This sign-in was cancelled. Start again in your browser.',
  LOGIN_CODE_INVALID: "That code doesn't match. Check your browser and type it again.",
  INITDATA_STALE: 'Reopen this from Telegram and try again.',
  INITDATA_REPLAY: 'Reopen this from the Telegram message and try again.',
  REQUEST_TOO_LONG: "This request is too large to send. Shorten it and try again.",
  SESSION_REVOKED: "You've been signed out. Sign in again to continue.",
  LOGIN_BINDING_MISSING: 'This sign-in was started in a different browser window. Get a new code.',
  LOGIN_NOT_APPROVED: "That sign-in hasn't been approved in Telegram.",
  LOGIN_EXPIRED: 'That code expired. Get a new one.',
  APPROVAL_CHANGED: 'The recipient changed after you approved, so it was stopped. Nothing was sent. Start again.',
  TOO_MANY_PENDING: 'You already have requests waiting in Telegram. Approve or decline them first, then try again.',
  APPROVAL_RATE_LIMITED: "You've asked for approval too many times for now. Wait a few minutes and try again.",
  UNKNOWN_FIELD: "We couldn't submit this safely from a browser. Reload the page, or do it in Telegram.",
  LOGIN_USED: 'That sign-in was already used. Get a new code.',
}

/**
 * One sentence a person can act on, for any thrown value. Server copy is used only when it reads like plain language;
 * everything else falls back to a mapped cause. The raw error never renders.
 */
export function humanError(e: unknown): string {
  if (e instanceof BankApiError) {
    if (e.code === 'RATE_LIMITED' || e.code === 'SOURCE_UNAVAILABLE' || e.code === 'INTERNAL') return describeBankError(e.code)
    if (e.code === 'LOGIN_CODE_INVALID') return typeof e.attemptsLeft === 'number' ? `That code doesn't match. ${e.attemptsLeft} ${e.attemptsLeft === 1 ? 'try' : 'tries'} left. Check your browser and type it again.` : APPROVAL_TEXT.LOGIN_CODE_INVALID
    const ap = APPROVAL_TEXT[e.code]
    if (ap) return ap
    if (e.code === 'ACCOUNT_OPENING_IN_PROGRESS') return 'Your account is already being opened — give it a few seconds, then check again.'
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
