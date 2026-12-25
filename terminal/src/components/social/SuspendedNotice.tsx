import { TELEGRAM_BOT_URL } from '../../lib/botLink'
import type { SharingState } from '../../lib/socialApi'

function until(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** Only what the API says: that it happened and until when. It gives no reason. */
export function SuspendedNotice({ sharing }: { sharing: SharingState }) {
  if (!sharing.suspended) return null
  const { suspendedUntil, traderId } = sharing
  return (
    <div className="mt-2 rounded-lg border border-terminal-warn/40 bg-terminal-warn/5 p-3 text-xs leading-relaxed text-terminal-text-secondary">
      <h3 className="text-sm font-semibold text-terminal-text">Your trades are off the feed</h3>
      <p className="mt-1">
        Suwappu took them off.{' '}
        {suspendedUntil ? (
          <>
            This ends on <time dateTime={suspendedUntil}>{until(suspendedUntil)}</time>.
          </>
        ) : (
          'No end date is set.'
        )}
      </p>
      <p className="mt-1.5">
        Until then nobody sees your trades here, whatever the switch below says, and trades you make
        now aren&apos;t shared later. You can still trade and read the feed.
      </p>
      <p className="mt-1.5">
        We can&apos;t show the reason here. To ask about it, send /support to{' '}
        <a
          href={TELEGRAM_BOT_URL}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-sakura-400 underline underline-offset-2"
        >
          the Suwappu bot on Telegram
        </a>
        {traderId && ` and say that you are trader number ${traderId}`}.
      </p>
    </div>
  )
}
