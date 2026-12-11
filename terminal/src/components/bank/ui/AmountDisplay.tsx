import { amountParts, chainName, type Direction, type MoneyState } from './money'

type Size = 'hero' | 'lg' | 'md' | 'row'
const SIZE: Record<Size, { box: string; frac: string }> = {
  hero: { box: 'text-[44px] leading-[48px] font-medium tracking-[-0.03em]', frac: 'text-[24px] text-[var(--bk-ink-3)]' },
  lg: { box: 'text-[36px] leading-[40px] font-medium tracking-[-0.02em]', frac: 'text-[var(--bk-ink-2)]' },
  md: { box: 'text-[22px] leading-[28px] font-medium tracking-[-0.01em]', frac: 'text-[var(--bk-ink-2)]' },
  row: { box: 'text-[15px] leading-5 font-medium', frac: '' },
}

/** The only way a bank screen renders money. Display precision, sign, symbol and state colour are decided here. */
export function AmountDisplay({ minor, decimals, asset, chain, size = 'row', direction, state = 'done', full, hidden = false, className = '' }: {
  minor: string | null | undefined; decimals: number | null | undefined; asset?: string | null; chain?: string | null
  size?: Size; direction?: Direction; state?: MoneyState; full?: boolean; hidden?: boolean; className?: string
}) {
  // Large amounts are the ones being moved on review/result screens: never truncate them. Rows/hero balances stay at display precision.
  const p = amountParts(minor, decimals, asset, full ?? size === 'lg')
  const s = SIZE[size]
  if (!p) return <span className={`bk-num ${s.box} text-[var(--bk-ink-3)] ${className}`}>--</span>
  const sign = size === 'row' && direction ? (direction === 'in' ? '+' : '−') : ''
  const color = state === 'failed' ? 'text-[var(--bk-ink-3)] line-through' : state === 'pending' ? 'text-[var(--bk-ink-2)]' : direction === 'in' && size === 'row' ? 'text-[var(--bk-in)]' : size === 'hero' ? 'text-[var(--bk-cream)]' : 'text-[var(--bk-ink)]'
  const spoken = `${direction === 'in' ? 'plus ' : direction === 'out' ? 'minus ' : ''}${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''} ${asset ?? ''}${chain ? ' on ' + chainName(chain) : ''}`
  if (hidden) return <span className={`bk-num ${s.box} ${color} ${className}`} aria-label="Balance hidden">{p.symbol ?? ''}••••</span>
  return (
    <span className={`bk-num whitespace-nowrap ${s.box} ${color} ${className}`} aria-label={spoken.trim()}>
      <span aria-hidden>
        {sign}{p.symbol}{p.whole}
        {p.frac && <span className={s.frac}>.{p.frac}</span>}
        {p.code && <span className={`${s.frac} ml-[0.25em]`}>{p.code}</span>}
      </span>
    </span>
  )
}
