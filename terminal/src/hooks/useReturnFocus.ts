import { useEffect, useRef } from 'react'

/**
 * For a sheet opened from another sheet. What had focus is gone by the time this
 * one closes, so the caller says where focus belongs.
 */
export function useReturnFocus(find: () => HTMLElement | null | undefined) {
  const latest = useRef(find)
  latest.current = find
  useEffect(() => () => latest.current()?.focus({ preventScroll: true }), [])
}
