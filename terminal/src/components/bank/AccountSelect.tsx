import { useState } from 'react'
import type { BankAccount } from '../../lib/bankApi'
import { humanizeKey } from './humanError'
import { AmountDisplay, Avatar, EmptyState, Icon, ListRow, Sheet, chainName } from './ui'

/** Person-readable account name: the label the user gave it, else its kind ("Checking"). */
export const accountName = (a: BankAccount) => a.label || humanizeKey(a.kind)
export const accountLabel = (a: BankAccount) => `${accountName(a)} · ${a.asset} on ${chainName(a.chain)}`

/** Picker sheet: one row per account with its balance. Picking an account closes the sheet. */
export function AccountPickerSheet({ title = 'Choose an account', accounts, value, exclude, onPick, onClose }: { title?: string; accounts: BankAccount[]; value: string; exclude?: string; onPick: (id: string) => void; onClose: () => void }) {
  const list = accounts.filter((a) => a.id !== exclude)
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
            trailing={<><AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} />{a.id === value && <Icon name="check" size={16} className="text-[var(--bk-accent)]" />}</>}
          />
        ))}
      </div>
    </Sheet>
  )
}

/** Tap target that shows the chosen account and its balance; opens the picker sheet. Same props as the old native select. */
export function AccountSelect({ accounts, value, onChange, exclude, placeholder = 'Select account', title }: { accounts: BankAccount[]; value: string; onChange: (id: string) => void; exclude?: string; placeholder?: string; title?: string }) {
  const [open, setOpen] = useState(false)
  const cur = accounts.find((a) => a.id === value)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className="bk-focus bk-press w-full min-h-[56px] flex items-center gap-3 px-3.5 py-2 text-left rounded-[var(--bk-r-control)] bg-[var(--bk-sunk)] border border-[var(--bk-line-strong)]">
        {cur ? (
          <>
            <span className="flex-1 min-w-0">
              <span className="block truncate text-[15px] leading-5 font-medium">{accountName(cur)}</span>
              <span className="block truncate text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{cur.asset} on {chainName(cur.chain)}</span>
            </span>
            <AmountDisplay minor={cur.balanceMinor} decimals={cur.decimals} asset={cur.asset} className="shrink-0" />
          </>
        ) : (
          <span className="flex-1 text-[15px] text-[var(--bk-ink-3)]">{placeholder}</span>
        )}
        <Icon name="chevron" size={16} className="shrink-0 rotate-90 text-[var(--bk-ink-3)]" />
      </button>
      {open && <AccountPickerSheet title={title} accounts={accounts} value={value} exclude={exclude} onPick={onChange} onClose={() => setOpen(false)} />}
    </>
  )
}
