/**
 * ONE place that says what a browser (web) bank session can do. Mirrors the server policy in
 * api-ts/src/middleware/bankWebPolicy.ts (WEB_APPROVABLE_ROUTES, default-deny MINIAPP_ONLY). Mini App mode ignores all of this.
 * Web can: read the core screens, and request approval for exactly four money actions:
 *   send to a Suwappu user or an address, move between own accounts, convert, pay an invoice.
 * Plus (no approval): create and publish/share your OWN invoice; accept and void stay Telegram-only.
 * Everything else is Telegram-only and renders a designed "Do this in Telegram" state BEFORE any form.
 */
import { bankMode } from './bankAuth'
import { TELEGRAM_BOT_URL } from './botLink'

/** Route -> human name, for areas that are Telegram-only on web. Keys are /bank/<segment> paths. */
export const TELEGRAM_ONLY_AREAS: Readonly<Record<string, { name: string; why: string }>> = {
  '/bank/earn': { name: 'Earn', why: 'Putting money into or taking it out of a vault' },
  '/bank/credit': { name: 'Borrow', why: 'Credit lines, drawing and repaying' },
  '/bank/add': { name: 'Add money', why: 'Bank and crypto deposit details' },
  '/bank/cashout': { name: 'Cash out', why: 'Sending money to a linked bank account' },
  '/bank/cards': { name: 'Cards', why: 'Card numbers, limits and controls' },
  '/bank/payroll': { name: 'Payroll', why: 'Paying people in bulk' },
  '/bank/business': { name: 'Business', why: 'Treasury, approvals and members' },
  '/bank/agents': { name: 'Agent payments', why: 'Letting AI agents pay within your limits' },
  '/bank/privacy': { name: 'Privacy', why: 'Private receiving and its keys' },
  '/bank/developers': { name: 'Developers', why: 'API keys and compliance tools' },
}
/** Get paid tabs that are Telegram-only on web (invoices stay available). */
export const TELEGRAM_ONLY_PAYMENT_TABS: Readonly<Record<string, { name: string; why: string }>> = {
  escrow: { name: 'Escrow', why: 'Holding, releasing and refunding escrow' },
  streams: { name: 'Streams', why: 'Starting and stopping payment streams' },
}

export const isWeb = (): boolean => bankMode() === 'web'

/** For a nav target (`/bank/x` or `/bank/payments?tab=escrow`): true when it is Telegram-only on web. */
export function isTelegramOnlyTarget(to: string): boolean {
  const [path, query = ''] = to.split('?')
  if (TELEGRAM_ONLY_AREAS[path]) return true
  if (path === '/bank/payments') { const t = new URLSearchParams(query).get('tab'); return !!t && !!TELEGRAM_ONLY_PAYMENT_TABS[t] }
  return false
}

export const TELEGRAM_DEEP_LINK = TELEGRAM_BOT_URL
export const CLAIM_LINKS_HINT = 'Claim links are created in Telegram.'
