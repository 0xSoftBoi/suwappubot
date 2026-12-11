import { captureTerminalEvent } from '../../lib/posthog'

/**
 * Typed funnel events for the three core bank flows. Names and property shapes live here so they cannot drift.
 * PRIVACY: properties are enums / booleans / buckets only. Never pass amounts, handles, addresses, names, account ids,
 * memos, slugs or tokens. captureTerminalEvent is a no-op without a loaded PostHog and never throws.
 */
export type Recipient = 'user' | 'address' | 'claim'
export type ResultStatus = 'confirmed' | 'pending' | 'failed'
export type PayState = 'open' | 'partial' | 'paid' | 'void' | 'other'

export type BankEvent =
  | { e: 'bank_send_started'; p?: undefined }
  | { e: 'bank_send_recipient_resolved'; p: { kind: Recipient; firstTime: boolean } }
  | { e: 'bank_send_amount_entered'; p: { kind: Recipient } }
  | { e: 'bank_send_review_shown'; p: { gasSufficient: 'yes' | 'no' | 'unknown' | 'not_required' } }
  | { e: 'bank_send_confirmed_tap'; p: { kind: Recipient } }
  | { e: 'bank_send_result'; p: { status: ResultStatus; failureCode?: string } }
  | { e: 'bank_getpaid_link_started'; p?: undefined }
  | { e: 'bank_getpaid_link_created'; p?: undefined }
  | { e: 'bank_getpaid_link_shared'; p?: undefined }
  | { e: 'bank_pay_page_viewed'; p: { state: PayState } }
  | { e: 'bank_pay_tapped'; p: { method: 'suwappu' | 'wallet' | 'telegram' } }
  | { e: 'bank_pay_result'; p: { status: ResultStatus } }
  | { e: 'bank_home_viewed'; p: { stale: boolean; syncIssues: boolean } }
  | { e: 'bank_calc_sheet_opened'; p?: undefined }
  | { e: 'bank_activity_item_opened'; p: { type: string; status: string } }

/** Fire-and-forget. The `e`/`p` pairing is checked by the compiler. */
export function track(ev: BankEvent): void {
  try { captureTerminalEvent(ev.e, ev.p as Record<string, unknown> | undefined) } catch { /* analytics never blocks money */ }
}
