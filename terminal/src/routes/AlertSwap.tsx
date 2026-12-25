import { useEffect, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '../lib/api'
import { pairFromToken } from '../lib/quoteTokens'
import { usePair } from '../contexts/PairContext'
import { useTrading } from '../contexts/TradingContext'
import { SwapPanel } from '../components/trade/SwapPanel'
import { captureRef } from '../lib/attribution'
import { TerminalSkeletonText } from '../components/foundation'
import type { SwapToken } from '../types/api'

// Landing page for the alert deep link:
//   /terminal/alert-swap?alertId=<id>&token=<SYMBOL>&chain=<chain>[&side=buy|sell][&amount=<amt>]&ref=alert
// and for the Agent Desk's approved-trade handoff, which names both sides:
//   /terminal/alert-swap?from=<SYMBOL>&to=<SYMBOL>&chain=<chain>&side=buy|sell&amount=<amt>
//     [&token_address=<from contract>][&to_address=<to contract>]&ref=webmcp-desk
//
// `token` alone pairs the token against the chain's USDC. `from`+`to` set the
// exact pair the human approved, so a buy of a non-stable (ETH -> PEPE) lands
// as that pair and not as "buy ETH". `amount` is always in the `from` token,
// which is what SwapPanel's amount field means on both sides.
//
// This is a thin prefill wrapper around the EXISTING SwapPanel — it does not
// re-implement quoting, building, or signing. It only:
//   1. resolves the query params into SwapTokens (via the existing token
//      search endpoint),
//   2. writes that into PairContext/TradingContext exactly the way every other
//      "click a token to trade it" surface does (DiscoveryPanel, WatchlistPanel),
//   3. renders SwapPanel, which already gates on auth (shows WalletConnect when
//      unauthenticated) and already owns the sign flow via useExternalSwap.
//
// MONEY-PATH INVARIANT: this component MUST NEVER call buildSwap / executeSwap /
// executeExternalSwap on its own. It only ever pre-fills form state (selected
// pair, side, amount). The actual quote fetch + "Buy/Sell" tap inside SwapPanel
// remains the only path that leads to a signature — a URL can prefill a form,
// it can never sign a transaction. Do not add an auto-submit effect here.
export function AlertSwap() {
  const [searchParams] = useSearchParams()
  const { setSelectedPair } = usePair()
  const { setSide, setPendingSwapAmount } = useTrading()

  const alertId = searchParams.get('alertId')
  const fromSymbol = searchParams.get('from')
  const toSymbol = searchParams.get('to')
  // Legacy single-token form; `from` wins when both are present.
  const tokenSymbol = fromSymbol ?? searchParams.get('token')
  const chain = searchParams.get('chain')
  const side = searchParams.get('side')
  const amount = searchParams.get('amount')
  const ref = searchParams.get('ref')
  // MCP sign_url pins the exact contract/mint it quoted. When present, only an
  // exact address match may prefill: a shared ticker must never swap in a
  // different asset than the one the agent priced.
  const tokenAddress = searchParams.get('token_address')?.trim() || null
  // Deep links can land on a mounted app (client-side nav), so capture here too.
  useEffect(() => { captureRef(window.location.search) }, [searchParams])
  // Approved-trade handoff: both sides named. `to_address` pins the bought
  // token the way `token_address` pins the sold one.
  const exactPair = Boolean(fromSymbol && toSymbol && chain)
  const toAddress = searchParams.get('to_address')?.trim() || null

  // Resolve the symbol into a real SwapToken (address + decimals) the same way
  // the token selector does. Only runs when both token + chain are present —
  // a notify-only link (token+chain only, no side/amount) still works, it just
  // skips the side/amount prefill below.
  const tokenQuery = useQuery({
    queryKey: ['alert-swap-token', tokenAddress ?? tokenSymbol, chain],
    queryFn: () => api.searchTokens((tokenAddress ?? tokenSymbol) as string, chain as string),
    enabled: Boolean(tokenSymbol && chain),
    staleTime: 60_000,
  })
  const toQuery = useQuery({
    queryKey: ['alert-swap-token', toAddress ?? toSymbol, chain],
    queryFn: () => api.searchTokens((toAddress ?? toSymbol) as string, chain as string),
    enabled: exactPair,
    staleTime: 60_000,
  })

  const matchToken = (rows: SwapToken[] | undefined, address: string | null, symbol: string | null) =>
    address
      ? rows?.find((t) => t.address?.toLowerCase() === address.toLowerCase())
      : rows?.find((t) => t.symbol.toLowerCase() === symbol?.toLowerCase())
  // The "first search hit" fallback is for alert links only. An approved pair
  // that does not match exactly stays empty rather than land on another asset.
  const resolved: SwapToken | undefined =
    matchToken(tokenQuery.data, tokenAddress, tokenSymbol) ??
    (tokenAddress || exactPair ? undefined : tokenQuery.data?.[0])
  const resolvedTo: SwapToken | undefined = matchToken(toQuery.data, toAddress, toSymbol)

  // The form loads whatever sits at the link's ADDRESS; the link's symbol is
  // only a label anyone can write. So name the tokens by what was resolved, and
  // say so when the link called them something else.
  const ready = Boolean(resolved && (!exactPair || resolvedTo))
  const mislabeled = (
    [
      [tokenSymbol, resolved],
      [exactPair ? toSymbol : null, resolvedTo],
    ] as const
  ).filter(([label, token]) => label && token && token.symbol.toLowerCase() !== label.toLowerCase())

  // Apply the prefill exactly once per landing (guarded by a ref) so the user
  // is still free to edit the pair/side/amount afterwards without us stomping
  // their edits on every re-render.
  const appliedRef = useRef(false)
  useEffect(() => {
    if (appliedRef.current) return
    if (!resolved) return
    if (exactPair && !resolvedTo) return

    if (exactPair && resolvedTo) {
      // SwapPanel derives from/to from the side: buy pays quote for base,
      // sell pays base for quote. Place the approved tokens so that `from`
      // is what the human pays on either side.
      const pairSide = side === 'buy' ? 'buy' : 'sell'
      setSelectedPair(
        pairSide === 'buy'
          ? { base: resolvedTo, quote: resolved }
          : { base: resolved, quote: resolvedTo }
      )
      setSide(pairSide)
    } else {
      setSelectedPair(pairFromToken(resolved))
      if (side === 'buy' || side === 'sell') setSide(side)
    }
    if (amount) setPendingSwapAmount(amount)

    appliedRef.current = true
  }, [resolved, resolvedTo, exactPair, side, amount, setSelectedPair, setSide, setPendingSwapAmount])

  const resolving = tokenQuery.isFetching || (exactPair && toQuery.isFetching)
  const unresolved = !tokenQuery.isFetching && !resolved
    ? tokenSymbol
    : exactPair && !toQuery.isFetching && !resolvedTo
      ? toSymbol
      : null

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3">
      <div className="rounded border border-terminal-border bg-terminal-bg-secondary px-3 py-2">
        <p className="text-sm font-semibold text-terminal-text">Alert swap</p>
        <p className="text-xs text-terminal-text-secondary">
          {ready && exactPair
            ? `Review and confirm ${amount ? `${amount} ` : ''}${resolved?.symbol} → ${resolvedTo?.symbol} on ${chain}. Nothing is submitted until you tap Buy/Sell below.`
            : ready
              ? `Review and confirm your ${resolved?.symbol}${chain ? ` (${chain})` : ''} trade. Nothing is submitted until you tap Buy/Sell below.`
              : 'Review and confirm your trade. Nothing is submitted until you tap Buy/Sell below.'}
        </p>
        {ready && mislabeled.map(([label, token]) => (
          <p key={token?.address} role="alert" className="mt-1 text-xs text-bear">
            This link says {label}, but the token it loads is {token?.symbol} ({token?.address}). Check it is the one you want.
          </p>
        ))}
        {tokenSymbol && chain && resolving && (
          <TerminalSkeletonText lines={1} height={10} className="mt-1.5 max-w-[220px]" label="Resolving token" />
        )}
        {tokenSymbol && chain && !resolving && unresolved && (
          <p role="alert" className="mt-1 text-xs text-bear">
            Couldn't find {unresolved} on {chain} — pick the token manually below.
          </p>
        )}
        {alertId && (
          <p className="mt-1 text-[10px] text-terminal-text-muted">
            From alert #{alertId}{ref ? ` · ${ref}` : ''}
          </p>
        )}
      </div>

      <SwapPanel />
    </div>
  )
}
