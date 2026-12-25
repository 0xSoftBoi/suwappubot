import type { SocialCard } from '../../lib/socialApi'

const CHAIN_LABELS: Record<string, string> = { bsc: 'BSC' }

export function chainLabel(chain: string): string {
  return CHAIN_LABELS[chain.toLowerCase()] ?? chain.charAt(0).toUpperCase() + chain.slice(1)
}

export function timeAgo(iso: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

export function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return '<$0.01'
  return value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    ...(value >= 100_000 ? { notation: 'compact', maximumFractionDigits: 1 } : {}),
  })
}

/** One line that says what happened. Used for sharing and as the sheet's title. */
export function describeCard(card: SocialCard): string {
  if (card.momentum) return `${card.momentum.traderCount} traders bought ${card.momentum.token}`
  const { trade } = card
  const who = card.actor?.name ?? 'A trader'
  if (!trade) return who
  if (trade.side === 'buy') return `${who} bought ${trade.token}`
  if (trade.side === 'sell') return `${who} sold ${trade.token}`
  return `${who} swapped ${trade.fromToken} for ${trade.toToken}`
}
