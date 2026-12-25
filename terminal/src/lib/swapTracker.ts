import { useSyncExternalStore } from 'react'
import type { SwapToken } from '../types/api'
import type { SwapExecutionStage } from './swapExecutionStage'

// The one swap the terminal is following. It lives outside React because the
// wallet flow outlives the swap panel: on mobile, switching tabs unmounts the
// panel while the wallet is still signing, and the id must not be lost then.
//
// Only the swap id is written to sessionStorage. Everything else about a swap
// after a reload comes from the server.

const STORAGE_KEY = 'suwappu:tracked-swap'

export interface SwapIntent {
  /** Who signs: the user's own wallet, or Suwappu for a managed wallet. */
  custody: 'external' | 'managed'
  side: 'buy' | 'sell'
  fromToken: SwapToken
  toToken: SwapToken
  amount: string
  /** Quoted output. Never shown as received. */
  quotedAmount: string | null
  estimatedSeconds: number | null
}

export interface SwapFailure {
  /** `no`: the swap was never sent. `unclear`: we lost the answer. */
  sent: 'no' | 'unclear'
  detail: string
}

export interface LiveSwap {
  intent: SwapIntent
  startedAt: number
  stage: SwapExecutionStage | null
  approval: 'requested' | 'submitted' | 'confirmed' | null
  approvalHash: string | null
  txHash: string | null
  /** Broadcast, but our server has no record to follow. */
  unrecorded: boolean
  failure: SwapFailure | null
}

export interface TrackedSwap {
  run: number
  /** Account that started it, so another sign-in never sees it. */
  owner: number | null
  live: LiveSwap | null
  swapId: string | null
  open: boolean
}

function readStoredId(): string | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY)
    return raw && /^[1-9]\d{0,9}$/.test(raw) ? raw : null
  } catch {
    return null
  }
}

function writeStoredId(id: string | null): void {
  try {
    if (id) window.sessionStorage.setItem(STORAGE_KEY, id)
    else window.sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    /* private mode: tracking lasts until reload */
  }
}

let state: TrackedSwap = {
  run: 0,
  owner: null,
  live: null,
  swapId: typeof window === 'undefined' ? null : readStoredId(),
  open: false,
}
// A run is claimed once, by the hook whose mutation was started for it.
let unclaimedRun = 0
const listeners = new Set<() => void>()

function commit(next: Partial<TrackedSwap>): void {
  state = { ...state, ...next }
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useTrackedSwap(): TrackedSwap {
  return useSyncExternalStore(subscribe, () => state)
}

/** Start following a swap. Call right before the execute mutation. */
export function beginSwapRun(intent: SwapIntent): void {
  const run = state.run + 1
  unclaimedRun = run
  // The stored id stays until this swap has its own: if this one is declined in
  // the wallet, an earlier swap that is still pending can be picked up again.
  commit({
    run,
    swapId: null,
    open: true,
    live: {
      intent,
      startedAt: Date.now(),
      stage: null,
      approval: null,
      approvalHash: null,
      txHash: null,
      unrecorded: false,
      failure: null,
    },
  })
}

/** The run this mutation reports to, or 0 when nothing is being followed. */
export function claimSwapRun(): number {
  const run = unclaimedRun
  unclaimedRun = 0
  return run
}

export function updateSwapRun(run: number, patch: Partial<Omit<LiveSwap, 'intent'>>): void {
  if (!run || run !== state.run || !state.live) return
  commit({ live: { ...state.live, ...patch } })
}

export function setSwapRunStage(run: number, stage: SwapExecutionStage): void {
  if (!run || run !== state.run || !state.live) return
  let approval = state.live.approval
  if (stage === 'signing-and-submitting-approval') approval = 'requested'
  else if (stage === 'confirming-approval') approval = 'submitted'
  else if (approval) approval = 'confirmed'
  updateSwapRun(run, { stage, approval })
}

/** The freshly built transaction carries a newer quote than the form did. */
export function setSwapRunQuote(run: number, quotedAmount: string): void {
  if (!run || run !== state.run || !state.live) return
  commit({ live: { ...state.live, intent: { ...state.live.intent, quotedAmount } } })
}

/** Our server's id for the swap. From here on, its status is the server's. */
export function setSwapRunId(run: number, swapId: number): void {
  if (!run || run !== state.run || !Number.isInteger(swapId) || swapId <= 0) return
  const id = String(swapId)
  writeStoredId(id)
  commit({ swapId: id })
}

function errorDetail(err: unknown): string {
  if (err && typeof err === 'object') {
    // viem puts the readable part in shortMessage; message holds the calldata.
    const fields = err as { detail?: unknown; shortMessage?: unknown; message?: unknown }
    for (const value of [fields.detail, fields.shortMessage, fields.message]) {
      if (typeof value === 'string' && value) return value
    }
  }
  return ''
}

/** The wallet said no, or could never have sent it. Anything else is unclear. */
function refusedByWallet(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  if (code === 4001) return true
  return /user (rejected|denied|cancel)|rejected the request|insufficient (funds|balance)/i.test(
    errorDetail(err),
  )
}

export function failSwapRun(run: number, err: unknown): void {
  if (!run || run !== state.run || !state.live) return

  const fields = (err && typeof err === 'object' ? err : {}) as {
    swapId?: unknown
    status?: unknown
  }
  // The server recorded this attempt, so its row says what happened.
  if (typeof fields.swapId === 'number') {
    setSwapRunId(run, fields.swapId)
    return
  }

  const { stage, intent } = state.live
  const httpStatus = typeof fields.status === 'number' ? fields.status : null
  // The engine's own failure without a row id leaves the outcome open too.
  const noAnswer =
    httpStatus === null ||
    httpStatus === 0 ||
    httpStatus >= 500 ||
    /^swap execution failed/i.test(errorDetail(err))
  const couldHaveSent =
    intent.custody === 'managed'
      ? noAnswer
      : stage === 'submitting-swap'
        ? noAnswer
        : stage === 'signing-and-submitting-swap' && !refusedByWallet(err)

  updateSwapRun(run, {
    failure: { sent: couldHaveSent ? 'unclear' : 'no', detail: errorDetail(err) },
  })
}

export function openSwapTracker(): void {
  commit({ open: true })
}

export function minimizeSwapTracker(): void {
  commit({ open: false })
}

/** Stop following this swap. */
export function dismissSwapTracker(): void {
  if (state.swapId) writeStoredId(null)
  // Nothing was recorded for this run, so an earlier pending swap comes back.
  commit({ live: null, open: false, swapId: state.swapId ? null : readStoredId() })
}

/** A final result was shown, so a reload has nothing left to follow. */
export function forgetStoredSwap(swapId: string): void {
  if (readStoredId() === swapId) writeStoredId(null)
}

/** Tie the tracker to the signed-in account, and drop another account's swap. */
export function claimSwapTracker(userId: number): void {
  if (state.owner === userId) return
  if (state.owner === null) {
    commit({ owner: userId })
    return
  }
  writeStoredId(null)
  commit({ owner: userId, run: state.run + 1, live: null, swapId: null, open: false })
}
