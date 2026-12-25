import type { SocialCard } from '../../lib/socialApi'

/** Neutral remarks from the API. They say what the feed shows and never why. */
export function CardNotices({ card, className = 'mt-0.5' }: { card: SocialCard; className?: string }) {
  const notices = card.risk?.notices
  if (!notices?.length) return null
  return (
    <ul aria-label="Activity on the feed" className={`space-y-0.5 ${className}`}>
      {notices.map((notice) => (
        <li key={notice.code} className="flex gap-1.5 text-[11px] leading-snug text-terminal-text-secondary">
          <span
            aria-hidden="true"
            className="mt-px flex h-3 w-3 shrink-0 items-center justify-center rounded-full border border-current text-[8px] font-semibold leading-none"
          >
            i
          </span>
          {notice.text}
        </li>
      ))}
    </ul>
  )
}
