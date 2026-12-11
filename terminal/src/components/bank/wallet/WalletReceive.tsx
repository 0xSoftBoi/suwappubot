import { useState } from 'react'
import { useBankSession } from '../../../hooks/bank/useBankSession'
import { QRBlock } from '../ui'
import { BANK_CHAIN_IDS } from '../../../lib/bankWalletConfig'
import { Notice, WalletPage } from './WalletKit'
import { useWalletBalances } from './walletTx'
import { networkName } from './walletUtil'

export function WalletReceive() {
  const s = useBankSession(); const bal = useWalletBalances()
  const [id, setId] = useState<number>(s.walletChainId ?? BANK_CHAIN_IDS[0])
  const addr = s.walletAddress
  const chain = bal.data?.chains.find((c) => c.chainId === id)
  const assets = chain?.assets.map((a) => a.asset) ?? []
  const name = networkName(id)
  return (
    <WalletPage title="Receive to your wallet">
      <p className="text-[14px] leading-5 text-[var(--bk-ink-2)]">This is your own wallet's address. Anyone can send to it; Suwappu doesn't hold what arrives.</p>
      <div role="tablist" aria-label="Network" className="mt-4 flex flex-wrap gap-2">
        {BANK_CHAIN_IDS.map((c) => <button key={c} role="tab" aria-selected={c === id} type="button" onClick={() => setId(c)} className={`bk-focus min-h-[44px] px-3 rounded-[var(--bk-r-control)] border text-[14px] font-semibold ${c === id ? 'border-[var(--bk-accent)] bg-[var(--bk-accent-wash)]' : 'border-[var(--bk-line-strong)]'}`}>{networkName(c)}</button>)}
      </div>
      {addr && <div className="mt-5" data-testid={`receive-${id}`}><QRBlock value={addr} address={addr} network={name} /></div>}
      <Notice tone="warn">Only send {assets.length ? assets.join(' or ') : 'tokens this wallet supports'} on {name}. Sending on another network, or a token you can't see in Your wallet, may be lost for good.</Notice>
    </WalletPage>
  )
}
