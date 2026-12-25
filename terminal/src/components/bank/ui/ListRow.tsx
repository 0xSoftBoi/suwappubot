import type { ReactNode } from 'react'
import { Icon, type IconName } from './Icon'
import { AmountDisplay } from './AmountDisplay'
import { StatusPill } from './StatusPill'
import { moneyState, type Direction } from './money'

export function Avatar({ text, icon }: { text?: string; icon?: IconName }) {
  return (
    <span aria-hidden className="shrink-0 w-10 h-10 rounded-[12px] bg-[var(--bk-sunk)] border border-[var(--bk-line)] grid place-items-center text-[15px] font-semibold text-[var(--bk-ink-2)]">
      {icon ? <Icon name={icon} size={20} /> : (text ?? '?').replace(/^@/, '').charAt(0).toUpperCase()}
    </span>
  )
}

/** 60px two-line row on canvas. Tap target is the whole row; hairline divider inset past the avatar. */
export function ListRow({ leading, title, meta, trailing, onClick, chevron = false }: { leading?: ReactNode; title: ReactNode; meta?: ReactNode; trailing?: ReactNode; onClick?: () => void; chevron?: boolean }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick} className={`bk-focus group w-full text-left flex items-center gap-3 min-h-[60px] px-4 ${onClick ? 'active:bg-[var(--bk-accent-wash)] hover:bg-[var(--bk-raised)] transition-colors' : ''}`}>
      {leading}
      <span className={`flex-1 min-w-0 flex items-center gap-3 self-stretch py-2.5 ${leading ? 'border-b border-[var(--bk-line)] group-last:border-b-0' : ''}`}>
        <span className="flex-1 min-w-0">
          <span className="block truncate text-[15px] leading-5 font-medium text-[var(--bk-ink)]">{title}</span>
          {meta && <span className="block truncate text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-0.5">{meta}</span>}
        </span>
        {trailing && <span className="shrink-0 flex flex-col items-end gap-1">{trailing}</span>}
        {chevron && <Icon name="chevron" size={18} className="shrink-0 text-[var(--bk-ink-3)]" />}
      </span>
    </Tag>
  )
}

export function TransactionRow({ title, meta, minor, decimals, asset, direction, status, avatar, icon, onClick, full }: {
  title: ReactNode; meta?: ReactNode; minor: string | null | undefined; decimals: number | null | undefined; asset?: string | null
  direction?: Direction; status?: string | null; avatar?: string; icon?: IconName; onClick?: () => void
  /** Full precision (sub-cent amounts must never render as 0.00). */
  full?: boolean
}) {
  const who = typeof title === 'string' ? title.replace(/^(To|From)\s+/, '') : '?'
  return (
    <ListRow
      onClick={onClick}
      leading={<Avatar text={avatar ?? who} icon={icon ?? (/^0x/i.test(who) ? 'link' : undefined)} />}
      title={title}
      meta={meta}
      trailing={<><AmountDisplay minor={minor} decimals={decimals} asset={asset} direction={direction} state={moneyState(status)} full={full} /><StatusPill status={status} /></>}
    />
  )
}

export function DateHeader({ children }: { children: ReactNode }) {
  return <h3 className="sticky top-0 z-[1] px-4 pt-5 pb-1.5 text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)] bg-[var(--bk-canvas)]">{children}</h3>
}

/** Section on canvas: sentence-case label, optional text action, no card. */
export function Section({ title, action, children }: { title?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-8 first:mt-0">
      {(title || action) && (
        <div className="flex items-center justify-between px-4 mb-1 min-h-[44px]">
          <h2 className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{title}</h2>
          <span className="[&_button]:text-[13px] [&_button]:-mr-2">{action}</span>
        </div>
      )}
      <div className="flex flex-col">{children}</div>
    </section>
  )
}
