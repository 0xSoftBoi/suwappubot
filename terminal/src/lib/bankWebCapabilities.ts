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

// ---------------------------------------------------------------- wallet sessions (WP-W5)
/** Web wallet sessions get a non-custodial "Your wallet" set (routes under /bank/wallet). Telegram web sessions and the Mini App never see it. */
export const WALLET_NAV: ReadonlyArray<{ title: string; to: string; icon: 'home' | 'send' | 'receive' | 'invoice' | 'activity' }> = [
  { title: 'Your wallet', to: '/bank/wallet', icon: 'home' },
  { title: 'Send', to: '/bank/wallet/send', icon: 'send' },
  { title: 'Receive', to: '/bank/wallet/receive', icon: 'receive' },
  { title: 'Pay an invoice', to: '/bank/wallet/pay', icon: 'invoice' },
  { title: 'Activity', to: '/bank/wallet/activity', icon: 'activity' },
]
/** A wallet session with NO Suwappu account: these areas need one (designed "Needs a Suwappu account" state, not "In Telegram"). */
export const NEEDS_ACCOUNT_AREAS: Readonly<Record<string, { name: string; why: string }>> = {
  '/bank': { name: 'Suwappu account home', why: 'Your Suwappu account balances and activity' },
  '/bank/earn': { name: 'Earn', why: 'Putting money into a vault' },
  '/bank/credit': { name: 'Borrow', why: 'Credit lines' },
  '/bank/cards': { name: 'Cards', why: 'Virtual cards with your limits' },
  '/bank/payroll': { name: 'Payroll', why: 'Paying people in bulk' },
  '/bank/payments': { name: 'Get paid', why: 'Invoices, escrow and streams' },
  '/bank/convert': { name: 'Convert', why: 'Swapping between your Suwappu balances' },
  '/bank/add': { name: 'Add money', why: 'Bank and crypto deposits into an account' },
  '/bank/cashout': { name: 'Cash out', why: 'Sending money to a linked bank account' },
  '/bank/business': { name: 'Business', why: 'Treasury, approvals and members' },
  '/bank/agents': { name: 'Agent payments', why: 'Letting AI agents pay within your limits' },
  '/bank/privacy': { name: 'Privacy', why: 'Private receiving and its keys' },
  '/bank/developers': { name: 'Developers', why: 'API keys and compliance tools' },
  '/bank/more': { name: 'More', why: 'Everything that needs a Suwappu account' },
  '/bank/settings': { name: 'Settings', why: 'Profile, limits and balance privacy' },
  '/bank/needs-you': { name: 'Needs you', why: 'Approvals and requests on your account' },
}
/** Wallet-only: account-bank pages that have a wallet equivalent go there instead. */
export const WALLET_ONLY_REDIRECTS: Readonly<Record<string, string>> = { '/bank': '/bank/wallet', '/bank/send': '/bank/wallet/send', '/bank/receive': '/bank/wallet/receive', '/bank/activity': '/bank/wallet/activity' }
