/**
 * Telegram chrome for the bank: BackButton and MainButton are the chrome inside Telegram.
 * Outside Telegram `hasTelegramChrome()` is false and callers render the in-page fallback (StickyAction).
 */
import { useEffect, useRef } from 'react'

interface TgButton {
  show: () => void; hide: () => void; onClick: (cb: () => void) => void; offClick: (cb: () => void) => void
  setParams?: (p: { text?: string; color?: string; text_color?: string; is_active?: boolean; is_visible?: boolean }) => void
  showProgress?: (leaveActive?: boolean) => void; hideProgress?: () => void
}
interface TgChrome { BackButton?: TgButton; MainButton?: TgButton; setHeaderColor?: (c: string) => void; setBackgroundColor?: (c: string) => void; enableClosingConfirmation?: () => void; disableClosingConfirmation?: () => void; HapticFeedback?: { notificationOccurred: (t: 'error' | 'success' | 'warning') => void } }

const tg = (): TgChrome | undefined => (typeof window === 'undefined' ? undefined : (window.Telegram?.WebApp as unknown as TgChrome | undefined))
export const hasTelegramChrome = () => !!tg()?.MainButton

/** Paint Telegram's header and background to the bank canvas. Call once from the shell. */
export function useTelegramCanvas(color = '#0A0B0F') {
  useEffect(() => { try { tg()?.setHeaderColor?.(color); tg()?.setBackgroundColor?.(color) } catch { /* old client */ } }, [color])
}

export function useBackButton(onBack: (() => void) | null) {
  const ref = useRef(onBack)
  ref.current = onBack
  useEffect(() => {
    const b = tg()?.BackButton
    if (!b || !onBack) return
    const cb = () => ref.current?.()
    b.onClick(cb); b.show()
    return () => { b.offClick(cb); b.hide() }
  }, [!!onBack]) // eslint-disable-line react-hooks/exhaustive-deps
}

export interface MainButtonSpec { text: string; onClick: () => void; enabled?: boolean; loading?: boolean; destructive?: boolean; visible?: boolean }

/** Drives Telegram's MainButton. Returns true when Telegram is handling it (so the page must not render its own primary). */
export function useMainButton(spec: MainButtonSpec | null): boolean {
  const ref = useRef(spec)
  ref.current = spec
  const b = tg()?.MainButton
  useEffect(() => {
    if (!b) return
    const cb = () => { const s = ref.current; if (s && s.enabled !== false && !s.loading) s.onClick() }
    b.onClick(cb)
    return () => { b.offClick(cb); b.hide() }
  }, [b])
  useEffect(() => {
    if (!b) return
    if (!spec || spec.visible === false) { b.hide(); return }
    const active = spec.enabled !== false && !spec.loading
    b.setParams?.({ text: spec.text, color: !active ? '#1A1D23' : spec.destructive ? '#E5484D' : '#E58D2B', text_color: active ? '#0A0B0F' : '#6B7280', is_active: active, is_visible: true })
    if (spec.loading) b.showProgress?.(false); else b.hideProgress?.()
    b.show()
  }, [b, spec?.text, spec?.enabled, spec?.loading, spec?.destructive, spec?.visible]) // eslint-disable-line react-hooks/exhaustive-deps
  return !!b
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
