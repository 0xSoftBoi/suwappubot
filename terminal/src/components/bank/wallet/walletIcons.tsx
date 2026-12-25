import type { ReactNode } from 'react'

/**
 * Inline wallet marks for the picker (no network image loads; the CSP forbids external image hosts).
 * Each mark is a self-contained 32x32 tile with its own background so it reads the same in light and dark.
 * Drawn here: coinbase, okx, ledger, walletconnect. Everything else is a neutral monogram in the brand colour
 * (we do not ship an approximation of a logo we cannot reproduce faithfully). Installed wallets announce their own icon (EIP-6963).
 */
const Tile = ({ bg, children }: { bg: string; children: ReactNode }) => (
  <svg viewBox="0 0 32 32" width="100%" height="100%" aria-hidden focusable="false"><rect width="32" height="32" fill={bg} />{children}</svg>
)

const Mono = ({ bg, fg = '#fff', letter }: { bg: string; fg?: string; letter: string }) => (
  <Tile bg={bg}><text x="16" y="16" textAnchor="middle" dominantBaseline="central" fontFamily="system-ui, -apple-system, 'Segoe UI', sans-serif" fontWeight="700" fontSize="17" fill={fg}>{letter}</text></Tile>
)

const MARKS: Record<string, () => ReactNode> = {
  coinbase: () => (<Tile bg="#0052FF"><circle cx="16" cy="16" r="9" fill="#fff" /><rect x="12.5" y="12.5" width="7" height="7" rx="1.6" fill="#0052FF" /></Tile>),
  okx: () => (<Tile bg="#000"><g fill="#fff"><rect x="8" y="8" width="5" height="5" /><rect x="19" y="8" width="5" height="5" /><rect x="13.5" y="13.5" width="5" height="5" /><rect x="8" y="19" width="5" height="5" /><rect x="19" y="19" width="5" height="5" /></g></Tile>),
  ledger: () => (<Tile bg="#000"><g fill="none" stroke="#fff" strokeWidth="2.6"><path d="M7 17.5V25h8" /><path d="M25 14.5V7h-8" /></g><rect x="14" y="14" width="4" height="4" fill="#fff" /></Tile>),
  walletconnect: () => (<Tile bg="#3B99FC"><g fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M8.5 13.2c4.2-4.1 10.8-4.1 15 0" /><path d="M6.5 18.4l4 3.8 4-3.8 4 3.8 4-3.8" strokeWidth="2.4" /></g></Tile>),
  metamask: () => <Mono bg="#E8831D" letter="M" />,
  bitget: () => <Mono bg="#00A8B5" letter="B" />,
  imtoken: () => <Mono bg="#11C4D1" letter="i" />,
  ambire: () => <Mono bg="#6000FF" letter="A" />,
  anchorage: () => <Mono bg="#1F3A5F" letter="A" />,
}

/** Keys that are monograms rather than drawn marks. */
export const MONOGRAM_KEYS = ['metamask', 'bitget', 'imtoken', 'ambire', 'anchorage'] as const

/** `wc` in the picker's definitions maps to the WalletConnect mark. */
export function staticMark(key: string): ReactNode | null {
  const k = key === 'wc' ? 'walletconnect' : key
  return MARKS[k]?.() ?? null
}

/** Only a self-contained raster/SVG data URI from a wallet announcement is ever put in an <img>; anything else is dropped. */
const DATA_IMG = /^data:image\/(png|jpe?g|gif|webp|svg\+xml)(;[a-z0-9=._-]+)*[;,]/i
export function safeIcon(src: unknown): string | undefined {
  return typeof src === 'string' && src.length < 300_000 && DATA_IMG.test(src) ? src : undefined
}
