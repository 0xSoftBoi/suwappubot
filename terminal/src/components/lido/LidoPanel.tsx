import { useQuery } from '@tanstack/react-query'
import { fetchLidoApr, fetchLidoStats, lidoStakeUrl, STETH_ADDRESS, STETH_DECIMALS } from '../../lib/lido'
import { useAuth } from '../../contexts/AuthContext'
import { compactUsd, NO_VALUE, percent } from '../../lib/format'
import { swapDeskPair, type VenueToken } from '../../lib/swapDeskChains'
import { useIsMobile } from '../../hooks/useIsMobile'
import { useVenueTrade } from '../../hooks/useVenueTrade'
import { TerminalEmptyState, TerminalSkeletonRows } from '../foundation'

// WETH on Ethereum mainnet — the quote leg for a stETH pair. A fixed constant
// rather than a lookup: both tokens' decimals are protocol-level facts (ERC-20
// 18dp), not something to trust an unreliable third-party field for.
const WETH: VenueToken = {
  symbol: 'WETH',
  address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  decimals: 18,
}

const STETH: VenueToken = {
  symbol: 'stETH',
  address: STETH_ADDRESS,
  decimals: STETH_DECIMALS,
}

const STETH_PAIR = swapDeskPair(1, STETH, WETH)

// Lido's own protocol venue: single-product stats (it's one liquid-staking
// pool, not a pool list like Curve's), sourced straight from Lido's public
// `eth-api.lido.fi` API — the same one stake.lido.fi's own UI calls.
export function LidoPanel() {
  const loadPair = useVenueTrade()
  const { isAuthenticated, signInWithWallet, signInWithGoogle } = useAuth()
  const isMobile = useIsMobile()

  const {
    data: stats,
    isLoading: statsLoading,
    isError: statsError,
    refetch: refetchStats,
  } = useQuery({
    queryKey: ['lido', 'stats'],
    queryFn: fetchLidoStats,
    staleTime: 60_000,
    gcTime: 10 * 60_000,
  })

  const { data: apr, isLoading: aprLoading } = useQuery({
    queryKey: ['lido', 'apr'],
    queryFn: fetchLidoApr,
    staleTime: 5 * 60_000,
    gcTime: 30 * 60_000,
  })

  const loading = statsLoading || aprLoading

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="lido-panel">
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {statsError ? (
          <TerminalEmptyState
            kicker="Load failed"
            title="Couldn't reach Lido's API"
            description="stake.lido.fi's own stats endpoint didn't respond."
            action={
              <button className="terminal-button px-3 py-1.5 text-xs" onClick={() => refetchStats()}>
                Retry
              </button>
            }
          />
        ) : loading ? (
          <TerminalSkeletonRows rows={4} />
        ) : (
          <>
            <div className="mb-4 flex flex-wrap items-center gap-3">
              <span className="text-lg font-semibold text-terminal-text">stETH</span>
              <span className="rounded-full border border-terminal-border px-1.5 py-0.5 text-[10px] text-terminal-text-muted">
                ethereum
              </span>
              <div className="ml-auto flex items-center gap-2">
                {STETH_PAIR && (
                  <button
                    onClick={() => loadPair(STETH_PAIR)}
                    className="terminal-button px-2.5 py-1 text-xs"
                    data-testid="lido-trade-button"
                  >
                    Trade
                  </button>
                )}
                <a
                  href={lidoStakeUrl()}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="terminal-button-secondary px-2.5 py-1 text-xs"
                >
                  Stake ↗
                </a>
              </div>
            </div>

            <div className={`grid gap-3 ${isMobile ? 'grid-cols-2' : 'grid-cols-4'}`}>
              <div className="rounded border border-terminal-border p-3">
                <div className="text-[10px] uppercase tracking-wide text-terminal-text-muted">
                  stETH market cap
                </div>
                <div className="tnum mt-1 text-lg text-terminal-text">
                  {compactUsd(stats?.marketCapUsd ?? null)}
                </div>
              </div>
              <div className="rounded border border-terminal-border p-3">
                <div className="text-[10px] uppercase tracking-wide text-terminal-text-muted">
                  Total staked
                </div>
                <div className="tnum mt-1 text-lg text-terminal-text">
                  {stats?.totalStakedEth != null
                    ? `${stats.totalStakedEth.toLocaleString(undefined, { maximumFractionDigits: 0 })} ETH`
                    : NO_VALUE}
                </div>
              </div>
              <div className="rounded border border-terminal-border p-3">
                <div className="text-[10px] uppercase tracking-wide text-terminal-text-muted">
                  7d SMA APR
                </div>
                <div className="tnum mt-1 text-lg text-terminal-text">
                  {percent(apr?.smaApr ?? null)}
                </div>
              </div>
              <div className="rounded border border-terminal-border p-3">
                <div className="text-[10px] uppercase tracking-wide text-terminal-text-muted">
                  Holders
                </div>
                <div className="tnum mt-1 text-lg text-terminal-text">
                  {stats?.uniqueHolders?.toLocaleString() ?? NO_VALUE}
                </div>
              </div>
            </div>

            {apr && apr.points.length > 0 && (
              <div className="mt-4" data-testid="lido-apr-series">
                <div className="mb-1 text-[10px] uppercase tracking-wide text-terminal-text-muted">
                  Daily APR (recent)
                </div>
                <div className="flex items-end gap-1" style={{ height: 48 }}>
                  {(() => {
                    const max = Math.max(...apr.points.map((p) => p.apr), 0.01)
                    return apr.points.map((p) => (
                      <div
                        key={p.timeUnix}
                        className="min-w-[6px] flex-1 rounded-t bg-terminal-accent/70"
                        style={{ height: `${Math.max(4, (p.apr / max) * 48)}px` }}
                        title={`${p.apr.toFixed(2)}%`}
                      />
                    ))
                  })()}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {!isAuthenticated && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 border-t border-terminal-border bg-terminal-bg-secondary/50 px-2 py-1.5"
          data-testid="lido-connect-cta"
        >
          <span className="text-xs text-terminal-text-secondary">Sign in to trade stETH from the swap desk:</span>
          <button onClick={() => void signInWithWallet()} className="terminal-button px-2.5 py-1 text-xs">
            Connect wallet
          </button>
          <button onClick={() => signInWithGoogle()} className="terminal-button-secondary px-2.5 py-1 text-xs">
            Continue with Google
          </button>
        </div>
      )}
      <div className="flex shrink-0 items-center px-2 py-1.5 border-t border-terminal-border">
        <div className="text-[10px] text-terminal-text-muted">Powered by Lido's public API</div>
      </div>
    </div>
  )
}
