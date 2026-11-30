import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, formatMinor } from '../../lib/bankApi'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { useFeatures, useSegments } from '../../hooks/bank/useBankDomains'
import { BankShell } from '../../components/bank/BankShell'
import { ErrorBox } from '../../components/bank/BankUI'
import { humanizeKey } from '../../components/bank/humanError'
import { Avatar, Button, ConfirmSheet, ErrorState, Icon, ListRow, Section, Sheet, SkeletonList, useHideBalances, AmountDisplay } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'

// Segment limits are fixed 6-decimal USD-equivalent units on the server (segments.ts), independent of the account's asset decimals.
const LIMIT_DECIMALS = 6
const usd = (m?: string) => `$${formatMinor(m, LIMIT_DECIMALS, { maxFrac: 2, minFrac: 2 })}`

export function BankSettings() {
  const nav = useNavigate()
  const accounts = useBankAccounts()
  const segments = useSegments()
  const qc = useQueryClient()
  const [hidden, setHidden] = useHideBalances()
  const [sel, setId] = useState('')
  const id = sel || accounts.data?.[0]?.id || ''
  const [seg, setSeg] = useState<string | null>(null)
  const [sheet, setSheet] = useState<null | 'account' | 'profile' | 'clear'>(null)
  const features = useFeatures(id || undefined)
  const acct = accounts.data?.find((a) => a.id === id)
  const current = features.data?.segment ?? null
  const titleOf = (s: string | null) => (s ? segments.data?.find((x) => x.segment === s)?.title ?? humanizeKey(s) : 'Default')
  const save = useMutation({
    mutationFn: (next: string | null) => bank.setSegment(id, next),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'features', id] }); setSeg(null); setSheet(null); a11yToast.success('Profile updated') },
  })
  const f = features.data
  return (
    <BankShell title="Settings">
      <div className="pb-24 max-w-xl min-[900px]:max-w-none mx-auto w-full pt-2">
        <Section title="Privacy">
          <ListRow leading={<Avatar icon={hidden ? 'eyeOff' : 'eye'} />} title="Hide balances" meta="Dots instead of amounts" onClick={() => setHidden(!hidden)}
            trailing={<span role="switch" aria-checked={hidden} className={`w-11 h-6 rounded-full p-0.5 transition-colors ${hidden ? 'bg-[var(--bk-accent)]' : 'bg-[var(--bk-line-strong)]'}`}><span className={`block w-5 h-5 rounded-full bg-[var(--bk-ink)] transition-transform ${hidden ? 'translate-x-5' : ''}`} /></span>} />
        </Section>

        <Section title="Account profile">
          {accounts.isError && <ErrorState what="Couldn't load your accounts." error={accounts.error} onRetry={() => void accounts.refetch()} />}
          {accounts.isLoading && <SkeletonList rows={2} />}
          <ListRow leading={<Avatar icon="bank" />} title={acct ? acct.label || acct.kind : 'Choose an account'} meta="Default account" chevron onClick={() => setSheet('account')} />
          <ListRow leading={<Avatar icon="user" />} title="Profile" meta="Features and limits" chevron onClick={() => id && setSheet('profile')} trailing={<span className="text-[15px] text-[var(--bk-ink-2)]">{id ? titleOf(seg ?? current) : 'None'}</span>} />
          {segments.isError && <ErrorBox error={segments.error} />}
          {seg !== null && seg !== current && <div className="px-4 pt-3"><Button block loading={save.isPending} onClick={() => save.mutate(seg || null)}>Apply profile</Button></div>}
          {save.isError && <div className="px-4"><ErrorBox error={save.error} /></div>}
        </Section>

        {id && features.isLoading && <SkeletonList rows={3} />}
        {id && features.isError && <ErrorState what="Couldn't load this account's features." error={features.error} onRetry={() => void features.refetch()} />}
        {f && (
          <>
            {Object.keys(f.features ?? {}).length > 0 && (
              <Section title="Features">
                {Object.entries(f.features ?? {}).map(([k, on]) => <ListRow key={k} title={humanizeKey(k)} trailing={<span className={`text-[15px] ${on ? 'text-[var(--bk-in)]' : 'text-[var(--bk-ink-3)]'}`}>{on ? 'On' : 'Off'}</span>} />)}
              </Section>
            )}
            {f.limits && (
              <Section title="Limits">
                <ListRow title="Per transaction" trailing={<span className="bk-num text-[15px]">{usd(f.limits.perTxMinor)}</span>} />
                <ListRow title="Per day" trailing={<span className="bk-num text-[15px]">{usd(f.limits.dailyMinor)}</span>} />
                <p className="px-4 pt-1 text-[13px] text-[var(--bk-ink-2)]">Limits are shown in US dollars.</p>
              </Section>
            )}
            {f.profile?.onboardingChecklist?.length ? (
              <Section title="Getting started">
                {f.profile.onboardingChecklist.map((c) => <ListRow key={c} leading={<Icon name="check" size={18} className="text-[var(--bk-ink-3)]" />} title={humanizeKey(c)} />)}
              </Section>
            ) : null}
            {current && <div className="mt-8 px-2"><Button variant="destructive" onClick={() => setSheet('clear')}>Clear profile</Button></div>}
          </>
        )}
        <Section title="About">
          <ListRow leading={<Avatar icon="terminal" />} title="Open Terminal" meta="Trading and markets" chevron onClick={() => nav('/')} />
        </Section>
      </div>

      {sheet === 'account' && (
        <Sheet title="Choose an account" onClose={() => setSheet(null)}>
          <div className="-mx-5">
            {(accounts.data ?? []).map((a) => (
              <ListRow key={a.id} leading={<Avatar text={a.label || a.kind} />} title={a.label || a.kind} meta={<AmountDisplay minor={a.balanceMinor} decimals={a.decimals} asset={a.asset} hidden={hidden} />} trailing={a.id === id ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} onClick={() => { setId(a.id); setSeg(null); setSheet(null) }} />
            ))}
          </div>
        </Sheet>
      )}
      {sheet === 'profile' && (
        <Sheet title="Choose a profile" onClose={() => setSheet(null)}>
          <div className="-mx-5">
            {(segments.data ?? []).map((s) => (
              <ListRow key={s.segment} leading={<Avatar text={s.title} />} title={s.title} trailing={(seg ?? current) === s.segment ? <Icon name="check" size={18} className="text-[var(--bk-accent)]" /> : undefined} onClick={() => { setSeg(s.segment); setSheet(null) }} />
            ))}
          </div>
        </Sheet>
      )}
      {sheet === 'clear' && (
        <ConfirmSheet title="Clear profile" confirmLabel="Clear profile" destructive submitting={save.isPending} onEdit={() => setSheet(null)} editLabel="Keep profile" onConfirm={() => save.mutate(null)}>
          <p className="text-[15px] leading-[22px] text-[var(--bk-ink-2)]">This account goes back to the default features and limits.</p>
        </ConfirmSheet>
      )}
    </BankShell>
  )
}
