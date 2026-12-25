import { useId, type ReactNode } from 'react'
import { TerminalSkeletonText } from '../foundation'

/** A titled list in the feed's settings with its loading, error, empty and "more" states. */
export function SettingsList<T>({
  title,
  empty,
  query,
  error,
  children,
}: {
  title: string
  empty: string
  query: {
    data: { pages: { items: T[] }[] } | undefined
    isError: boolean
    hasNextPage: boolean
    isFetchingNextPage: boolean
    refetch: () => unknown
    fetchNextPage: () => unknown
  }
  error?: string | null
  children: (item: T) => ReactNode
}) {
  const id = useId()
  const { data, isError, hasNextPage, isFetchingNextPage } = query
  const rows = data?.pages.flatMap((page) => page.items).map(children).filter(Boolean)
  return (
    <section aria-labelledby={id} className="border-t border-terminal-border px-4 py-3">
      <h3 id={id} tabIndex={-1} className="text-sm font-medium text-terminal-text outline-none">
        {title}
      </h3>
      {error && (
        <p role="alert" className="mt-1 text-xs text-bear">
          {error}
        </p>
      )}
      {!rows && !isError && (
        <TerminalSkeletonText className="mt-2" lines={2} label={`Loading ${title.toLowerCase()}`} />
      )}
      {!rows && isError && (
        <button
          type="button"
          onClick={() => void query.refetch()}
          className="min-h-11 text-xs text-sakura-400"
        >
          Couldn&apos;t load the list. Try again
        </button>
      )}
      {rows?.length === 0 && !hasNextPage && (
        <p className="mt-1 text-xs text-terminal-text-secondary">{empty}</p>
      )}
      <ul>{rows}</ul>
      {rows && hasNextPage && (
        <button
          type="button"
          onClick={() => void query.fetchNextPage()}
          aria-disabled={isFetchingNextPage || undefined}
          className="min-h-11 text-xs font-medium text-sakura-400"
        >
          {isFetchingNextPage ? 'Loading' : isError ? "Couldn't load more. Try again" : 'Show more'}
        </button>
      )}
    </section>
  )
}
