// Orders chains by summed TVL desc, so the busiest chain leads the picker —
// the same convention Curve's chain ordering uses. An item whose TVL is
// unknown still keeps its chain in the list; it just adds nothing to the sum.
export function rankChainsByTvl<T>(
  items: T[],
  chainIdOf: (item: T) => number,
  tvlOf: (item: T) => number | null,
): number[] {
  const tvlByChain = new Map<number, number>()
  for (const item of items) {
    const chainId = chainIdOf(item)
    tvlByChain.set(chainId, (tvlByChain.get(chainId) ?? 0) + (tvlOf(item) ?? 0))
  }
  return [...tvlByChain.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)
}
