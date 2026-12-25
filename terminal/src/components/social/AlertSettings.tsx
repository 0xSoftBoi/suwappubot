import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useAlertSettings, useUpdateAlertSettings } from '../../hooks/useSocialAlerts'
import {
  alertsError,
  deviceTimeZone,
  timeZones,
  type AlertChannel,
  type AlertFlags,
  type AlertSettings as Settings,
  type AlertSettingsUpdate,
  type QuietHours,
} from '../../lib/socialAlerts'
import type { SocialFeedStore } from '../../lib/socialFeedStore'
import { TerminalSkeletonText } from '../foundation'
import { AlertsLoadError } from './AlertsLoadError'
import { FollowedTraders } from './FollowedTraders'
import { Switch } from './SharingSettings'
import { TokenAlertList } from './TokenAlerts'

const CHANNELS: Record<AlertChannel, { label: string; short: string; hint: string }> = {
  telegram: { label: 'Telegram', short: 'Telegram', hint: 'A message from the Suwappu bot.' },
  push: { label: 'Phone push', short: 'phone push', hint: 'A notification from the Suwappu phone app.' },
}
const CAPS = [1, 3, 5, 10, 20, 30, 60]
const DEFAULT_QUIET = { start: '22:00', end: '07:00' }

/** Everything about alerts in Feed settings. `focus` lands here when the inbox sent the person. */
export function AlertSettings({
  store,
  flags,
  focus,
  onOpenCopyTrading,
}: {
  store: SocialFeedStore
  flags: AlertFlags
  focus: boolean
  onOpenCopyTrading: () => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (!focus) return
    // After the sheet has taken focus for itself.
    const timer = setTimeout(() => {
      heading.current?.scrollIntoView?.({ block: 'start' })
      heading.current?.focus({ preventScroll: true })
    })
    return () => clearTimeout(timer)
  }, [focus])

  return (
    <>
      <section aria-labelledby="social-alerts" className="border-t border-terminal-border px-4 py-3">
        <h3
          id="social-alerts"
          ref={heading}
          tabIndex={-1}
          className="text-sm font-medium text-terminal-text outline-none"
        >
          Alerts
        </h3>
        <Delivery />
      </section>
      <FollowedTraders store={store} flags={flags} onOpenCopyTrading={onOpenCopyTrading} />
      <TokenAlertList />
    </>
  )
}

function Delivery() {
  const { data, error, isError, refetch } = useAlertSettings()
  const update = useUpdateAlertSettings()
  const [notice, setNotice] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  if (!data) {
    return isError ? (
      <AlertsLoadError
        error={error}
        fallback="Couldn't load your alert settings."
        onRetry={() => void refetch()}
      />
    ) : (
      <TerminalSkeletonText className="mt-2" lines={4} label="Loading alert settings" />
    )
  }

  const save = async (body: AlertSettingsUpdate, done: string) => {
    setNotice(null)
    setFailure(null)
    try {
      await update.mutateAsync(body)
      setNotice(done)
    } catch (cause) {
      setFailure(alertsError(cause, "Couldn't save that. Try again."))
    }
  }

  const { channels } = data
  // One that was picked and then disconnected stays here so it can be switched off.
  const offered = (Object.keys(CHANNELS) as AlertChannel[]).filter(
    (channel) => data.available[channel] || channels.includes(channel),
  )
  const toggle = (channel: AlertChannel, on: boolean) =>
    void save(
      { channels: on ? [...channels, channel] : channels.filter((other) => other !== channel) },
      on
        ? `Alerts will also be sent by ${CHANNELS[channel].short}.`
        : `Alerts are no longer sent by ${CHANNELS[channel].short}.`,
    )

  return (
    <div className="mt-1 space-y-3">
      {!data.accountNotifications && (
        <p className="rounded-lg border border-terminal-warn/40 bg-terminal-warn/5 p-3 text-xs leading-relaxed text-terminal-text">
          Notifications are off for your whole account, so alerts only show up in the app. You can
          turn them on in the Suwappu Telegram bot, under Settings.
        </p>
      )}
      <p className="text-xs leading-relaxed text-terminal-text-secondary">
        Every alert goes to your inbox in the app.
        {offered.length > 0
          ? ' You can also have them sent to you.'
          : ' Telegram and phone alerts can be picked here once they are connected to your account.'}
      </p>
      {offered.map((channel) => (
        <Switch
          key={channel}
          label={CHANNELS[channel].label}
          hint={
            data.available[channel]
              ? CHANNELS[channel].hint
              : 'Not connected to your account anymore, so nothing is sent this way.'
          }
          checked={channels.includes(channel)}
          disabled={update.isPending}
          onChange={(on) => toggle(channel, on)}
        />
      ))}
      {channels.length === 2 && (
        <p className="text-xs leading-relaxed text-terminal-text-secondary">
          Each alert is sent once. We try {CHANNELS[channels[0]].short} first, then{' '}
          {CHANNELS[channels[1]].short}.{' '}
          <button
            type="button"
            disabled={update.isPending}
            onClick={() =>
              void save(
                { channels: [channels[1], channels[0]] },
                `We'll try ${CHANNELS[channels[1]].short} first.`,
              )
            }
            className="min-h-11 font-medium text-sakura-400"
          >
            Try {CHANNELS[channels[1]].short} first
          </button>
        </p>
      )}
      {offered.length > 0 && (
        <>
          <HourlyLimit settings={data} busy={update.isPending} onSave={save} />
          <Quiet saved={data.quietHours} busy={update.isPending} onSave={save} />
        </>
      )}
      {failure && (
        <p role="alert" className="text-xs text-bear">
          {failure}
        </p>
      )}
      <p role="status" className={notice ? 'text-xs text-terminal-text' : 'sr-only'}>
        {notice}
      </p>
    </div>
  )
}

type Save = (body: AlertSettingsUpdate, done: string) => Promise<void>

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId()
  return (
    <div className="min-w-0 flex-1">
      <label htmlFor={id} className="block text-xs text-terminal-text-secondary">
        {label}
      </label>
      {children(id)}
    </div>
  )
}

const FIELD = 'terminal-input mt-1 min-h-11 w-full min-w-0 text-sm'

function HourlyLimit({ settings, busy, onSave }: { settings: Settings; busy: boolean; onSave: Save }) {
  const { hourlyCap, overCap } = settings
  const caps = [...new Set([...CAPS, hourlyCap])].sort((a, b) => a - b)
  return (
    <fieldset>
      <legend className="text-sm font-medium text-terminal-text">Hourly limit</legend>
      <div className="mt-1.5 flex gap-2">
        <Field label="Send at most">
          {(id) => (
            <select
              id={id}
              value={hourlyCap}
              disabled={busy}
              onChange={(event) =>
                void onSave({ hourlyCap: Number(event.target.value) }, 'Hourly limit saved.')
              }
              className={FIELD}
            >
              {caps.map((cap) => (
                <option key={cap} value={cap}>
                  {cap} an hour
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Over the limit">
          {(id) => (
            <select
              id={id}
              value={overCap}
              disabled={busy}
              onChange={(event) =>
                void onSave(
                  { overCap: event.target.value === 'drop' ? 'drop' : 'digest' },
                  event.target.value === 'drop'
                    ? 'Over the limit, nothing more is sent.'
                    : 'Over the limit, you get one summary.',
                )
              }
              className={FIELD}
            >
              <option value="digest">One summary</option>
              <option value="drop">Send nothing</option>
            </select>
          )}
        </Field>
      </div>
      <p className="mt-1 text-xs text-terminal-text-secondary">
        Alerts over the limit are still in your inbox.
      </p>
    </fieldset>
  )
}

function Quiet({ saved, busy, onSave }: { saved: QuietHours | null; busy: boolean; onSave: Save }) {
  const [draft, setDraft] = useState<QuietHours>(
    () => saved ?? { ...DEFAULT_QUIET, timeZone: deviceTimeZone() },
  )
  const { start, end, timeZone } = saved ?? {}
  useEffect(() => {
    if (start && end && timeZone) setDraft({ start, end, timeZone })
  }, [start, end, timeZone])

  const isSame = draft.start === draft.end
  const isComplete = !!draft.start && !!draft.end
  const isChanged = draft.start !== start || draft.end !== end || draft.timeZone !== timeZone

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (isChanged && isComplete && !isSame) void onSave({ quietHours: draft }, 'Quiet hours saved.')
  }

  return (
    <div>
      <Switch
        label="Quiet hours"
        hint={
          saved
            ? "Nothing is sent to you between these times. It waits in your inbox and isn't sent later."
            : 'Off. Alerts can be sent at any time.'
        }
        checked={!!saved}
        disabled={busy}
        onChange={(on) =>
          void onSave(
            { quietHours: on ? { ...(isComplete && !isSame ? draft : { ...draft, ...DEFAULT_QUIET }) } : null },
            on ? 'Quiet hours are on. Check the times below.' : 'Quiet hours are off.',
          )
        }
      />
      {saved && (
        <form onSubmit={submit} className="mt-2 space-y-2">
          <div className="flex gap-2">
            <Field label="From">
              {(id) => (
                <input
                  id={id}
                  type="time"
                  required
                  value={draft.start}
                  onChange={(event) => setDraft({ ...draft, start: event.target.value })}
                  className={FIELD}
                />
              )}
            </Field>
            <Field label="Until">
              {(id) => (
                <input
                  id={id}
                  type="time"
                  required
                  value={draft.end}
                  onChange={(event) => setDraft({ ...draft, end: event.target.value })}
                  className={FIELD}
                />
              )}
            </Field>
          </div>
          <div className="flex items-end gap-2">
            <Field label="Time zone">
              {(id) => (
                <select
                  id={id}
                  value={draft.timeZone}
                  onChange={(event) => setDraft({ ...draft, timeZone: event.target.value })}
                  className={FIELD}
                >
                  {timeZones(saved.timeZone).map((zone) => (
                    <option key={zone} value={zone}>
                      {zone.replace(/_/g, ' ')}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <button
              type="submit"
              disabled={busy || !isChanged || !isComplete || isSame}
              className="terminal-button-secondary min-h-11 shrink-0 text-xs"
            >
              Save
            </button>
          </div>
          {isSame && (
            <p role="alert" className="text-xs text-bear">
              Pick two different times.
            </p>
          )}
        </form>
      )}
    </div>
  )
}
