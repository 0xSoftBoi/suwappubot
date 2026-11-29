import { useEffect, useState } from 'react'
import { keepPreviousData } from '@tanstack/react-query'
import { useBankQuery as useQuery } from '../../hooks/bank/useBankQuery'
import { bank, type BankAccount } from '../../lib/bankApi'
import { useBankAssets } from '../../hooks/bank/useBankCore'
import { Icon, amountParts, chainName } from './ui'

/** Fee-model hint: which network is cheapest for this asset and amount (POST /chains/fee-model). Silent when the API cannot say. */
export function CheapestChainHint({ acct, amountMinor: typed }: { acct: BankAccount | undefined; amountMinor: string | null }) {
  const [amountMinor, setAmountMinor] = useState(typed)
  useEffect(() => { const t = setTimeout(() => setAmountMinor(typed), 350); return () => clearTimeout(t) }, [typed])
  const assets = useBankAssets()
  const chains = acct ? (assets.data ?? []).filter((a) => a.symbol === acct.asset).map((a) => a.chain) : []
  const q = useQuery({
    queryKey: ['bank', 'fee-model', acct?.asset, amountMinor, chains.join(',')],
    queryFn: async () => (await bank.feeModel({ asset: acct!.asset, amountMinor: amountMinor!, chains })).model,
    enabled: !!acct && !!amountMinor && chains.length > 0,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    retry: 0,
  })
  const m = q.data
  if (!acct || !m?.recommended) return null
  const rec = m.chains.find((c) => c.chain === m.recommended?.chain)
  const dec = assets.data?.find((a) => a.symbol === acct.asset && a.chain === m.recommended?.chain)?.decimals ?? null
  const same = m.recommended.chain === acct.chain
  const fee = rec?.feeMinor ? amountParts(rec.feeMinor, dec, acct.asset) : null
  const tiny = !!fee && fee.whole === '0' && /^0*$/.test(fee.frac)
  const feeText = !fee ? '' : tiny ? 'under 1 cent in fees' : `about ${fee.symbol ?? ''}${fee.whole}${fee.frac ? '.' + fee.frac : ''}${fee.code ? ' ' + fee.code : ''} in fees`
  return (
    <p className="mx-4 flex items-start gap-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]" role="status">
      <Icon name="check" size={16} className="shrink-0 mt-px text-[var(--bk-in)]" />
      <span className="min-w-0 break-words">
        {same ? `${chainName(acct.chain)} is the cheapest network for this amount.` : `Cheapest network for this amount: ${chainName(m.recommended.chain)}${feeText ? ` (${feeText})` : ''}.`} {m.recommended.reason}
      </span>
    </p>
  )
}
