import { useState } from 'react'
import type { BankAccount } from '../../lib/bankApi'
import { accountName, accountLabel } from './format'
import { AmountDisplay, Avatar, EmptyState, Icon, ListRow, Sheet, chainName } from './ui'

export { accountName, accountLabel }

/** Picker sheet: one row per account with its balance. Picking an account closes the sheet. */
export function AccountPickerSheet({ title = 'Choose an account', accounts, value, exclude, hideBalance = false, onPick, onClose }: { title?: string; accounts: BankAccount[]; value: string; exclude?: string; hideBalance?: boolean; onPick: (id: string) => void; onClose: () => void }) {
  const list = accounts.filter((a) => a.id !== exclude && a.selectable !== false)
  return (
    <Sheet title={title} onClose={onClose}>
      <div className="-mx-5 pb-2">
        {list.length === 0 && <EmptyState icon="bank" title="No account to choose" body="Open an account of this currency from the home screen first." />}
        {list.map((a) => (
          <ListRow
            key={a.id}
            onClick={() => { onPick(a.id); onClose() }}
            leading={<Avatar text={accountName(a)} />}
            title={accountName(a)}
            meta={`${a.asset} on ${chainName(a.chain)}`}
            trailing={<><AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} hidden={hideBalance} />{a.id === value && <Icon name="check" size={16} className="text-[var(--bk-accent)]" />}</>}
          />
        ))}
      </div>
    </Sheet>
  )
}

/** Tap target that shows the chosen account and its balance; opens the picker sheet. The one account picker for every bank screen. */
export function AccountSelect({ accounts, value, onChange, exclude, placeholder = 'Select account', title, label, hideBalance = false, className }: { accounts: BankAccount[]; value: string; onChange: (id: string) => void; exclude?: string; placeholder?: string; title?: string; label?: string; hideBalance?: boolean; className?: string }) {
  const [open, setOpen] = useState(false)
  const cur = accounts.find((a) => a.id === value)
  return (
    <div className={className}>
      {label && <span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">{label}</span>}
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className="bk-focus bk-press w-full min-h-[56px] flex items-center gap-3 px-3.5 py-2 text-left rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)]">
        {cur ? (
          <>
            <span className="flex-1 min-w-0">
              <span className="block truncate text-[15px] leading-5 font-medium">{accountName(cur)}</span>
              <span className="block truncate text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{cur.asset} on {chainName(cur.chain)}</span>
            </span>
            <AmountDisplay minor={cur.balanceMinor} decimals={cur.decimals} asset={cur.asset} hidden={hideBalance} className="shrink-0" />
          </>
        ) : (
          <span className="flex-1 text-[15px] text-[var(--bk-ink-3)]">{placeholder}</span>
        )}
        <Icon name="chevron" size={16} className="shrink-0 rotate-90 text-[var(--bk-ink-3)]" />
      </button>
      {open && <AccountPickerSheet title={title ?? label} accounts={accounts} value={value} exclude={exclude} hideBalance={hideBalance} onPick={onChange} onClose={() => setOpen(false)} />}
    </div>
  )
}

/** Same tap-row and sheet for any short list of choices (vendors, people, assets, weekdays). Replaces the native select. */
export function ChoiceSelect({ options, value, onChange, placeholder = 'Choose', title, label }: { options: Array<{ id: string; title: string; meta?: string }>; value: string; onChange: (id: string) => void; placeholder?: string; title?: string; label: string }) {
  const [open, setOpen] = useState(false)
  const cur = options.find((o) => o.id === value)
  return (
    <>
      <button type="button" aria-label={label} onClick={() => setOpen(true)} aria-haspopup="dialog" className="bk-focus bk-press w-full min-h-12 flex items-center gap-3 px-3.5 py-2 text-left rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)]">
        {cur ? <span className="flex-1 min-w-0 truncate text-[15px] leading-5 font-medium">{cur.title}{cur.meta && <span className="font-normal text-[var(--bk-ink-2)]"> · {cur.meta}</span>}</span> : <span className="flex-1 text-[15px] text-[var(--bk-ink-3)]">{placeholder}</span>}
        <Icon name="chevron" size={16} className="shrink-0 rotate-90 text-[var(--bk-ink-3)]" />
      </button>
      {open && (
        <Sheet title={title ?? label} onClose={() => setOpen(false)}>
          <div className="-mx-5 pb-2">
            {options.length === 0 && <EmptyState icon="bank" title="Nothing to choose yet" />}
            {options.map((o) => (
              <ListRow key={o.id} onClick={() => { onChange(o.id); setOpen(false) }} title={o.title} meta={o.meta} trailing={o.id === value ? <Icon name="check" size={16} className="text-[var(--bk-accent)]" /> : undefined} />
            ))}
          </div>
        </Sheet>
      )}
    </>
  )
}
