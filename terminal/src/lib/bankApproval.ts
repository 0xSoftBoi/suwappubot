import { useSyncExternalStore } from 'react'

/** Server-built description of what is being approved (the truth, even if it differs from what the user reviewed). */
export interface ApprovalSummary {
  title: string
  lines: { label: string; value: string }[]
  amount?: { minor: string; asset: string; decimals: number }
  risk: 'money' | 'config'
  to?: { kind: 'user' | 'address' | 'own_account' | 'account' | 'invoice'; display: string; telegram: string; chain?: string }
  fromAccount?: string
  binding?: string
  requestedFrom: { ua: string; ipMasked: string; at: string }
}
export type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'consumed' | 'expired' | 'cancelled'
export interface ApprovalView { id: string; kind: 'action' | 'login'; status: ApprovalStatus; expiresAt: string; decidedAt?: string; summary: ApprovalSummary; attemptsLeft?: number; warnings?: { key: string; text: string }[]; warning?: string }
export interface ApprovalRequired202 { approvalRequired: true; approvalId: string; expiresAt: string; summary: ApprovalSummary; telegramDeepLink?: string; notified?: boolean }

/** waiting: pending in Telegram. sending: approved, re-submitting the original request. */
export type ApprovalPhase = 'waiting' | 'sending' | 'cancelling'
export interface ActiveApproval {
  id: string
  expiresAt: string
  summary: ApprovalSummary
  deepLink?: string
  notified: boolean
  phase: ApprovalPhase
  /** Who approves: Telegram (Mini App) or the session's wallet (EIP-712 signature). */
  method: 'telegram' | 'wallet'
  /** Wallet method only: where the signing step is. 'rejected' stays on the request (retry or cancel). */
  walletPhase?: 'idle' | 'signing' | 'submitting' | 'rejected' | 'error'
  walletNote?: string
  /** Set by the Cancel button; the transport sees it, calls POST /approvals/:id/cancel and rejects the pending request. */
  cancelRequested: boolean
}

let active: ActiveApproval | null = null
let claims = 0
const subs = new Set<() => void>()
const emit = () => subs.forEach((f) => f())
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }

export const approvalStore = {
  get: () => active,
  begin(a: Omit<ActiveApproval, 'phase' | 'cancelRequested'>) { active = { ...a, phase: 'waiting', cancelRequested: false }; emit() },
  patch(p: Partial<Pick<ActiveApproval, 'phase' | 'cancelRequested' | 'walletPhase' | 'walletNote'>>) { if (active) { active = { ...active, ...p }; emit() } },
  end() { active = null; emit() },
  /** A mounted MoneyAction renders the approval inside its own review dialog; the global host stays quiet while claims > 0. */
  claim() { claims++; emit(); return () => { claims = Math.max(0, claims - 1); emit() } },
  claimed: () => claims > 0,
}

export function useActiveApproval(): ActiveApproval | null { return useSyncExternalStore(subscribe, approvalStore.get, approvalStore.get) }
export function useApprovalClaimed(): boolean { return useSyncExternalStore(subscribe, approvalStore.claimed, approvalStore.claimed) }
