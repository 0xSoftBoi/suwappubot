import { useCallback, useEffect, useRef, useState } from 'react'
import { useConnect, useDisconnect, type Connector } from 'wagmi'
import { WALLETCONNECT_CONFIGURED } from '../../../lib/bankWalletConfig'
import { BANK_CONNECTOR } from '../../../lib/bankWagmi'
import { Button, ListRow, QRTile, Sheet } from '../ui'
import { useBankConnect } from './walletHooks'
import { isRejection } from './walletUtil'
import { safeIcon, staticMark } from './walletIcons'

type Kind = 'inj' | 'coinbase' | 'ledger' | 'wc'
type Def = { key: string; name: string; sub?: string; kind: Kind; ids: string[]; rdns?: string[]; tint: string; mono: string; wcFallback?: boolean; wcNote?: string }

/** Order is the product order. WalletConnect-backed rows use the one WalletConnect connector. */
const NAMED: Def[] = [
  { key: 'metamask', name: 'MetaMask', kind: 'inj', ids: [BANK_CONNECTOR.metamask], rdns: ['io.metamask', 'io.metamask.flask'], tint: '#E8831D', mono: 'M' },
  { key: 'coinbase', name: 'Coinbase Wallet', sub: 'Smart Wallet with a passkey', kind: 'coinbase', ids: [BANK_CONNECTOR.coinbase], tint: '#1652F0', mono: 'C' },
  { key: 'okx', name: 'OKX Wallet', kind: 'inj', ids: [BANK_CONNECTOR.okx], rdns: ['com.okex.wallet'], tint: '#2B2B2B', mono: 'O' },
  { key: 'bitget', name: 'Bitget Wallet', kind: 'inj', ids: [BANK_CONNECTOR.bitget], rdns: ['com.bitget.web3'], tint: '#00A8B5', mono: 'B' },
  { key: 'imtoken', name: 'imToken', sub: 'Inside the imToken app', kind: 'inj', ids: [BANK_CONNECTOR.imtoken], rdns: ['im.token'], tint: '#11C4D1', mono: 'i' },
  { key: 'ledger', name: 'Ledger', sub: 'Ledger Live or the extension', kind: 'ledger', ids: [BANK_CONNECTOR.ledger], tint: '#3A3A3A', mono: 'L' },
  { key: 'anchorage', name: 'Anchorage Digital', sub: 'Connect from Anchorage Digital via WalletConnect', kind: 'wc', ids: [], tint: '#1F3A5F', mono: 'A', wcNote: 'In Anchorage Digital, choose WalletConnect, then scan this code or paste the link.' },
  { key: 'ambire', name: 'Ambire', kind: 'inj', ids: [BANK_CONNECTOR.ambire], rdns: ['com.ambire.wallet'], tint: '#6000FF', mono: 'A', wcFallback: true },
  { key: 'wc', name: 'WalletConnect', sub: 'Other wallets', kind: 'wc', ids: [], tint: '#3B99FC', mono: 'W' },
]

type Row = { def: Def; connector?: Connector; via: 'inj' | 'wc' | 'none'; status: string; note?: string; enabled: boolean; icon?: string }

const PROVIDER_MISSING = /provider not found|not installed|ProviderNotFound/i

function describeError(e: unknown, name: string): string {
  const o = e as { code?: number; message?: string; name?: string; cause?: { code?: number; message?: string } }
  const code = o?.code ?? o?.cause?.code
  const msg = `${o?.message ?? ''} ${o?.cause?.message ?? ''}`
  if (isRejection(e)) return `You declined the connection in ${name}. Nothing was connected.`
  if (code === -32002 || /already (pending|processing)|request of type .* already pending/i.test(msg)) return `${name} already has a request waiting. Open it to approve or dismiss it, then try again.`
  if (/locked|unlock/i.test(msg)) return `${name} is locked. Unlock it, then try again.`
  if (PROVIDER_MISSING.test(`${o?.name} ${msg}`)) return `${name} isn't available in this browser.`
  return `Couldn't connect to ${name}. Try again.`
}

/** 32px rounded tile. The wallet's own announced icon (validated data URI) wins; else our inline mark; else a neutral monogram. */
function Tile({ icon, tint, mono, mark }: { icon?: string; tint: string; mono: string; mark?: string }) {
  const safe = safeIcon(icon)
  const inline = safe ? null : mark ? staticMark(mark) : null
  return (
    <span aria-hidden className="shrink-0 w-8 h-8 rounded-[10px] border border-[var(--bk-line)] grid place-items-center overflow-hidden" style={safe ? { background: 'var(--bk-sunk)' } : inline ? undefined : { background: tint }}>
      {safe ? <img src={safe} alt="" width={32} height={32} className="w-8 h-8 object-contain" referrerPolicy="no-referrer" /> : inline ? <span className="block w-full h-full">{inline}</span> : <span className="text-[14px] font-semibold text-white">{mono}</span>}
    </span>
  )
}

/**
 * The bank's own wallet picker (plain wagmi, no RainbowKit). Opens as a Sheet in the bank design system.
 * SECURITY: connecting only reads accounts; nothing is signed here. WalletConnect pairing links are shown and copied only on request.
 */
export default function WalletPicker({ onClose, onConnected }: { onClose: () => void; onConnected: () => void }) {
  const { connectors } = useConnect()
  const connect = useBankConnect()
  const { disconnect } = useDisconnect()
  const [installed, setInstalled] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [uri, setUri] = useState('')
  const [copied, setCopied] = useState(false)
  const attempt = useRef(0)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  // Which injected connectors have a live provider right now (EIP-6963 wallets announce late, so re-check once).
  useEffect(() => {
    let live = true
    const run = async () => {
      const next: Record<string, boolean> = {}
      await Promise.all(connectors.filter((c) => c.type === 'injected').map(async (c) => { try { next[c.id] = !!(await c.getProvider()) } catch { next[c.id] = false } }))
      if (live) setInstalled(next)
    }
    void run(); const t = setTimeout(run, 600)
    return () => { live = false; clearTimeout(t) }
  }, [connectors])

  const wcConnector = connectors.find((c) => c.id === BANK_CONNECTOR.walletConnect)
  const byId = (id: string) => connectors.find((c) => c.id === id)
  const claimed = new Set<string>(NAMED.flatMap((d) => [...d.ids, ...(d.rdns ?? [])]))

  const rows: Row[] = NAMED.map((def) => {
    const injectedC = (def.rdns ?? []).map(byId).find(Boolean) ?? def.ids.map(byId).find(Boolean)
    const icon = injectedC?.icon
    if (def.kind === 'wc') {
      const ok = WALLETCONNECT_CONFIGURED && !!wcConnector
      return { def, connector: wcConnector, via: 'wc', status: ok ? 'Open on your phone' : 'Unavailable', note: ok ? undefined : 'Needs WalletConnect setup', enabled: ok }
    }
    if (def.kind === 'coinbase' || def.kind === 'ledger') return { def, connector: injectedC, via: 'inj', status: def.kind === 'coinbase' ? 'Passkey' : 'Hardware', enabled: !!injectedC, icon }
    if (injectedC && installed[injectedC.id]) return { def, connector: injectedC, via: 'inj', status: 'Installed', enabled: true, icon }
    if (def.wcFallback && WALLETCONNECT_CONFIGURED && wcConnector) return { def, connector: wcConnector, via: 'wc', status: 'Open on your phone', enabled: true, icon }
    return { def, via: 'none', status: 'Not installed', note: def.key === 'imtoken' ? 'Open this page in imToken' : 'Not found in this browser.', enabled: false, icon }
  })
  // Any other EIP-6963 wallet, once (deduplicated by connector id = rdns).
  const others = connectors.filter((c) => c.type === 'injected' && !claimed.has(c.id) && !c.id.startsWith('bank.') && installed[c.id])
  const seen = new Set<string>()
  const extra = others.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)))

  const cancel = useCallback(() => { attempt.current++; setBusy(null); setUri(''); setError(''); disconnect() }, [disconnect])

  const start = async (c: Connector, key: string, def?: Def) => {
    if (busy) return
    const mine = ++attempt.current
    setError(''); setUri(''); setCopied(false); setBusy(key)
    const onMsg = (m: { type: string; data?: unknown }) => { if (m.type === 'display_uri' && typeof m.data === 'string' && attempt.current === mine) setUri(m.data) }
    c.emitter.on('message', onMsg)
    try {
      await connect(c)
      if (attempt.current !== mine) { disconnect(); return } // cancelled while the wallet was still answering: do not keep the connection
      if (alive.current) { setBusy(null); onConnected() }
    } catch (e) {
      if (attempt.current !== mine || !alive.current) return
      setBusy(null); setUri('')
      if (/already connected/i.test((e as Error)?.message ?? '')) { onConnected(); return }
      setError(describeError(e, def?.name ?? c.name))
    } finally { c.emitter.off('message', onMsg) }
  }

  const busyRow = rows.find((r) => r.def.key === busy)
  const showQr = !!busy && !!uri && busyRow?.via === 'wc'

  return (
    <Sheet title={showQr ? `Connect ${busyRow?.def.name === 'WalletConnect' ? 'with WalletConnect' : busyRow?.def.name}` : 'Connect a wallet'} onClose={() => { cancel(); onClose() }}>
      {showQr ? (
        <div className="flex flex-col items-center px-4 pb-4" data-testid="wallet-qr">
          <QRTile value={uri} label="WalletConnect pairing code" size={200} />
          <p className="mt-3 text-center text-[14px] leading-5 text-[var(--bk-ink-2)]">{busyRow?.def.wcNote ?? 'Scan this with your wallet app, or copy the link and open it on your phone.'}</p>
          <p className="mt-2 flex items-center gap-2 text-[14px] leading-5 text-[var(--bk-pending)]" role="status"><span aria-hidden className="w-3.5 h-3.5 rounded-full border-2 border-current border-r-transparent animate-spin" />Waiting for your wallet</p>
          <div className="mt-3 flex w-full gap-2">
            <Button variant="secondary" block onClick={() => { void navigator.clipboard?.writeText(uri).then(() => setCopied(true), () => {}) }}>{copied ? 'Link copied' : 'Copy link'}</Button>
            <Button variant="text" block onClick={cancel}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div data-testid="wallet-picker">
          <p className="px-4 pb-2 text-[14px] leading-5 text-[var(--bk-ink-2)]">Connecting only shares your address. Nothing is signed or moved until you sign in.</p>
          {error && <p role="alert" className="mx-4 mb-2 rounded-[var(--bk-r-control)] bg-[var(--bk-fail-wash)] px-3 py-2.5 text-[14px] leading-5 text-[var(--bk-fail)]">{error}</p>}
          <ul role="list">
            {rows.map((r) => {
              const here = busy === r.def.key
              return (
                <li key={r.def.key} className={r.enabled || here ? '' : 'opacity-60'} aria-disabled={!r.enabled}>
                  <ListRow
                    leading={<Tile icon={r.icon} tint={r.def.tint} mono={r.def.mono} mark={r.def.key} />}
                    title={r.def.name}
                    meta={here ? (r.def.kind === 'coinbase' ? 'Complete sign-in in the Coinbase window' : 'Check your wallet…') : r.note ?? r.def.sub}
                    trailing={here ? <span className="flex items-center gap-2"><span role="status" aria-label="Connecting" className="w-4 h-4 rounded-full border-2 border-[var(--bk-pending)] border-r-transparent animate-spin" /><button type="button" onClick={(ev) => { ev.stopPropagation(); cancel() }} className="bk-focus text-[13px] font-semibold text-[var(--bk-accent)]">Cancel</button></span> : <span className={`text-[13px] leading-[18px] ${r.status === 'Installed' ? 'text-[var(--bk-in)]' : 'text-[var(--bk-ink-2)]'}`}>{r.status}</span>}
                    onClick={r.enabled && r.connector && !busy ? () => void start(r.connector!, r.def.key, r.def) : undefined}
                  />
                </li>
              )
            })}
            {extra.map((c) => {
              const here = busy === c.id
              return (
                <li key={c.id}>
                  <ListRow
                    leading={<Tile icon={c.icon} tint="#444" mono={c.name.charAt(0).toUpperCase()} />}
                    title={c.name}
                    meta={here ? 'Check your wallet…' : undefined}
                    trailing={here ? <span className="flex items-center gap-2"><span role="status" aria-label="Connecting" className="w-4 h-4 rounded-full border-2 border-[var(--bk-pending)] border-r-transparent animate-spin" /><button type="button" onClick={(ev) => { ev.stopPropagation(); cancel() }} className="bk-focus text-[13px] font-semibold text-[var(--bk-accent)]">Cancel</button></span> : <span className="text-[13px] leading-[18px] text-[var(--bk-in)]">Installed</span>}
                    onClick={busy ? undefined : () => void start(c, c.id)}
                  />
                </li>
              )
            })}
          </ul>
          {!WALLETCONNECT_CONFIGURED && <p className="px-4 pt-3 pb-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Phone and QR connections need WalletConnect, which isn't set up for this site yet. Wallets installed in this browser work.</p>}
        </div>
      )}
    </Sheet>
  )
}
