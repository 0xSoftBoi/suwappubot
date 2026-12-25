/** SOL amount without trailing zeros, or "—" when unknown. */
export function formatSol(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 6 })} SOL`
}

export function lamportsToSol(lamports: number): number {
  return lamports / 1_000_000_000
}

/** "12s", "4m", "3h", "2d" since an ISO time, or "—" when it can't be read. */
export function formatAge(iso: string | null | undefined): string {
  const seconds = iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 1000) : Number.NaN
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`
  return `${Math.floor(seconds / 86_400)}d`
}
