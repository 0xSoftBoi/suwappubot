import { useNavigate } from 'react-router-dom'
import { BankShell } from '../../components/bank/BankShell'
import { Avatar, ListRow, Section, type IconName } from '../../components/bank/ui'

interface Item { icon: IconName; title: string; meta: string; to: string }
const GROUPS: Array<{ title: string; items: Item[] }> = [
  { title: 'Move money', items: [
    { icon: 'send', title: 'Send', meta: 'To a username, phone or address', to: '/bank/send' },
    { icon: 'receive', title: 'Receive', meta: 'Share your address or QR code', to: '/bank/receive' },
    { icon: 'convert', title: 'Convert', meta: 'Swap between your currencies', to: '/bank/convert' },
    { icon: 'addMoney', title: 'Add money', meta: 'From a bank or from crypto', to: '/bank/add' },
    { icon: 'cashOut', title: 'Cash out', meta: 'To a linked bank account', to: '/bank/cashout' },
    { icon: 'activity', title: 'All activity', meta: 'Everything in and out, by date', to: '/bank/activity' },
  ] },
  { title: 'Grow', items: [
    { icon: 'earn', title: 'Earn', meta: 'Put idle money in a vault', to: '/bank/earn' },
    { icon: 'borrow', title: 'Borrow', meta: 'Credit lines and repayments', to: '/bank/credit' },
  ] },
  { title: 'Spend', items: [{ icon: 'card', title: 'Cards', meta: 'Virtual cards with your limits', to: '/bank/cards' }] },
  { title: 'Get paid', items: [
    { icon: 'invoice', title: 'Invoices', meta: 'Payment links you send to be paid', to: '/bank/payments?tab=invoices' },
    { icon: 'bank', title: 'Escrow', meta: 'Hold funds until a job is done', to: '/bank/payments?tab=escrow' },
    { icon: 'earn', title: 'Streams', meta: 'Pay or get paid by the second', to: '/bank/payments?tab=streams' },
  ] },
  { title: 'Business', items: [
    { icon: 'people', title: 'Payroll', meta: 'Pay people in bulk', to: '/bank/payroll' },
    { icon: 'business', title: 'Business', meta: 'Treasury, approvals and members', to: '/bank/business' },
    { icon: 'agent', title: 'Agent payments', meta: 'Let AI agents pay within your limits', to: '/bank/agents' },
  ] },
  { title: 'Account', items: [
    { icon: 'privacy', title: 'Privacy', meta: 'Receive and find private payments', to: '/bank/privacy' },
    { icon: 'code', title: 'Developers', meta: 'Payment address, compliance, API keys', to: '/bank/developers' },
    { icon: 'settings', title: 'Settings', meta: 'Profile, limits and balance privacy', to: '/bank/settings' },
    { icon: 'terminal', title: 'Open Terminal', meta: 'Trading and markets', to: '/' },
  ] },
]

/** Every feature area, grouped, one tap away. Also the deep-linkable target of the home "More" action. */
export function More() {
  const nav = useNavigate()
  return (
    <BankShell title="More">
      <div className="pb-24 max-w-xl mx-auto w-full">
        {GROUPS.map((g) => (
          <Section key={g.title} title={g.title}>
            {g.items.map((i) => <ListRow key={i.to} leading={<Avatar icon={i.icon} />} title={i.title} meta={i.meta} chevron onClick={() => nav(i.to)} />)}
          </Section>
        ))}
      </div>
    </BankShell>
  )
}
