import { useNewestSolanaPairs, useSnipeLaunches } from '../../hooks/useSnipe'
import { truncateAddress } from '../../lib/intelFormat'
import { TerminalButton, TerminalEmptyState, TerminalSkeletonRows } from '../foundation'
import { formatAge, formatSol } from './snipeFormat'

interface Row {
  mint: string
  name: string | null
  symbol: string | null
  seenAt: string
  detail: string
}

const PLATFORM_LABEL: Record<string, string> = {
  pump_fun: 'pump.fun',
  raydium: 'Raydium',
  pump_fun_migration: 'Moved to Raydium',
}

export function SnipeLaunches({ onSelect }: { onSelect: (mint: string) => void }) {
  const live = useSnipeLaunches(true)
  const launches = live.data?.detectorRunning ? live.data.launches : null
  const useLive = launches !== null
  // The detector may not run where this request lands. Fall back to real new
  // pairs instead of showing an empty "live" feed.
  const pairs = useNewestSolanaPairs(!live.isLoading && !useLive)
  const source = useLive ? live : pairs

  const rows: Row[] = launches
    ? launches.map((launch) => ({
        mint: launch.mint,
        name: launch.name,
        symbol: launch.symbol,
        seenAt: launch.detectedAt,
        detail: [
          PLATFORM_LABEL[launch.platform] ?? launch.platform,
          launch.liquiditySol === null ? null : `${formatSol(launch.liquiditySol)} liquidity`,
          launch.hasSocials ? null : 'no social links',
        ]
          .filter(Boolean)
          .join(' · '),
      }))
    : (pairs.data ?? []).map((token) => ({
        mint: token.address,
        name: token.name,
        symbol: token.symbol,
        seenAt: token.createdAt,
        detail:
          token.liquidityUsd > 0
            ? `$${Math.round(token.liquidityUsd).toLocaleString()} liquidity`
            : 'liquidity —',
      }))

  return (
    <section aria-label="New launches" className="min-w-0">
      <h3 className="text-[13px] font-semibold text-terminal-text">
        {useLive ? 'New launches' : 'New Solana pairs'}
      </h3>
      <p className="mb-2 mt-0.5 text-[11px] text-terminal-text-muted">
        {useLive
          ? 'Seen live on pump.fun and Raydium. Not checked for safety.'
          : 'From DexScreener, up to a day old. Not checked for safety.'}
      </p>

      {live.isLoading || source.isLoading ? (
        <TerminalSkeletonRows rows={5} columns={2} label="Loading launches" />
      ) : source.error ? (
        <TerminalEmptyState
          title="Couldn't load launches"
          description="You can still paste a token address."
          action={
            <TerminalButton size="sm" onClick={() => source.refetch()}>
              Retry
            </TerminalButton>
          }
        />
      ) : rows.length === 0 ? (
        <TerminalEmptyState
          title="No launches yet"
          description="New ones show up here. You can also paste a token address."
        />
      ) : (
        <ul className="max-h-[420px] divide-y divide-terminal-border overflow-y-auto">
          {rows.map((row) => (
            <li key={row.mint} className="flex min-h-11 items-center justify-between gap-2 py-1.5">
              <div className="min-w-0">
                <div className="truncate text-[13px] text-terminal-text">
                  <span className="font-semibold">{row.symbol || truncateAddress(row.mint)}</span>{' '}
                  <span className="text-terminal-text-muted">{row.name}</span>
                </div>
                <div className="truncate text-[11px] text-terminal-text-secondary">
                  {formatAge(row.seenAt)} ago · {row.detail}
                </div>
              </div>
              <TerminalButton
                variant="secondary"
                size="sm"
                className="min-h-9 shrink-0"
                aria-label={`Select ${row.symbol || truncateAddress(row.mint)}`}
                onClick={() => onSelect(row.mint)}
              >
                Select
              </TerminalButton>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
