import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, BankApiError, formatMinor, isNotAvailable, parseToMinor, str, type Card as BankCard, type CardRules } from '../../lib/bankApi'
import { useCardAuths, useCardDetail, useCards, useCardTxs } from '../../hooks/bank/useBankDomains'
import { BankPage, ErrorBox, Field, Input } from '../../components/bank/BankUI'
import { AmountInput as TextAmount } from '../../components/bank/Amount'
import { ConfirmSheet } from '../../components/bank/ConfirmSheet'
import { humanizeKey } from '../../components/bank/humanError'
import { IssueCard } from '../../components/bank/IssueCard'
import { RevealCard } from '../../components/bank/RevealCard'
import { QState, TokenField, type Token } from '../../components/bank/GrowSpend'
import { moneyText } from '../../components/bank/format'
import { ActionRow, AmountDisplay, Avatar, Button, DateHeader, EmptyState, ErrorState, Icon, ListRow, Section, Segmented, Sheet, SkeletonList, Skeleton, StatusPill, TabBar, fiatSymbol, groupByDate, inputClass, rowTime, useMainButton } from '../../components/bank/ui'
import { a11yToast } from '@/lib/a11yToast'

// ---------------------------------------------------------------- readable rules

const MCC_NAMES: Array<[number, number, string]> = [
  [3000, 3299, 'airlines'], [4511, 4511, 'airlines'], [3300, 3499, 'car rental'], [3500, 3999, 'hotels'], [7011, 7011, 'hotels'],
  [5811, 5814, 'restaurants'], [5411, 5422, 'grocery stores'], [5541, 5542, 'gas stations'], [5912, 5912, 'pharmacies'], [7995, 7995, 'gambling'],
  [5964, 5969, 'direct marketing'], [4121, 4121, 'taxis and ride share'], [4111, 4131, 'public transport'], [5311, 5399, 'department stores'],
  [5815, 5818, 'digital goods'], [5734, 5734, 'software'], [4814, 4899, 'telecom and streaming'], [7832, 7841, 'cinemas'], [6010, 6012, 'financial services'], [6051, 6051, 'crypto and cash'],
]
const nameForMcc = (t: string): string => {
  const m = /^(\d{4})(?:\s*-\s*(\d{4}))?$/.exec(t.trim())
  if (!m) return t
  const lo = Number(m[1]), hi = Number(m[2] ?? m[1])
  const hit = MCC_NAMES.find(([a, b]) => lo >= a && hi <= b)
  return hit ? hit[2] : `category ${t.trim()}`
}
const PRESETS = [
  { label: 'Airlines', codes: ['3000-3299'] }, { label: 'Hotels', codes: ['3500-3999', '7011'] }, { label: 'Restaurants', codes: ['5811-5814'] },
  { label: 'Groceries', codes: ['5411-5422'] }, { label: 'Fuel', codes: ['5541', '5542'] }, { label: 'Gambling', codes: ['7995'] }, { label: 'Direct marketing', codes: ['5964-5969'] },
]
const countryName = (c: string) => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(c.toUpperCase()) ?? c } catch { return c } }
const uniq = (a: string[]) => [...new Set(a)]
const andList = (a: string[]) => (a.length <= 1 ? a[0] ?? '' : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`)
const csv = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean)
const join = (a?: string[]) => (a ?? []).join(', ')

const utc = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00Z`)
function dateRange(start: string, end: string): string {
  const a = utc(start), b = utc(end)
  const f = (d: Date, o: Intl.DateTimeFormatOptions) => d.toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' })
  if (a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth()) return `${f(a, { day: 'numeric' })}–${f(b, { day: 'numeric', month: 'short' })}`
  const y = a.getUTCFullYear() !== b.getUTCFullYear()
  return `${f(a, { day: 'numeric', month: 'short', year: y ? 'numeric' : undefined })} – ${f(b, { day: 'numeric', month: 'short', year: y ? 'numeric' : undefined })}`
}

interface Vals { perTx: string; daily: string; start: string; end: string; mccAllow: string; mccBlock: string; merchAllow: string; merchBlock: string; cAllow: string; cBlock: string }
type Win = { start: string; end: string; timezone?: string }
const winOf = (r: CardRules) => ((r as { activeWindows?: Win[] }).activeWindows ?? [])[0]

function readVals(r: CardRules, decimals: number): Vals {
  const capIn = (m?: string) => (m ? formatMinor(m, decimals, { minFrac: 0, maxFrac: decimals }).replace(/,/g, '') : '')
  const w = winOf(r)
  return { perTx: capIn(r.perTxCapMinor), daily: capIn(r.dailyCapMinor), start: w?.start?.slice(0, 10) ?? '', end: w?.end?.slice(0, 10) ?? '', mccAllow: join(r.mccAllow), mccBlock: join(r.mccBlock), merchAllow: join(r.merchantAllow), merchBlock: join(r.merchantBlock), cAllow: join(r.countryAllow), cBlock: join(r.countryBlock) }
}

/** Same rules builder as before: caps and the window are only rewritten when edited, otherwise stored values round-trip untouched. */
function buildRules(r: CardRules, decimals: number, v: Vals, v0: Vals): { rules?: CardRules; error?: string } {
  const out: Record<string, unknown> = { ...r }
  for (const k of ['mccAllow', 'mccBlock', 'merchantAllow', 'merchantBlock', 'countryAllow', 'countryBlock']) delete out[k]
  for (const [val, val0, k, f] of [[v.perTx, v0.perTx, 'Per-purchase limit', 'perTxCapMinor'], [v.daily, v0.daily, 'Daily limit', 'dailyCapMinor']] as const) {
    if (val === val0) continue
    if (!val.trim()) { delete out[f]; continue }
    const mn = parseToMinor(val, decimals)
    if (!mn || !/^\d+$/.test(mn)) return { error: `${k} is not a valid amount.` }
    out[f] = mn
  }
  if (v.start !== v0.start || v.end !== v0.end) {
    delete out.activeWindows
    if ((v.start && !v.end) || (!v.start && v.end)) return { error: 'Set both a start and an end date, or neither.' }
    if (v.start && v.end) out.activeWindows = [{ start: v.start, end: v.end, timezone: 'UTC' }]
  }
  if (csv(v.mccAllow).length) out.mccAllow = csv(v.mccAllow)
  if (csv(v.mccBlock).length) out.mccBlock = csv(v.mccBlock)
  if (csv(v.merchAllow).length) out.merchantAllow = csv(v.merchAllow)
  if (csv(v.merchBlock).length) out.merchantBlock = csv(v.merchBlock)
  if (csv(v.cAllow).length) out.countryAllow = csv(v.cAllow).map((c) => c.toUpperCase())
  if (csv(v.cBlock).length) out.countryBlock = csv(v.cBlock).map((c) => c.toUpperCase())
  return { rules: out as CardRules }
}

const merchantName = (m: string) => m.replace(/^id:/, 'Merchant ')
const asset = (ccy?: string) => (ccy ?? 'USD').toUpperCase()

/** "Works 3-10 Dec, only at airlines and hotels, up to $200 per purchase" as separate clauses. */
function describeRules(r: CardRules, decimals: number, ccy?: string): string[] {
  const parts: string[] = []
  const w = winOf(r)
  parts.push(w?.start && w?.end ? `Works ${dateRange(w.start, w.end)}` : 'Works any day')
  const allowCat = uniq(csv(join(r.mccAllow)).map(nameForMcc)), allowMer = (r.merchantAllow ?? []).map(merchantName), allowCtry = (r.countryAllow ?? []).map(countryName)
  if (allowCat.length) parts.push(`only at ${andList(allowCat)}`)
  if (allowMer.length) parts.push(`only with ${andList(allowMer)}`)
  if (allowCtry.length) parts.push(`only in ${andList(allowCtry)}`)
  if (!allowCat.length && !allowMer.length && !allowCtry.length) parts.push('works anywhere')
  const blockAll = [...uniq((r.mccBlock ?? []).map(nameForMcc)), ...(r.merchantBlock ?? []).map(merchantName), ...(r.countryBlock ?? []).map(countryName)]
  if (blockAll.length) parts.push(`blocked at ${andList(blockAll)}`)
  const a = asset(ccy)
  if (r.perTxCapMinor) parts.push(`up to ${moneyText(r.perTxCapMinor, decimals, a, true)} per purchase`)
  if (r.dailyCapMinor) parts.push(`${moneyText(r.dailyCapMinor, decimals, a, true)} a day`)
  if (r.weeklyCapMinor) parts.push(`${moneyText(r.weeklyCapMinor, decimals, a, true)} a week`)
  if (r.monthlyCapMinor) parts.push(`${moneyText(r.monthlyCapMinor, decimals, a, true)} a month`)
  return parts
}

const REASON: Record<string, string> = {
  mcc_blocked: 'That type of business is blocked', mcc_not_allowed: 'That type of business is not on the allowed list', merchant_blocked: 'That merchant is blocked', merchant_not_allowed: 'That merchant is not on the allowed list',
  country_blocked: 'Purchases in that country are blocked', country_not_allowed: 'Purchases in that country are not allowed', per_tx_cap_exceeded: 'It is over the per-purchase limit', daily_cap_exceeded: 'It would pass the daily limit',
  outside_active_window: 'The card is not active on that date', card_frozen: 'The card is frozen', insufficient_funds: 'There is not enough money in the account', card_canceled: 'The card is cancelled',
}
function plainReason(x: unknown): string | null {
  const s = typeof x === 'string' ? x : x && typeof x === 'object' ? str((x as Record<string, unknown>).message) ?? str((x as Record<string, unknown>).reason) ?? str((x as Record<string, unknown>).code) : undefined
  if (!s) return null
  const k = s.toLowerCase()
  if (REASON[k]) return REASON[k]
  if (/^[A-Za-z0-9_]+$/.test(s) && /_/.test(s)) return humanizeKey(s)
  return s
}

// ---------------------------------------------------------------- card visual

function Stem() {
  return (
    <svg aria-hidden viewBox="0 0 64 64" className="absolute right-5 top-[38%] w-14 h-14 opacity-10 text-[var(--bk-accent)]" fill="currentColor">
      <circle cx="32" cy="38" r="20" /><path d="M32 18c0-6 3-10 8-12-1 6-3 9-8 12z" /><path d="M32 18c-4-1-8-4-10-8 5 0 9 3 10 8z" />
    </svg>
  )
}

function CardFace({ card }: { card: BankCard }) {
  const dead = card.status === 'frozen' || card.status === 'canceled'
  const exp = card.expMonth && card.expYear ? `${String(card.expMonth).padStart(2, '0')}/${String(card.expYear).slice(-2)}` : null
  return (
    <div className={`relative aspect-[1.586] w-full rounded-[var(--bk-r-surface)] bg-[var(--bk-raised)] shadow-[inset_0_0_0_1px_var(--bk-line-strong)] p-5 flex flex-col justify-between overflow-hidden ${dead ? 'grayscale' : ''}`}>
      <Stem />
      <div className="flex items-start justify-between gap-3 relative">
        <div className="min-w-0"><p className="truncate text-[17px] leading-6 font-semibold">{card.label || (card.type === 'physical' ? 'Physical card' : 'Virtual card')}</p><p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{card.type === 'physical' ? 'Physical' : 'Virtual'}</p></div>
        {(card.status === 'frozen' || card.status === 'canceled') && <StatusPill status={card.status === 'frozen' ? 'frozen' : 'canceled'} />}
      </div>
      <div className="relative">
        <p className="bk-mono text-[15px] leading-5 tracking-[0.12em] text-[var(--bk-ink-2)]" aria-label={card.last4 ? `Card ending ${card.last4}` : 'Card number hidden'}>&bull;&bull;&bull;&bull; {card.last4 && /^\d{4}$/.test(card.last4) ? card.last4 : <>&bull;&bull;&bull;&bull;</>}</p>
        <div className="flex items-end justify-between mt-2"><p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{exp ? `Expires ${exp}` : ' '}</p><p className="text-[13px] leading-[18px] font-semibold uppercase tracking-[0.08em]">{card.brand ?? ''}</p></div>
      </div>
    </div>
  )
}

function Carousel({ cards, sel, onSel, onNew }: { cards: BankCard[]; sel: string; onSel: (id: string) => void; onNew: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const idx = Math.max(0, cards.findIndex((c) => c.id === sel))
  return (
    <div>
      <div
        ref={ref} aria-label="Your cards"
        onScroll={(e) => { const el = e.currentTarget; const w = (el.firstElementChild as HTMLElement | null)?.offsetWidth ?? el.clientWidth; const i = Math.round(el.scrollLeft / (w + 12)); const c = cards[Math.min(i, cards.length - 1)]; if (c && c.id !== sel) onSel(c.id) }}
        className="flex gap-3 overflow-x-auto snap-x snap-mandatory px-4 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {cards.map((c) => <button key={c.id} type="button" aria-label={c.label || 'Card'} aria-current={c.id === sel} onClick={() => onSel(c.id)} className="bk-focus shrink-0 w-[85%] snap-center text-left"><CardFace card={c} /></button>)}
        <button type="button" onClick={onNew} className="bk-focus shrink-0 w-[42%] snap-center aspect-[1.586] self-start rounded-[var(--bk-r-surface)] border border-dashed border-[var(--bk-line-strong)] grid place-items-center text-[var(--bk-ink-2)]">
          <span className="flex flex-col items-center gap-1 text-[13px] font-medium"><Icon name="plus" />New card</span>
        </button>
      </div>
      {cards.length > 5 && <p className="pt-3 text-center text-[12px] leading-4 text-[var(--bk-ink-2)] bk-num" aria-live="polite">{idx + 1} of {cards.length}</p>}
      {cards.length > 1 && cards.length <= 5 && <div className="flex justify-center gap-1.5 pt-3" aria-hidden>{cards.map((c, k) => <span key={c.id} className={`h-1.5 rounded-full transition-all ${k === idx ? 'w-4 bg-[var(--bk-ink-2)]' : 'w-1.5 bg-[var(--bk-line-strong)]'}`} />)}</div>}
    </div>
  )
}

// ---------------------------------------------------------------- controls

/** Sheet with Save as Telegram's MainButton (in-sheet button outside Telegram). */
function SaveSheet({ title, onClose, canSave, saving, onSave, label = 'Save', error, children }: { title: string; onClose: () => void; canSave: boolean; saving: boolean; onSave: () => void; label?: string; error?: ReactNode; children: ReactNode }) {
  const native = useMainButton({ text: saving ? 'Saving' : label, onClick: onSave, enabled: canSave, loading: saving })
  return (
    <Sheet title={title} onClose={onClose} dismissible={!saving} footer={native ? undefined : <Button block disabled={!canSave} loading={saving} onClick={onSave}>{label}</Button>}>
      {children}
      {error}
    </Sheet>
  )
}

const dateField = `${inputClass} [color-scheme:dark] bk-num`

function Controls({ card, decimals, ccy }: { card: BankCard; decimals: number; ccy?: string }) {
  const qc = useQueryClient()
  const r = card.rules ?? {}
  const v0 = readVals(r, decimals)
  const [sheet, setSheet] = useState<'caps' | 'dates' | 'where' | 'test' | null>(null)
  const save = useMutation({
    mutationFn: (rules: CardRules) => bank.setCardRules(card.id, rules),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'cards'] }); void qc.invalidateQueries({ queryKey: ['bank', 'card'] }); a11yToast.success('Rules saved'); setSheet(null) },
  })
  const open = (s: typeof sheet) => { save.reset(); setSheet(s) }
  const a = asset(ccy)
  const capMeta = [r.perTxCapMinor && `${moneyText(r.perTxCapMinor, decimals, a, true)} per purchase`, r.dailyCapMinor && `${moneyText(r.dailyCapMinor, decimals, a, true)} a day`].filter(Boolean).join(' · ') || 'No limits set'
  const w = winOf(r)
  const nAllow = csv(join(r.mccAllow)).length + (r.merchantAllow?.length ?? 0) + (r.countryAllow?.length ?? 0)
  const nBlock = csv(join(r.mccBlock)).length + (r.merchantBlock?.length ?? 0) + (r.countryBlock?.length ?? 0)
  const whereMeta = nAllow || nBlock ? [nAllow && `${nAllow} allowed`, nBlock && `${nBlock} blocked`].filter(Boolean).join(' · ') : 'Anywhere'
  return (
    <>
      <div className="px-4 pt-5">
        <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Right now this card</p>
        <p className="mt-1 text-[17px] leading-6 font-medium">{describeRules(r, decimals, ccy).map((p, i) => <span key={i}>{i > 0 && <span className="text-[var(--bk-ink-3)]"> &middot; </span>}{p}</span>)}</p>
      </div>
      <Section title="Set the rules">
        <ListRow onClick={() => open('caps')} leading={<Avatar icon="cashOut" />} title="Spending limits" meta={capMeta} chevron />
        <ListRow onClick={() => open('dates')} leading={<Avatar icon="clock" />} title="Active dates" meta={w?.start && w?.end ? dateRange(w.start, w.end) : 'Any day'} chevron />
        <ListRow onClick={() => open('where')} leading={<Avatar icon="link" />} title="Where it works" meta={whereMeta} chevron />
        <ListRow onClick={() => open('test')} leading={<Avatar icon="check" />} title="Test a purchase" meta="See if a purchase would go through" chevron />
      </Section>

      {sheet === 'caps' && <CapsSheet decimals={decimals} ccy={ccy} v0={v0} r={r} save={save} onClose={() => setSheet(null)} />}
      {sheet === 'dates' && <DatesSheet decimals={decimals} v0={v0} r={r} save={save} onClose={() => setSheet(null)} />}
      {sheet === 'where' && <WhereSheet decimals={decimals} v0={v0} r={r} save={save} onClose={() => setSheet(null)} />}
      {sheet === 'test' && <TestSheet card={card} decimals={decimals} ccy={ccy} rules={buildRules(r, decimals, v0, v0).rules} onClose={() => setSheet(null)} />}
    </>
  )
}

type SaveM = { mutate: (r: CardRules) => void; isPending: boolean; isError: boolean; error: unknown }
interface SheetProps { decimals: number; v0: Vals; r: CardRules; save: SaveM; onClose: () => void }

function CapsSheet({ decimals, ccy, v0, r, save, onClose }: SheetProps & { ccy?: string }) {
  const [perTx, setPerTx] = useState(v0.perTx)
  const [daily, setDaily] = useState(v0.daily)
  const built = buildRules(r, decimals, { ...v0, perTx, daily }, v0)
  return (
    <SaveSheet title="Spending limits" onClose={onClose} canSave={!!built.rules} saving={save.isPending} onSave={() => built.rules && save.mutate(built.rules)}
      error={<>{built.error && <p className="text-[13px] leading-[18px] text-[var(--bk-fail)] mt-3">{built.error}</p>}{save.isError && <div className="mt-3"><ErrorBox error={save.error} /></div>}</>}>
      <div className="space-y-4">
        <Field label={`Most per purchase${ccy ? ` (${asset(ccy)})` : ''}`} hint="Purchases above this are declined. Leave empty for no limit."><TextAmount value={perTx} onChange={setPerTx} symbol={fiatSymbol(asset(ccy)) ? undefined : asset(ccy)} decimals={decimals} ariaLabel="Most per purchase" /></Field>
        <Field label={`Most per day${ccy ? ` (${asset(ccy)})` : ''}`} hint="Total across all purchases in a day."><TextAmount value={daily} onChange={setDaily} symbol={fiatSymbol(asset(ccy)) ? undefined : asset(ccy)} decimals={decimals} ariaLabel="Most per day" /></Field>
      </div>
    </SaveSheet>
  )
}

function DatesSheet({ decimals, v0, r, save, onClose }: SheetProps) {
  const [start, setStart] = useState(v0.start)
  const [end, setEnd] = useState(v0.end)
  const built = buildRules(r, decimals, { ...v0, start, end }, v0)
  return (
    <SaveSheet title="Active dates" onClose={onClose} canSave={!!built.rules} saving={save.isPending} onSave={() => built.rules && save.mutate(built.rules)}
      error={<>{built.error && <p className="text-[13px] leading-[18px] text-[var(--bk-fail)] mt-3">{built.error}</p>}{save.isError && <div className="mt-3"><ErrorBox error={save.error} /></div>}</>}>
      <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mb-4">The card only works between these dates. Dates are in UTC. Leave both empty for any day.</p>
      <div className="grid grid-cols-2 gap-3">
        <Field label="From"><input type="date" className={dateField} value={start} onChange={(e) => setStart(e.target.value)} /></Field>
        <Field label="Until"><input type="date" className={dateField} value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} /></Field>
      </div>
      {(start || end) && <div className="mt-1"><Button variant="text" className="!px-0" onClick={() => { setStart(''); setEnd('') }}>Clear dates</Button></div>}
    </SaveSheet>
  )
}

function WhereSheet({ decimals, v0, r, save, onClose }: SheetProps) {
  const [pane, setPane] = useState<'cat' | 'mer' | 'ctry'>('cat')
  const [v, setV] = useState({ mccAllow: v0.mccAllow, mccBlock: v0.mccBlock, merchAllow: v0.merchAllow, merchBlock: v0.merchBlock, cAllow: v0.cAllow, cBlock: v0.cBlock })
  const set = (k: keyof typeof v) => (x: string) => setV((p) => ({ ...p, [k]: x }))
  const built = buildRules(r, decimals, { ...v0, ...v }, v0)
  const cat = (t: string): Token => ({ id: t, title: nameForMcc(t).replace(/^./, (c) => c.toUpperCase()), meta: /^category/.test(nameForMcc(t)) ? undefined : `Code ${t}` })
  const ctry = (t: string): Token => ({ id: t, title: countryName(t), meta: t.toUpperCase() })
  return (
    <SaveSheet title="Where it works" onClose={onClose} canSave={!!built.rules} saving={save.isPending} onSave={() => built.rules && save.mutate(built.rules)}
      error={<>{built.error && <p className="text-[13px] leading-[18px] text-[var(--bk-fail)] mt-3">{built.error}</p>}{save.isError && <div className="mt-3"><ErrorBox error={save.error} /></div>}</>}>
      <Segmented label="What to limit" value={pane} onChange={setPane} options={[{ id: 'cat', label: 'Categories' }, { id: 'mer', label: 'Merchants' }, { id: 'ctry', label: 'Countries' }]} />
      <div className="mt-5 space-y-6">
        {pane === 'cat' && (
          <>
            <TokenField label="Only allow" hint="Leave empty to allow every category. Codes or ranges like 3000-3299 work." value={v.mccAllow} onChange={set('mccAllow')} describe={cat} presets={PRESETS} placeholder="Add a code, like 5812" inputMode="numeric" />
            <TokenField label="Always block" value={v.mccBlock} onChange={set('mccBlock')} describe={cat} placeholder="Add a code, like 7995" inputMode="numeric" />
          </>
        )}
        {pane === 'mer' && (
          <>
            <TokenField label="Only allow" hint="The name must match exactly what the card network sends. For a reliable match use a merchant id with the id: prefix, like id:acct_123. Leave empty to allow all." value={v.merchAllow} onChange={set('merchAllow')} describe={(t) => ({ id: t, title: merchantName(t) })} placeholder="Merchant name or id:..." />
            <TokenField label="Always block" value={v.merchBlock} onChange={set('merchBlock')} describe={(t) => ({ id: t, title: merchantName(t) })} placeholder="Merchant name or id:..." />
          </>
        )}
        {pane === 'ctry' && (
          <>
            <TokenField label="Only allow" hint="Two-letter country codes, like US or GB." value={v.cAllow} onChange={set('cAllow')} describe={ctry} normalize={(s) => s.toUpperCase()} placeholder="US" />
            <TokenField label="Always block" value={v.cBlock} onChange={set('cBlock')} describe={ctry} normalize={(s) => s.toUpperCase()} placeholder="US" />
          </>
        )}
      </div>
    </SaveSheet>
  )
}

function TestSheet({ card, decimals, ccy, rules, onClose }: { card: BankCard; decimals: number; ccy?: string; rules?: CardRules; onClose: () => void }) {
  const [amt, setAmt] = useState('')
  const [merch, setMerch] = useState('')
  const [mcc, setMcc] = useState('')
  const [country, setCountry] = useState('')
  const sim = useMutation({
    mutationFn: () => bank.simulateCard(card.id, {
      amountMinor: parseToMinor(amt, decimals) as string,
      merchantName: merch.trim() || undefined, mcc: mcc.trim() || undefined, country: country.trim().toUpperCase() || undefined, rules,
    }),
  })
  const s = sim.data?.simulation as Record<string, unknown> | undefined
  const approved = s ? s.approved === true || s.decision === 'approve' || s.decision === 'approved' || s.allowed === true : false
  const known = s ? approved || typeof s.approved === 'boolean' || s.allowed === false || !!s.decision : false
  const reasons = s ? [...(typeof s.reason === 'string' ? [s.reason] : []), ...(Array.isArray(s.reasons) ? s.reasons : []), ...(Array.isArray(s.violations) ? s.violations : [])].map(plainReason).filter((x): x is string => !!x) : []
  const can = !!rules && !!parseToMinor(amt, decimals) && !sim.isPending
  return (
    <SaveSheet title="Test a purchase" label="Test it" onClose={onClose} canSave={can} saving={sim.isPending} onSave={() => sim.mutate()}
      error={<>
        {sim.isError && <div className="mt-3"><ErrorBox error={sim.error} /></div>}
        {s && (
          <div className={`mt-4 rounded-[var(--bk-r-control)] px-4 py-3 ${approved ? 'bg-[var(--bk-in-wash)]' : 'bg-[var(--bk-fail-wash)]'}`} role="status">
            <p className={`text-[15px] leading-5 font-semibold ${approved ? 'text-[var(--bk-in)]' : 'text-[var(--bk-fail)]'}`}>{!known ? 'We could not tell.' : approved ? 'This would be approved.' : 'This would be declined.'}</p>
            {reasons.map((x, i) => <p key={i} className="text-[13px] leading-[18px] text-[var(--bk-ink)] mt-1 break-words">{x}</p>)}
          </div>
        )}
      </>}>
      <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mb-4">Try a pretend purchase against the rules saved on this card. Nothing is charged.</p>
      <div className="space-y-4">
        <Field label={`Amount${ccy ? ` (${asset(ccy)})` : ''}`}><TextAmount value={amt} onChange={setAmt} decimals={decimals} ariaLabel="Amount" /></Field>
        <Field label="Merchant (optional)"><Input value={merch} onChange={(e) => setMerch(e.target.value)} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Category code"><Input value={mcc} inputMode="numeric" maxLength={4} onChange={(e) => setMcc(e.target.value)} /></Field>
          <Field label="Country"><Input value={country} maxLength={2} autoCapitalize="characters" placeholder="US" onChange={(e) => setCountry(e.target.value)} /></Field>
        </div>
      </div>
    </SaveSheet>
  )
}

// ---------------------------------------------------------------- activity

function Activity({ card, decimals }: { card: BankCard; decimals: number | null }) {
  const auths = useCardAuths(card.id)
  const txs = useCardTxs(card.id)
  const ccy = asset(card.currency)
  return (
    <>
      <Section title="Purchases and refunds">
        <QState query={txs} what="Couldn't load card purchases." rows={3} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="card" title="No purchases yet" body="Purchases and refunds on this card will show here." />}>
          {(l) => <>{groupByDate(l, (t) => t.createdAt).map((g) => (
            <div key={g.label}>
              <DateHeader>{g.label}</DateHeader>
              {g.items.map((t) => {
                const waiting = t.refundState === 'AWAITING_REFUND_INFLOW'
                const refund = /refund/i.test(t.type)
                return (
                  <ListRow key={t.id} leading={<Avatar text={t.merchantName ?? t.type} icon={t.merchantName ? undefined : 'card'} />} title={t.merchantName ?? humanizeKey(t.type)}
                    meta={waiting ? 'Refund received. Waiting to settle.' : `${rowTime(t.createdAt)}${refund ? ' · Refund' : ''}`}
                    trailing={<><AmountDisplay minor={t.amountMinor} decimals={decimals} asset={asset(t.currency)} direction={refund ? 'in' : 'out'} state={waiting ? 'pending' : 'done'} />{waiting ? <StatusPill status="pending" label="Refund pending" /> : <StatusPill status={t.settlementStatus && t.settlementStatus !== 'settled' ? t.settlementStatus : null} />}</>} />
                )
              })}
            </div>
          ))}</>}
        </QState>
      </Section>
      <Section title="Attempts">
        <QState query={auths} what="Couldn't load card attempts." rows={2} isEmpty={(d) => d.length === 0} empty={<EmptyState icon="check" title="No attempts yet" body="Every attempt to use the card, approved or declined, is listed here." />}>
          {(l) => <>{groupByDate(l, (a) => a.createdAt).map((g) => (
            <div key={g.label}>
              <DateHeader>{g.label}</DateHeader>
              {g.items.map((a) => {
                const declined = /declin|den|reject/i.test(a.decision)
                return (
                  <ListRow key={a.id} leading={<Avatar text={a.merchantName ?? 'M'} />} title={a.merchantName ?? 'Merchant'}
                    meta={declined ? plainReason(a.reason) ?? `${rowTime(a.createdAt)} · Declined` : rowTime(a.createdAt)}
                    trailing={<><AmountDisplay minor={a.amountMinor} decimals={decimals} asset={ccy} direction="out" state={declined ? 'failed' : 'done'} />{declined && <StatusPill status="rejected" />}</>} />
                )
              })}
            </div>
          ))}</>}
        </QState>
      </Section>
    </>
  )
}

// ---------------------------------------------------------------- page

const providerOff = (e: unknown) => isNotAvailable(e) && !(e instanceof BankApiError && e.status === 503 && !/NOT_[A-Z]|[A-Z]_UNAVAILABLE|CONFIGURED/.test(e.code))

export function Cards() {
  const qc = useQueryClient()
  const cards = useCards()
  const [issuing, setIssuing] = useState(false)
  const [sel, setSel] = useState<string>('')
  const [tab, setTab] = useState<'activity' | 'controls'>('activity')
  const [confirm, setConfirm] = useState<'freeze' | 'cancel' | null>(null)
  const [more, setMore] = useState(false)
  const [details, setDetails] = useState(false)
  const card = cards.data?.find((c) => c.id === sel)
  useEffect(() => { if ((!sel || !cards.data?.some((c) => c.id === sel)) && cards.data?.[0]) setSel(cards.data[0].id) }, [cards.data, sel])
  const detail = useCardDetail(card?.id)
  const cd = detail.data && detail.data.card.id === card?.id ? detail.data : undefined
  // Authoritative cap/amount decimals come only from GET /cards/:id; never inferred from an account.
  const decimals = cd && Number.isInteger(cd.capDecimals) && cd.capDecimals >= 0 ? cd.capDecimals : null
  const capCurrency = cd?.capCurrency
  // A capture the issuer already paid but we could not settle: the server attaches `shortfall` while one is open.
  const shortfall = cd?.card.shortfall ?? card?.shortfall
  const act = useMutation({
    mutationFn: (a: 'freeze' | 'unfreeze' | 'cancel') => bank.cardAction(card?.id as string, a),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['bank', 'cards'] }); void qc.invalidateQueries({ queryKey: ['bank', 'card'] }) },
  })
  const frozen = card?.status === 'frozen'
  const ask = (c: 'freeze' | 'cancel') => { act.reset(); setMore(false); setConfirm(c) }
  const off = cards.isError && providerOff(cards.error)

  return (
    <BankPage title="Cards" flush>
      {cards.isLoading && <div className="px-4 pt-3"><Skeleton className="w-[85%] aspect-[1.586] !rounded-[20px]" /><div className="mt-6"><SkeletonList rows={3} /></div></div>}
      {off && (
        <EmptyState icon="card" title="Cards aren't available yet"
          body="Virtual and physical cards are not switched on for Suwappu Bank yet. Nothing is wrong with your account, and your money is not affected."
          action={<Button variant="text" onClick={() => void cards.refetch()}>Check again</Button>} />
      )}
      {cards.isError && !off && <ErrorState what="Couldn't load your cards." error={cards.error} onRetry={() => void cards.refetch()} />}
      {cards.isSuccess && cards.data.length === 0 && (
        <>
          <EmptyState icon="card" title="No cards yet" body="Issue a virtual card that spends from one of your accounts. You set the limits." />
          <div className="px-4"><Button block onClick={() => setIssuing(true)}>Issue a card</Button></div>
        </>
      )}

      {cards.data && cards.data.length > 0 && card && (
        <>
          <div className="pt-3"><Carousel cards={cards.data} sel={card.id} onSel={setSel} onNew={() => setIssuing(true)} /></div>

          <div className="px-4 pt-4">
            {cd?.availableMinor != null && decimals !== null && (
              <>
                <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">Available to spend today</p>
                <AmountDisplay size="md" minor={cd.availableMinor} decimals={decimals} asset={asset(capCurrency ?? card.currency)} />
              </>
            )}
            {detail.isLoading && <><Skeleton className="h-3 w-32 mb-2" /><Skeleton className="h-6 w-28" /></>}
          </div>

          {shortfall && (
            <div className="mx-4 mt-4 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] text-[var(--bk-pending)] text-[13px] leading-[18px] px-3 py-2.5 break-words">
              This card is frozen because a purchase was paid by the card program beyond your available funds{decimals !== null ? ` (${moneyText(shortfall.amountMinor, decimals, shortfall.asset)} outstanding)` : ''}. It stays frozen until that is repaid. Add money to the account to cover it.
            </div>
          )}

          <div className="mt-5">
            <ActionRow actions={[
              frozen
                ? { label: 'Unfreeze', icon: 'lock', onClick: () => act.mutate('unfreeze'), disabled: act.isPending || !!shortfall }
                : { label: 'Freeze', icon: 'lock', onClick: () => ask('freeze'), disabled: card.status !== 'active' || act.isPending },
              { label: 'Details', icon: 'eye', onClick: () => setDetails(true), disabled: card.status !== 'active' },
              { label: 'Limits', icon: 'settings', onClick: () => setTab('controls') },
              { label: 'More', icon: 'more', onClick: () => setMore(true) },
            ]} />
            {act.isError && !confirm && <div className="px-4 pt-2"><ErrorBox error={act.error} /></div>}
          </div>

          <div className="mt-6">
            <TabBar label="Card sections" value={tab} onChange={setTab} tabs={[{ id: 'activity', label: 'Activity' }, { id: 'controls', label: 'Controls' }]} />
          </div>
          {tab === 'controls'
            ? (cd && decimals !== null
              ? <Controls key={`${card.id}:${decimals}:${JSON.stringify(cd.card.rules)}`} card={cd.card} decimals={decimals} ccy={capCurrency} />
              : detail.isError
                ? <ErrorState what="Couldn't load this card's rules." error={detail.error} onRetry={() => void detail.refetch()} />
                : <div className="pt-4"><SkeletonList rows={4} /></div>)
            : <Activity card={card} decimals={decimals} />}
        </>
      )}

      {more && card && (
        <Sheet title={card.label || 'Card'} onClose={() => setMore(false)}>
          <div className="-mx-5">
            <ListRow onClick={() => ask('cancel')} leading={<Avatar icon="cross" />} title={<span className="text-[var(--bk-fail)]">Cancel this card</span>} meta="Permanent. It can't be turned back on." />
          </div>
        </Sheet>
      )}
      {confirm && card && (
        <ConfirmSheet
          title={confirm === 'freeze' ? 'Freeze this card?' : 'Cancel this card?'}
          rows={[{ label: 'Card', value: card.label || (card.type === 'physical' ? 'Physical card' : 'Virtual card') }, { label: 'Then', value: confirm === 'freeze' ? 'Purchases are declined until you unfreeze it' : 'It stops working for good' }]}
          note={confirm === 'freeze' ? 'You can unfreeze it any time.' : 'Cancelling can\'t be undone. You can issue a new card afterwards.'}
          confirmLabel={confirm === 'freeze' ? 'Freeze card' : 'Cancel card'} editLabel="Keep card" destructive
          pending={act.isPending} error={act.error}
          onConfirm={() => act.mutate(confirm, { onSuccess: () => setConfirm(null) })}
          onClose={() => setConfirm(null)}
        />
      )}
      {details && card && <RevealCard cardId={card.id} providerCardId={cd?.card.providerCardId} provider={card.provider} onClose={() => setDetails(false)} />}
      {issuing && <IssueCard onClose={() => setIssuing(false)} />}
    </BankPage>
  )
}
