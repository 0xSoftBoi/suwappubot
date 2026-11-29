import { useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { bank, cmpMinor, parseToMinor, transferIdOf, type StreamView } from '../../lib/bankApi'
import { useBankAccounts } from '../../hooks/bank/useBankCore'
import { useStreams } from '../../hooks/bank/useBankDomains'
import { MoneyAction } from './MoneyAction'
import { humanError } from './humanError'
import { FlowScreen, useDecimals } from './getPaidKit'
import { accountName, networkLine } from './format'
import { Meter } from './ui'
import { AccountSelect } from './AccountSelect'
import {
  AmountDisplay, AmountInput, Avatar, Button, EmptyState, ErrorState, ListRow, ReviewRow, Section, Segmented, Sheet, SkeletonList, StatusPill, StickyAction,
  amountParts, hasTelegramChrome, inputClass, shortAddress, useMainButton,
} from './ui'

const PERIODS: Array<[string, string, number]> = [['Minute', 'per minute', 60], ['Hour', 'per hour', 3600], ['Day', 'per day', 86400], ['Week', 'per week', 604800]]
const periodText = (s?: number | null) => PERIODS.find((p) => p[2] === s)?.[1] ?? (s ? `every ${s} seconds` : 'per period')
const txt = (minor: string | null | undefined, decimals: number | null, asset: string): string => {
  const p = amountParts(minor, decimals, asset)
  return p ? `${p.symbol ?? ''}${p.whole}${p.frac ? '.' + p.frac : ''}${p.code ? ' ' + p.code : ''}` : '--'
}
const running = (sv: StreamView) => sv.stream.status === 'active' || sv.stream.status === 'paused'
const rateTitle = (sv: StreamView, d: number | null) => {
  const s = sv.stream
  return s.kind === 'rate' && s.rateMinor ? `${txt(s.rateMinor, d, s.asset)} ${periodText(s.periodSeconds)}` : s.kind === 'metered' && s.unitPriceMinor ? `${txt(s.unitPriceMinor, d, s.asset)} per use` : s.kind === 'metered' ? 'Pay per use' : 'Pay over time'
}

/** A small input sheet whose Review action is Telegram's MainButton (in-sheet button outside Telegram). */
function InputSheet({ title, hint, ready, onReview, onClose, children }: { title: string; hint?: string; ready: boolean; onReview: () => void; onClose: () => void; children: ReactNode }) {
  const native = useMainButton({ text: 'Review', enabled: ready, onClick: onReview })
  return (
    <Sheet title={title} onClose={onClose} footer={!native ? <Button block disabled={!ready} onClick={onReview}>Review</Button> : <div aria-hidden className="h-14" />}>
      {hint && <p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mb-3">{hint}</p>}
      {children}
    </Sheet>
  )
}

function CreateStream({ onClose }: { onClose: () => void }) {
  const accounts = useBankAccounts()
  const [step, setStep] = useState(1)
  const [kind, setKind] = useState<'rate' | 'metered'>('rate')
  const [payer, setPayer] = useState('')
  const [payee, setPayee] = useState('')
  const [rate, setRate] = useState('')
  const [period, setPeriod] = useState(3600)
  const [unit, setUnit] = useState('')
  const [cap, setCap] = useState('')
  const [review, setReview] = useState(false)
  const a = accounts.data?.find((x) => x.id === payer)
  const d = a?.decimals ?? null
  const rateM = d !== null ? parseToMinor(rate, d) : null
  const unitM = d !== null ? parseToMinor(unit, d) : null
  const capM = d !== null ? parseToMinor(cap, d) : null
  const amountM = kind === 'rate' ? rateM : unitM
  const ok = !!a && !!payee.trim() && !!capM && !!amountM
  const back = () => (step > 1 ? setStep(step - 1) : onClose())
  const action = step === 1 ? { label: 'Continue', enabled: !!a && !!payee.trim(), onClick: () => setStep(2) }
    : step === 2 ? { label: 'Continue', enabled: !!amountM, onClick: () => setStep(3) }
      : { label: 'Review', enabled: ok, onClick: () => setReview(true) }
  return (
    <>
      <FlowScreen step={step} total={3} stepTitle={['Who and how', kind === 'rate' ? 'Rate' : 'Price', 'Limit'][step - 1]} heading={step === 1 ? 'Start a stream' : step === 2 ? (kind === 'rate' ? 'How much, how often?' : 'Price per use') : 'Set a limit'} onBack={back} action={review ? null : action}>
        {step === 1 && (
          <div className="space-y-5">
            <div className="px-4"><Segmented label="Stream type" value={kind} onChange={setKind} options={[{ id: 'rate', label: 'Pay over time' }, { id: 'metered', label: 'Pay per use' }]} /></div>
            <p className="px-4 -mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{kind === 'rate' ? 'Money moves to them continuously, like a salary by the second.' : 'You are charged for each unit the receiver reports, like an API call.'}</p>
            <AccountSelect className="px-4" label="Pay from" accounts={accounts.data ?? []} value={payer} onChange={(id) => { setPayer(id); setRate(''); setUnit(''); setCap('') }} />
            <label className="block px-4"><span className="block text-[13px] leading-[18px] font-medium text-[var(--bk-ink-2)] mb-1.5">Their account ID</span><input className={`${inputClass} bk-mono`} value={payee} maxLength={64} onChange={(e) => setPayee(e.target.value)} autoComplete="off" spellCheck={false} /><span className="block text-[12px] leading-4 mt-1.5 text-[var(--bk-ink-2)]">The receiving account, in the same asset and network.</span></label>
          </div>
        )}
        {step === 2 && a && d !== null && (
          <div className="space-y-5">
            {kind === 'rate' && <div className="px-4"><Segmented label="How often" value={String(period)} onChange={(v) => setPeriod(Number(v))} options={PERIODS.map(([l, , s]) => ({ id: String(s), label: l }))} /></div>}
            <AmountInput value={kind === 'rate' ? rate : unit} onChange={kind === 'rate' ? setRate : setUnit} asset={a.asset} decimals={d} helper={kind === 'rate' ? periodText(period) : 'for each unit used'} />
          </div>
        )}
        {step === 3 && a && d !== null && (
          <div className="space-y-5">
            <p className="px-4 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">The stream stops paying once it reaches this total. You can pause or stop it any time.</p>
            <AmountInput value={cap} onChange={setCap} asset={a.asset} decimals={d} availableMinor={a.balanceMinor} helper="Total limit" />
          </div>
        )}
      </FlowScreen>
      {review && a && capM && amountM && (
        <MoneyAction
          intent={['stream-create', payer, payee.trim(), kind, capM, kind === 'rate' ? rateM : unitM, kind === 'rate' ? period : null]}
          title="Confirm stream"
          lead={kind === 'rate' ? 'You will pay' : 'You will be charged'}
          amount={<><AmountDisplay size="lg" minor={amountM} decimals={d} asset={a.asset} /><p className="text-[13px] leading-[18px] text-[var(--bk-ink-2)] mt-1">{kind === 'rate' ? periodText(period) : 'per use'}</p></>}
          rows={[
            { label: 'From', value: `${accountName(a)}, ${networkLine(a.asset, a.chain)}` },
            { label: 'To account', value: shortAddress(payee.trim()), mono: true },
            { label: 'Stops at', value: txt(capM, d, a.asset) },
            { label: 'Fee', value: 'None shown by the API' },
          ]}
          confirmLabel="Start stream"
          note="The stream pays out as it accrues, up to the limit. You can pause or stop it any time."
          successText="Stream started."
          run={(k) => bank.createStream({ payerAccountId: payer, payeeAccountId: payee.trim(), kind, capMinor: capM, ...(kind === 'rate' ? { rateMinor: rateM, periodSeconds: period } : { unitPriceMinor: unitM }) }, k)}
          onClose={() => { setReview(false); onClose() }}
        />
      )}
    </>
  )
}

function Usage({ sv, decimals, onClose }: { sv: StreamView; decimals: number | null; onClose: () => void }) {
  const qc = useQueryClient()
  const [units, setUnits] = useState('')
  const [review, setReview] = useState(false)
  const ok = /^[1-9]\d{0,17}$/.test(units)
  const done = () => { void qc.invalidateQueries({ queryKey: ['bank', 'streams'] }); onClose() }
  if (review) {
    return <MoneyAction intent={['stream-usage', sv.stream.id, units]} title="Report usage" lead="Units used" amount={<span className="bk-num text-[36px] leading-[40px] font-medium">{units}</span>} rows={[{ label: 'Price per unit', value: sv.stream.unitPriceMinor ? txt(sv.stream.unitPriceMinor, decimals, sv.stream.asset) : '--' }]} confirmLabel="Report usage" note="Only the receiver can report usage. The payer is charged for these units." successText="Usage reported." run={(k) => bank.streamUsage(sv.stream.id, units, k)} onClose={done} />
  }
  return (
    <InputSheet title="Report usage" hint="How many units were used since the last report?" ready={ok} onReview={() => setReview(true)} onClose={onClose}>
      <input aria-label="Units used" inputMode="numeric" className={`${inputClass} bk-num`} value={units} onChange={(e) => setUnits(e.target.value.replace(/\D/g, ''))} autoComplete="off" />
    </InputSheet>
  )
}

function Advance({ sv, decimals, onClose }: { sv: StreamView; decimals: number | null; onClose: () => void }) {
  const [amt, setAmt] = useState('')
  const [review, setReview] = useState(false)
  const m = decimals !== null ? parseToMinor(amt, decimals) : null
  const ok = !!m && cmpMinor(m, sv.advanceAvailableMinor) <= 0
  if (review && m) {
    return <MoneyAction intent={['stream-advance', sv.stream.id, m]} title="Take earned wages early" lead="You receive now" amount={<AmountDisplay size="lg" minor={m} decimals={decimals} asset={sv.stream.asset} />} rows={[{ label: 'Available now', value: txt(sv.advanceAvailableMinor, decimals, sv.stream.asset) }, { label: 'Fee', value: 'None shown by the API' }]} confirmLabel="Take advance" successText="Advance received." trackId={transferIdOf.ewa} run={(k) => bank.streamAdvance(sv.stream.id, m, k)} onClose={onClose} />
  }
  return (
    <InputSheet title="Take wages early" hint="Get part of what you have earned before it is paid out." ready={ok} onReview={() => setReview(true)} onClose={onClose}>
      {decimals !== null && <div className="-mx-5"><AmountInput value={amt} onChange={setAmt} asset={sv.stream.asset} decimals={decimals} availableMinor={sv.advanceAvailableMinor} compact error={amt && m && cmpMinor(m, sv.advanceAvailableMinor) > 0 ? `More than the ${txt(sv.advanceAvailableMinor, decimals, sv.stream.asset)} available` : null} /></div>}
    </InputSheet>
  )
}

function StreamDetail({ sv, decimals, onClose, onResume, onPause, onStop, onSettle, onUsage, onAdvance, busy, error }: {
  sv: StreamView; decimals: number | null; onClose: () => void; onResume: () => void; onPause: () => void; onStop: () => void; onSettle: () => void; onUsage: () => void; onAdvance: () => void; busy: boolean; error: unknown
}) {
  const s = sv.stream
  const cap = BigInt(s.capMinor || '0')
  const accrued = BigInt(sv.accruedMinor || '0')
  const pct = cap > 0n ? Number((accrued * 10000n) / cap) / 100 : 0
  const primary = s.status === 'paused' ? { text: 'Resume stream', fn: onResume } : s.status === 'active' ? { text: 'Pause stream', fn: onPause } : null
  const native = useMainButton(primary ? { text: primary.text, onClick: primary.fn, loading: busy } : null)
  const canAdvance = BigInt(sv.advanceAvailableMinor || '0') > 0n
  return (
    <Sheet title={rateTitle(sv, decimals)} onClose={onClose} dismissible={!busy} footer={primary && !native ? <Button block loading={busy} onClick={primary.fn}>{primary.text}</Button> : undefined}>
      <div>
        <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)] flex items-center gap-2">{s.status === 'active' ? 'Streamed so far' : s.status === 'paused' ? 'Paused at' : 'Streamed in total'}<StatusPill status={s.status === 'active' ? undefined : s.status} /></p>
        <div className="mt-1"><AmountDisplay size="lg" minor={sv.accruedMinor} decimals={decimals} asset={s.asset} /></div>
        <div className="mt-3">
          <Meter tone="accent" ratio={pct / 100} label="Share of the limit streamed" />
          <p className="mt-1.5 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Stops at {txt(s.capMinor, decimals, s.asset)}</p>
        </div>
        <div className="mt-4">
          <ReviewRow label="Type" value={s.kind === 'rate' ? 'Pay over time' : 'Pay per use'} />
          {s.kind === 'metered' && s.units !== undefined && <ReviewRow label="Units used" value={s.units} />}
          <ReviewRow label="Waiting to be paid out" value={txt(sv.unsettledMinor, decimals, s.asset)} />
          <ReviewRow label="Paid out so far" value={txt(s.settledMinor, decimals, s.asset)} />
          <ReviewRow label="To account" value={<span className="bk-mono text-[13px]">{shortAddress(s.payeeAccountId)}</span>} />
        </div>
        {s.lastError && <div role="alert" className="mt-3 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] text-[var(--bk-pending)] text-[13px] leading-[18px] px-3 py-2.5">The last payout did not go through. It will try again.</div>}
        {error != null && <p role="alert" className="mt-3 text-[13px] leading-[18px] text-[var(--bk-fail)]">{humanError(error)}</p>}
        <div className="mt-3 flex flex-col items-start -ml-2">
          <Button variant="text" disabled={busy} onClick={onSettle}>Pay out what is owed now</Button>
          {s.kind === 'metered' && <Button variant="text" onClick={onUsage}>Report usage</Button>}
          {canAdvance && <Button variant="text" onClick={onAdvance}>Take wages early</Button>}
          {s.status !== 'cancelled' && <Button variant="destructive" disabled={busy} onClick={onStop}>Stop this stream</Button>}
        </div>
        {native && <div aria-hidden className="h-16" />}
      </div>
    </Sheet>
  )
}

export function StreamsPanel() {
  const qc = useQueryClient()
  const streams = useStreams()
  const dec = useDecimals()
  const [creating, setCreating] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [usage, setUsage] = useState<StreamView | null>(null)
  const [adv, setAdv] = useState<StreamView | null>(null)
  const [settling, setSettling] = useState<StreamView | null>(null)
  const [stopping, setStopping] = useState<{ sv: StreamView; a: 'pause' | 'cancel' } | null>(null)
  const act = useMutation({ mutationFn: ({ id, a }: { id: string; a: 'pause' | 'resume' | 'cancel' }) => bank.streamAction(id, a), onSuccess: () => void qc.invalidateQueries({ queryKey: ['bank', 'streams'] }) })
  const d = (s: { asset: string; chain: string }) => dec(s.asset, s.chain)
  const native = useMainButton(!creating ? { text: 'New stream', onClick: () => setCreating(true), visible: !openId && !usage && !adv && !settling && !stopping } : null)
  const list = streams.data ?? []
  const open = openId ? list.find((x) => x.stream.id === openId) ?? null : null
  const row = (sv: StreamView) => (
    <ListRow
      key={sv.stream.id}
      onClick={() => { act.reset(); setOpenId(sv.stream.id) }}
      leading={<Avatar icon="convert" />}
      title={rateTitle(sv, d(sv.stream))}
      meta={`${sv.stream.kind === 'rate' ? 'Pay over time' : 'Pay per use'} · stops at ${txt(sv.stream.capMinor, d(sv.stream), sv.stream.asset)}`}
      trailing={<><AmountDisplay minor={sv.accruedMinor} decimals={d(sv.stream)} asset={sv.stream.asset} /><StatusPill status={sv.stream.status === 'paused' ? 'paused' : running(sv) ? undefined : sv.stream.status === 'cancelled' ? 'cancelled' : undefined} /></>}
    />
  )
  const refresh = () => void qc.invalidateQueries({ queryKey: ['bank', 'streams'] })
  return (
    <div>
      {streams.isLoading && <div className="pt-4"><SkeletonList rows={4} /></div>}
      {streams.isError && <ErrorState what="Couldn't load your streams." error={streams.error} onRetry={() => void streams.refetch()} />}
      {streams.isSuccess && list.length === 0 && <EmptyState icon="convert" title="No streams yet" body="A stream pays by the second or by use, up to a limit you set. Good for salaries and services." action={<Button variant="text" onClick={() => setCreating(true)}>New stream</Button>} />}
      {streams.isSuccess && list.length > 0 && (
        <>
          <Section title="Running">{list.filter(running).map(row)}</Section>
          <Section title="Ended">{list.filter((x) => !running(x)).map(row)}</Section>
        </>
      )}
      {!native && !hasTelegramChrome() && !creating && <StickyAction><Button block onClick={() => setCreating(true)}>New stream</Button></StickyAction>}

      {creating && <CreateStream onClose={() => { setCreating(false); refresh() }} />}
      {open && (
        <StreamDetail
          sv={open} decimals={d(open.stream)} busy={act.isPending} error={act.isError ? act.error : null} onClose={() => setOpenId(null)}
          onResume={() => act.mutate({ id: open.stream.id, a: 'resume' })}
          onPause={() => setStopping({ sv: open, a: 'pause' })}
          onStop={() => setStopping({ sv: open, a: 'cancel' })}
          onSettle={() => setSettling(open)}
          onUsage={() => setUsage(open)}
          onAdvance={() => setAdv(open)}
        />
      )}
      {settling && <MoneyAction intent={['stream-settle', settling.stream.id]} title="Pay out now" lead="Paid out now" amount={<AmountDisplay size="lg" minor={settling.unsettledMinor} decimals={d(settling.stream)} asset={settling.stream.asset} />} rows={[{ label: 'From', value: shortAddress(settling.stream.payerAccountId), mono: true }, { label: 'To', value: shortAddress(settling.stream.payeeAccountId), mono: true }, { label: 'Fee', value: 'None shown by the API' }]} confirmLabel="Pay out" note="The amount actually paid is whatever has accrued when the request runs." successText="Paid out." trackId={transferIdOf.stream} run={() => bank.streamAction(settling.stream.id, 'settle')} onClose={() => { setSettling(null); refresh() }} />}
      {stopping && (
        <MoneyAction
          intent={['stream-action', stopping.sv.stream.id, stopping.a]}
          title={stopping.a === 'pause' ? 'Pause this stream?' : 'Stop this stream?'}
          lead="Paid out to them now"
          amount={<AmountDisplay size="lg" minor={stopping.sv.unsettledMinor} decimals={d(stopping.sv.stream)} asset={stopping.sv.stream.asset} />}
          rows={[{ label: 'To account', value: shortAddress(stopping.sv.stream.payeeAccountId), mono: true }, { label: 'Fee', value: 'None shown by the API' }]}
          confirmLabel={stopping.a === 'pause' ? 'Pause stream' : 'Stop stream'}
          destructive={stopping.a === 'cancel'}
          note={stopping.a === 'pause' ? 'Pausing first pays out what has accrued so far. You can resume it later.' : 'Stopping first pays out what has accrued so far, then ends the stream for good.'}
          successText={stopping.a === 'pause' ? 'Paused.' : 'Stopped.'}
          trackId={transferIdOf.stream}
          run={() => bank.streamAction(stopping.sv.stream.id, stopping.a)}
          onClose={() => { setStopping(null); void qc.invalidateQueries({ queryKey: ['bank'] }) }}
        />
      )}
      {usage && <Usage sv={usage} decimals={d(usage.stream)} onClose={() => setUsage(null)} />}
      {adv && <Advance sv={adv} decimals={d(adv.stream)} onClose={() => { setAdv(null); refresh() }} />}
    </div>
  )
}
