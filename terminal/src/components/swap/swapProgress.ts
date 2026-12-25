import { chainLabel } from '../bridge/custody'
import { swapExecutionStageLabel } from '../../lib/swapExecutionStage'
import type { LiveSwap } from '../../lib/swapTracker'
import type { TerminalSwapDetail } from '../../types/api'

/**
 * Turns what the wallet flow and the server actually reported into steps and
 * words. A step is only `done` when something observed it. A route that never
 * reports a step shows it as `unknown`, not as finished.
 */

export type SwapOutcome =
  | 'loading'
  | 'preparing'
  | 'pending'
  | 'checking'
  | 'unanswered'
  | 'untracked'
  | 'unsettled'
  | 'completed'
  | 'sent'
  | 'failed'
  | 'cancelled'
  | 'not-sent'

export type SwapStepState = 'done' | 'active' | 'todo' | 'failed' | 'unknown'

export interface SwapStep {
  key: 'approval' | 'sign' | 'submitted' | 'source' | 'bridge' | 'arrival'
  label: string
  state: SwapStepState
  note?: string
  tx?: { chain: string; hash: string; label: string }
}

export interface SwapProgress {
  outcome: SwapOutcome
  title: string
  detail: string
  steps: SwapStep[]
  canRetry: boolean
}

export type SourceReceipt = 'success' | 'reverted' | null

/** Nothing more will change, so polling stops. */
export function isFinalOutcome(outcome: SwapOutcome): boolean {
  return ['completed', 'sent', 'failed', 'cancelled', 'unsettled', 'not-sent'].includes(outcome)
}

/** Reasons tx_poller writes on a failed row that change what the user must do. */
const BRIDGE_UNSETTLED = 'bridge_unsettled_timeout'
const isRefund = (message: string | null) => /^bridge refunded/i.test(message ?? '')

const CATEGORY_COPY: Record<string, string> = {
  insufficient_gas: 'There was not enough of the native token to pay the network fee.',
  insufficient_balance: 'The wallet did not hold enough of the token for this swap.',
  slippage_exceeded: 'The price moved past your slippage limit.',
  allowance_missing: 'The token approval was missing or too low.',
  rpc_timeout: 'The network took too long to respond.',
  simulation_revert: 'The swap would have failed on-chain, so it was stopped.',
  user_rejected: 'The request was declined.',
  no_route: 'No route could complete this swap.',
  unsupported: 'This token or route is not supported.',
}

/** Text a person can read: no hashes, exception names, codes or payloads. */
function readable(message: string | null | undefined): string | null {
  const text = (message ?? '').trim()
  if (!text || text.length > 220) return null
  return /0x[0-9a-f]{8}|error\(|exception|traceback|https?:|[_{}[\]<>]|\bnonce\b/i.test(text)
    ? null
    : /[.!?]$/.test(text)
      ? text
      : `${text}.`
}

function failureReason(
  server: TerminalSwapDetail,
  hash: string | null,
  receipt: SourceReceipt,
  describeError: (err: unknown) => string,
): string {
  const { errorMessage, errorCategory } = server
  if (isRefund(errorMessage)) {
    return `The bridge returned your funds on ${chainLabel(server.fromChain)}. Nothing arrived on ${chainLabel(server.toChain)}.`
  }
  const known = errorCategory ? CATEGORY_COPY[errorCategory] : undefined
  const reason = known ?? (errorMessage ? readable(describeError({ detail: errorMessage })) : null)
  if (!hash) {
    return `${reason ? `${reason} ` : ''}The swap was not sent, so your tokens were not swapped.`
  }
  if (server.fromChain !== server.toChain && receipt !== 'reverted') {
    return `${reason ? `${reason} ` : ''}Check the transaction on the explorer to see where your funds are before you try again.`
  }
  return `${reason ?? `${chainLabel(server.fromChain)} rejected the transaction.`} The network fee was spent, but the swap itself did not go through.`
}

interface Input {
  live: LiveSwap | null
  server: TerminalSwapDetail | null
  /** Our server has an id for this swap, even if no status was read yet. */
  hasId: boolean
  receipt: SourceReceipt
  describeError: (err: unknown) => string
}

export function deriveSwapProgress({
  live,
  server,
  hasId,
  receipt,
  describeError,
}: Input): SwapProgress | null {
  const fromChain = server?.fromChain ?? live?.intent.fromToken.chain
  const toChain = server?.toChain ?? live?.intent.toToken.chain
  if (!fromChain || !toChain) {
    return hasId
      ? {
          outcome: 'loading',
          title: 'Loading your swap…',
          detail: 'Reading its latest status.',
          steps: [],
          canRetry: false,
        }
      : null
  }

  const cross = fromChain !== toChain
  const from = chainLabel(fromChain)
  const to = chainLabel(toChain)
  const external = live?.intent.custody === 'external'
  const hash = server?.txHash || live?.txHash || null
  const status = server?.status ?? null
  const failure = hasId ? null : (live?.failure ?? null)
  const refunded = status === 'failed' && isRefund(server?.errorMessage ?? null)

  let outcome: Exclude<SwapOutcome, 'loading'>
  if (status === 'completed') outcome = cross && !server?.arrivalTracked ? 'sent' : 'completed'
  else if (status === 'failed') {
    outcome = server?.errorMessage === BRIDGE_UNSETTLED ? 'unsettled' : 'failed'
  } else if (status === 'cancelled') outcome = 'cancelled'
  else if (status === 'unknown') outcome = 'checking'
  else if (failure) outcome = failure.sent === 'no' ? 'not-sent' : 'unanswered'
  else if (hash && live?.unrecorded && !hasId) {
    // Broadcast, but not saved with us. The chain itself is the only witness.
    outcome = receipt === 'reverted' ? 'failed' : receipt && !cross ? 'completed' : 'untracked'
  } else if (hash || hasId) outcome = 'pending'
  else outcome = 'preparing'

  // ---- Steps ----
  const sourceDone =
    outcome === 'completed' ||
    outcome === 'sent' ||
    outcome === 'unsettled' ||
    refunded ||
    receipt === 'success' ||
    Boolean(server?.destinationTxHash)
  const sourceFailed = receipt === 'reverted' || (outcome === 'failed' && !cross && Boolean(hash))
  const lost = outcome === 'checking' || outcome === 'unanswered'
  const submitted = Boolean(hash) || outcome === 'completed' || outcome === 'sent'
  const steps: SwapStep[] = []

  if (external && live?.approval) {
    const approved = live.approval === 'confirmed'
    steps.push({
      key: 'approval',
      label: approved
        ? 'Token approval confirmed'
        : live.approval === 'submitted'
          ? 'Token approval submitted'
          : 'Approve token in your wallet',
      state: approved
        ? 'done'
        : !failure
          ? 'active'
          : live.approval === 'submitted'
            ? 'unknown'
            : 'failed',
      note: live.approval === 'submitted' && !failure ? `Confirming on ${from}` : undefined,
      tx: live.approvalHash
        ? { chain: fromChain, hash: live.approvalHash, label: 'Approval tx' }
        : undefined,
    })
  }
  if (external) {
    const approving = live?.approval != null && live.approval !== 'confirmed'
    const signed = Boolean(hash) || live?.stage === 'submitting-swap'
    steps.push({
      key: 'sign',
      label: signed ? 'Swap signed' : 'Sign swap in your wallet',
      state: signed
        ? 'done'
        : approving
          ? 'todo'
          : outcome === 'unanswered'
            ? 'unknown'
            : failure
              ? 'failed'
              : 'active',
    })
  }
  steps.push({
    key: 'submitted',
    label: submitted ? 'Swap submitted' : 'Submit swap',
    state: submitted
      ? 'done'
      : lost
        ? 'unknown'
        : outcome === 'failed' || (failure && !external)
          ? 'failed'
          : outcome === 'cancelled' || failure
            ? 'todo'
            : external && live?.stage !== 'submitting-swap'
              ? 'todo'
              : 'active',
    tx: hash ? { chain: fromChain, hash, label: 'Swap tx' } : undefined,
  })
  steps.push({
    key: 'source',
    label: sourceDone ? `Confirmed on ${from}` : `Confirm on ${from}`,
    state: sourceFailed
      ? 'failed'
      : sourceDone
        ? 'done'
        : !hash
          ? 'todo'
          : outcome === 'checking' || outcome === 'failed' || outcome === 'cancelled'
            ? 'unknown'
            : 'active',
  })
  if (cross) {
    const arrived = outcome === 'completed'
    steps.push({
      key: 'bridge',
      label: arrived ? `Bridged to ${to}` : `Bridge to ${to}`,
      state: arrived
        ? 'done'
        : refunded
          ? 'failed'
          : !sourceDone
            ? 'todo'
            : outcome === 'pending'
              ? 'active'
              : 'unknown',
      note: refunded ? `Refunded on ${from}` : undefined,
    })
    steps.push({
      key: 'arrival',
      label: arrived ? `Arrived on ${to}` : `Arrive on ${to}`,
      state: arrived ? 'done' : outcome === 'sent' || outcome === 'unsettled' ? 'unknown' : 'todo',
      note:
        outcome === 'sent' || outcome === 'untracked'
          ? 'Not reported to Suwappu on this route'
          : undefined,
      tx: server?.destinationTxHash
        ? { chain: toChain, hash: server.destinationTxHash, label: 'Arrival tx' }
        : undefined,
    })
  }

  // ---- Words ----
  const words = (title: string, detail: string, canRetry = false): SwapProgress => ({
    outcome,
    title,
    detail,
    steps,
    canRetry,
  })
  const unsaved = !hasId
    ? ' We couldn’t save it to your history, so keep the transaction hash.'
    : ''

  switch (outcome) {
    case 'preparing':
      return external
        ? words(
            live?.stage ? swapExecutionStageLabel(live.stage) : 'Preparing swap…',
            'The swap has not been submitted yet.',
          )
        : words('Submitting swap…', 'Suwappu is signing and sending this from your wallet.')
    case 'pending':
      if (receipt === 'reverted') {
        return words(
          `Transaction failed on ${from}`,
          'The network rejected it. Waiting for the final status.',
        )
      }
      if (!hash) return words('Submitting swap…', 'Your swap is recorded and being sent.')
      if (cross && sourceDone) {
        return words(
          `Bridging to ${to}`,
          `Confirmed on ${from}. Your funds have not been reported on ${to} yet.`,
        )
      }
      return words(
        `Submitted, waiting for ${from}`,
        cross
          ? `The transaction was sent. After ${from} confirms it, the bridge delivers on ${to}.`
          : `The transaction was sent. It is not final until ${from} confirms it.`,
      )
    case 'checking':
      return words(
        'Still checking',
        'We can’t confirm the result yet. Don’t send this swap again, because it may have gone through.',
      )
    case 'unanswered':
      return words(
        'We didn’t get an answer',
        'This swap may or may not have been sent. Check your balance and wallet activity before you swap again.',
      )
    case 'untracked':
      return words(
        cross && receipt ? `Confirmed on ${from}` : `Submitted on ${from}`,
        `Suwappu can’t follow this swap to the end.${unsaved}`,
      )
    case 'unsettled':
      return words(
        'Not delivered yet',
        `Your funds left ${from} and the bridge has not confirmed delivery on ${to}. Don’t send this swap again. Contact support with the transaction hash.`,
      )
    case 'completed':
      return words(
        cross ? `Arrived on ${to}` : `Swap confirmed on ${from}`,
        `${cross ? 'The bridge reported delivery.' : 'The swap is final.'}${unsaved}`,
      )
    case 'sent':
      return words(
        `Confirmed on ${from}`,
        `This route doesn’t report delivery to Suwappu. Check your balance on ${to}.`,
      )
    case 'cancelled':
      return words('Swap cancelled', 'Get a fresh quote to try again.', true)
    case 'failed':
      return words(
        'Swap failed',
        server
          ? failureReason(server, hash, receipt, describeError)
          : `${from} rejected the transaction. The network fee was spent, but the swap itself did not go through.`,
        true,
      )
    case 'not-sent':
      return words(
        'Swap not sent',
        `${readable(describeError({ detail: failure?.detail || 'The swap could not be prepared.' })) ?? 'The swap could not be prepared.'} ${
          live?.approval === 'confirmed'
            ? 'The token approval went through, but nothing was swapped.'
            : 'Nothing was swapped.'
        }`,
        true,
      )
  }
}
