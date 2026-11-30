import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BankApiError, bankApprovals } from '../../lib/bankApi'
import { bankMode } from '../../lib/bankAuth'
import type { ApprovalView } from '../../lib/bankApproval'
import { telegramErrorHaptic, telegramSuccessHaptic } from '../../lib/telegramHaptics'
import { BankShell } from '../../components/bank/BankShell'
import { mmss, SummaryHero, SummaryLines, SummaryParties, useCountdown } from '../../components/bank/ApprovalPanel'
import { humanError } from '../../components/bank/humanError'
import { Button, Skeleton, usePrimary } from '../../components/bank/ui'

const when = (iso?: string) => { const d = iso ? new Date(iso) : null; return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '' }
const from = (v: ApprovalView) => { const r = v.summary.requestedFrom; return [r.ua, r.ipMasked, when(r.at)].filter(Boolean).join(' · ') }
const closeApp = () => { try { (window.Telegram?.WebApp as { close?: () => void } | undefined)?.close?.() } catch { /* not in Telegram */ } }

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return <BankShell title={title}><div className="px-5 pb-24 pt-3 max-w-xl mx-auto w-full">{children}</div></BankShell>
}

function Note({ title, body }: { title: string; body: string }) {
  return <div role="status" className="py-10"><h2 className="bk-display text-[24px] leading-8">{title}</h2><p className="mt-2 text-[15px] leading-[22px] text-[var(--bk-ink-2)]">{body}</p><Button block variant="secondary" className="mt-6" onClick={closeApp}>Close</Button></div>
}

/** Only Telegram's signed init data may decide an approval: a browser session cannot reach these screens' decisions. */
function WebBlock() {
  return <Frame title="Approval"><Note title="Approve this inside Telegram" body="Approvals can only be given in the Suwappu Mini App in Telegram, never from a browser." /></Frame>
}

function stateNote(v: ApprovalView): { title: string; body: string } | null {
  if (v.status === 'pending') return null
  if (v.status === 'approved') return { title: 'Already approved', body: 'You approved this. It is going ahead in your browser.' }
  if (v.status === 'consumed') return { title: 'Already done', body: 'This request was approved and has already been used.' }
  if (v.status === 'declined') return { title: 'You declined this', body: 'Nothing was sent.' }
  if (v.status === 'cancelled') return { title: 'This was cancelled', body: 'The request was cancelled in the browser. Nothing was sent.' }
  return { title: 'This request expired', body: 'Nothing was sent. Start it again in your browser if you still want it.' }
}

/** Shared decision screen. `kind` picks the action or the browser-sign-in endpoints. */
function Decision({ kind }: { kind: 'action' | 'login' }) {
  const { id = '' } = useParams()
  const qc = useQueryClient()
  const nav = useNavigate()
  const q = useQuery({ queryKey: ['bank', 'approval', kind, id], queryFn: () => (kind === 'login' ? bankApprovals.getLogin(id) : bankApprovals.get(id)), retry: (n, e) => !(e instanceof BankApiError) && n < 2, refetchInterval: (qq) => (qq.state.data?.status === 'pending' ? 4000 : false) })
  const v = q.data
  const [code, setCode] = useState('')
  const [done, setDone] = useState<null | 'approved' | 'declined'>(null)
  const left = useCountdown(v?.status === 'pending' ? v.expiresAt : undefined)
  const decide = useMutation({
    mutationFn: (ok: boolean) => (kind === 'login' ? (ok ? bankApprovals.approveLogin(id, code.replace(/[\s-]/g, '').toUpperCase()) : bankApprovals.declineLogin(id)) : ok ? bankApprovals.approve(id) : bankApprovals.decline(id)),
    onSuccess: (_r, ok) => { setDone(ok ? 'approved' : 'declined'); if (ok) telegramSuccessHaptic(); void qc.invalidateQueries({ queryKey: ['bank', 'inbox'] }) },
    onError: (e) => { telegramErrorHaptic(); if (e instanceof BankApiError && (e.code === 'APPROVAL_NOT_PENDING' || e.code === 'LOGIN_CODE_LOCKED' || e.code === 'LOGIN_CODE_INVALID')) void q.refetch() },
  })
  const normalized = code.replace(/[\s-]/g, '').toUpperCase()
  const pending = v?.status === 'pending' && left > 0 && !done
  const ready = kind === 'action' || normalized.length >= 8
  const primary = usePrimary(pending ? { text: kind === 'login' ? 'Approve sign-in' : 'Approve', onClick: () => decide.mutate(true), enabled: ready && !decide.isPending, loading: decide.isPending } : null)
  useEffect(() => { if (done === 'declined') telegramErrorHaptic() }, [done])
  if (bankMode() !== 'miniapp') return <WebBlock />
  const title = kind === 'login' ? 'Approve sign-in' : 'Approve request'
  if (q.isLoading) return <Frame title={title}><Skeleton className="h-8 w-2/3" /><Skeleton className="mt-4 h-40 w-full" /></Frame>
  if (q.isError || !v) {
    const missing = q.error instanceof BankApiError && q.error.status === 404
    return <Frame title={title}><Note title={missing ? "We couldn't find this request" : "Couldn't load this request"} body={missing ? 'It may belong to a different account, or it was removed. Nothing was sent.' : humanError(q.error)} /></Frame>
  }
  if (done) return <Frame title={title}><Note title={done === 'approved' ? 'Approved' : 'Declined'} body={done === 'approved' ? (kind === 'login' ? 'Your browser is signing in now. You can close this.' : 'Go back to your browser. It will carry this out now.') : 'Nothing was sent.'} /></Frame>
  const err = decide.error
  const errText = !err ? '' : humanError(err)
  const locked = err instanceof BankApiError && err.code === 'LOGIN_CODE_LOCKED'
  if (v.status === 'declined' && kind === 'login' || locked) return <Frame title={title}><Note title="This sign-in was cancelled" body="Start again in your browser." /></Frame>
  const sn = stateNote(v)
  if (sn) return <Frame title={title}><Note {...sn} /></Frame>
  if (left === 0) return <Frame title={title}><Note title="This request expired" body="Nothing was sent. Start it again in your browser if you still want it." /></Frame>
  return (
    <Frame title={title}>
      {kind === 'login' ? (
        <div>
          <h2 className="bk-display text-[24px] leading-8">Sign a browser in to your bank</h2>
          <label htmlFor="bk-login-code" className="mt-5 block text-[15px] leading-5 font-semibold">Type the code showing in your browser</label>
          <input id="bk-login-code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[\s-]/g, '').slice(0, 8))} inputMode="text" autoCapitalize="characters" autoComplete="off" autoCorrect="off" spellCheck={false} placeholder="XXXX-XXXX" aria-describedby="bk-login-hint"
            className="bk-focus bk-mono mt-2 h-14 w-full rounded-[var(--bk-r-control)] border border-[var(--bk-line-strong)] bg-[var(--bk-raised)] px-4 text-center text-[26px] tracking-[0.12em] uppercase" />
          <p id="bk-login-hint" className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Never type a code someone sent you. Only type what you can see in your own browser right now.</p>
          <p className="mt-5 text-[14px] leading-5 text-[var(--bk-ink-2)]">Requested from {from(v)}</p>
          <ul className="mt-3 flex flex-col gap-1.5 rounded-[var(--bk-r-control)] bg-[var(--bk-pending-wash)] px-3 py-2.5 text-[14px] leading-5 text-[var(--bk-pending)]">
            {(v.warnings?.length ? v.warnings.map((w) => w.text) : ['Type the code showing in your browser. Never type a code someone sent you.', 'This signs a browser in to your bank. It can see balances and activity. Sending money still needs your approval each time.']).map((t) => <li key={t}>{t}</li>)}
          </ul>
          {typeof v.attemptsLeft === 'number' && v.attemptsLeft < 5 && <p className="mt-2 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">{v.attemptsLeft} {v.attemptsLeft === 1 ? 'try' : 'tries'} left</p>}
        </div>
      ) : (
        <div>
          <p className="text-[13px] leading-[18px] font-semibold text-[var(--bk-ink-2)]">{v.summary.title}</p>
          <div className="mt-1"><SummaryHero s={v.summary} /></div>
          <SummaryParties s={v.summary} />
          <SummaryLines s={v.summary} />
          <p className="mt-4 text-[14px] leading-5 text-[var(--bk-ink-2)]">Requested from {from(v)}</p>
          <p className="mt-1 text-[13px] leading-[18px] text-[var(--bk-ink-2)]">Only approve this if you asked for it just now.</p>
        </div>
      )}
      <p className="mt-3 text-[13px] leading-[18px] tabular-nums text-[var(--bk-ink-2)]">Expires in {mmss(left)}</p>
      {errText && !locked && <p role="alert" className="mt-3 rounded-[var(--bk-r-control)] bg-[var(--bk-fail-wash)] px-3 py-2.5 text-[14px] leading-5 text-[var(--bk-fail)]">{errText}</p>}
      <div className="mt-6 flex flex-col gap-1">
        {primary}
        <Button variant={decide.isPending ? 'text' : 'destructive'} disabled={decide.isPending} onClick={() => decide.mutate(false)} className="self-center">Decline</Button>
        <Button variant="text" onClick={() => nav('/bank')} className="self-center">Not now</Button>
      </div>
    </Frame>
  )
}

export function ApproveAction() { return <Decision kind="action" /> }
export function ApproveLogin() { return <Decision kind="login" /> }
