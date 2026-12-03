import { useNavigate } from 'react-router-dom'
import { BankShell } from '../../components/bank/BankShell'
import { Avatar, ListRow, Section } from '../../components/bank/ui'
import { SessionBar } from '../../components/bank/WebAuth'
import { MORE_GROUPS } from '../../components/bank/nav'
import { InTelegramTag } from '../../components/bank/TelegramOnly'
import { isTelegramOnlyTarget, isWeb } from '../../lib/bankWebCapabilities'

/** Every feature area, grouped, one tap away. Also the deep-linkable target of the home "More" action. */
export function More() {
  const nav = useNavigate()
  return (
    <BankShell title="More">
      <div className="pb-24 max-w-xl min-[900px]:max-w-none mx-auto w-full">
        <SessionBar variant="card" />
        {MORE_GROUPS.map((g) => (
          <Section key={g.title} title={g.title}>
            {g.items.map((i) => <ListRow key={i.to} leading={<Avatar icon={i.icon} />} title={i.title} meta={i.meta} chevron trailing={isWeb() && isTelegramOnlyTarget(i.to) ? <InTelegramTag /> : undefined} onClick={() => nav(i.to)} />)}
          </Section>
        ))}
      </div>
    </BankShell>
  )
}
