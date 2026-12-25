import type { Portfolio } from '../types/api'

const MAX_NAMED = 3

function list(names: string[]): string {
  const shown = names.slice(0, MAX_NAMED).join(', ')
  const rest = names.length - MAX_NAMED
  return rest > 0 ? `${shown} and ${rest} more` : shown
}

/** Sentences on what the portfolio total leaves out. Empty when it is complete. */
export function portfolioGaps(portfolio: Portfolio): string[] {
  const gaps: string[] = []
  const unread = portfolio.unreadChains ?? []
  if (unread.length > 0) {
    gaps.push(`Couldn't read all balances on ${list(unread)}.`)
  }
  const unpriced = new Set(portfolio.tokens.filter((t) => t.usdValue === null).map((t) => t.symbol))
  if (unpriced.size > 0) {
    gaps.push(`Not in the total, no price right now: ${list([...unpriced])}.`)
  }
  return gaps
}
