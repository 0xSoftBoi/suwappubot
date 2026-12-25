/**
 * Telegram chrome for the bank: BackButton and MainButton are the chrome inside Telegram.
 * Outside Telegram `hasTelegramChrome()` is false and callers render the in-page fallback (StickyAction).
 */
import { useEffect, useRef } from 'react'
import { telegramWebApp } from '../../../lib/bankAuth'

interface TgButton {
  show: () => void; hide: () => void; onClick: (cb: () => void) => void; offClick: (cb: () => void) => void
  setParams?: (p: { text?: string; color?: string; text_color?: string; is_active?: boolean; is_visible?: boolean }) => void
  showProgress?: (leaveActive?: boolean) => void; hideProgress?: () => void
}
interface TgChrome { BackButton?: TgButton; MainButton?: TgButton; setHeaderColor?: (c: string) => void; setBackgroundColor?: (c: string) => void; enableClosingConfirmation?: () => void; disableClosingConfirmation?: () => void; HapticFeedback?: { notificationOccurred: (t: 'error' | 'success' | 'warning') => void } }

// Only a real Mini App (non-empty initData) counts; the SDK object also exists in ordinary browsers.
const tg = (): TgChrome | undefined => telegramWebApp() as TgChrome | undefined
export const hasTelegramChrome = () => !!tg()?.MainButton

/** Paint Telegram's header and background to the bank canvas. Call once from the shell. */
export function useTelegramCanvas(color = '#0A0B0F') {
  useEffect(() => { try { tg()?.setHeaderColor?.(color); tg()?.setBackgroundColor?.(color) } catch { /* old client */ } }, [color])
}

// BackButton and MainButton are single native controls shared by the page and any sheet above it, so both are stacks:
// the most recently mounted owner drives the button, and when it unmounts the previous owner takes it back.
interface BackEntry { ref: { current: (() => void) | null } }
const backStack: BackEntry[] = []
let backBound = false
const backDispatch = () => backStack[backStack.length - 1]?.ref.current?.()
function syncBack() {
  const b = tg()?.BackButton
  if (!b) return
  if (!backBound) { b.onClick(backDispatch); backBound = true }
  if (backStack.length) b.show(); else b.hide()
}

/** `null` means this owner does not want the button (it then belongs to whoever is below). Pass a no-op to block Back instead. */
export function useBackButton(onBack: (() => void) | null) {
  const ref = useRef(onBack)
  ref.current = onBack
  useEffect(() => {
    if (!onBack || !tg()?.BackButton) return
    const e: BackEntry = { ref }
    backStack.push(e); syncBack()
    return () => { const i = backStack.indexOf(e); if (i >= 0) backStack.splice(i, 1); syncBack() }
  }, [!!onBack]) // eslint-disable-line react-hooks/exhaustive-deps
}

export interface MainButtonSpec { text: string; onClick: () => void; enabled?: boolean; loading?: boolean; destructive?: boolean; visible?: boolean }

interface MainEntry { ref: { current: MainButtonSpec | null } }
const mainStack: MainEntry[] = []
let mainBound = false
const mainDispatch = () => { const s = mainStack[mainStack.length - 1]?.ref.current; if (s && s.enabled !== false && !s.loading) s.onClick() }
function syncMain() {
  const b = tg()?.MainButton
  if (!b) return
  if (!mainBound) { b.onClick(mainDispatch); mainBound = true }
  const spec = mainStack[mainStack.length - 1]?.ref.current
  if (!spec || spec.visible === false) { b.hide(); return }
  const active = spec.enabled !== false && !spec.loading
  b.setParams?.({ text: spec.text, color: !active ? '#1A1D23' : spec.destructive ? '#E5484D' : '#E58D2B', text_color: active ? '#0A0B0F' : '#6B7280', is_active: active, is_visible: true })
  if (spec.loading) b.showProgress?.(false); else b.hideProgress?.()
  b.show()
}

/** Drives Telegram's MainButton. Returns true when Telegram is handling it (so the page must not render its own primary). */
export function useMainButton(spec: MainButtonSpec | null): boolean {
  const ref = useRef(spec)
  ref.current = spec
  const has = !!tg()?.MainButton
  // Registered on the web too (no Telegram): triggerPrimary() lets Enter reach the page's primary action.
  useEffect(() => {
    const e: MainEntry = { ref }
    mainStack.push(e); syncMain()
    return () => { const i = mainStack.indexOf(e); if (i >= 0) mainStack.splice(i, 1); syncMain() }
  }, [])
  useEffect(() => { if (has) syncMain() }, [has, spec?.text, spec?.enabled, spec?.loading, spec?.destructive, spec?.visible])
  return has
}

/** Runs the topmost registered primary action (the same one Telegram's MainButton would run). True when it ran. Used for Enter on the web. */
export function triggerPrimary(): boolean {
  const s = mainStack[mainStack.length - 1]?.ref.current
  if (!s || s.visible === false || s.enabled === false || s.loading) return false
  s.onClick()
  return true
}

/** Ask before closing the Mini App while a form holds unsent input. */
export function useClosingConfirmation(dirty: boolean) {
  useEffect(() => {
    const w = tg(); if (!w) return
    try { if (dirty) w.enableClosingConfirmation?.(); else w.disableClosingConfirmation?.() } catch { /* old client */ }
    return () => { try { w.disableClosingConfirmation?.() } catch { /* noop */ } }
  }, [dirty])
}

export function warningHaptic() { try { tg()?.HapticFeedback?.notificationOccurred('warning') } catch { /* noop */ } }
