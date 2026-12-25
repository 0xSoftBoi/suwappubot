import { lazy, type ComponentType, type LazyExoticComponent } from 'react'
import type { VenueTab } from '../../contexts/BottomTabContext'

interface VenueTabConfig {
  id: VenueTab
  label: string
  // Command-palette subtitle and icon.
  hint: string
  icon: string
  Panel: LazyExoticComponent<ComponentType>
}

// Protocol venues that render as spot-desk tabs. One list drives the desktop
// tab bar, the mobile "More" strip and the command palette, so adding a venue
// is one entry here plus its id in `VenueTab`. Hosts a panel calls from the
// browser must also be in the CSP `connect-src` in terminal/nginx.conf.
export const VENUE_TABS: VenueTabConfig[] = [
  {
    id: 'lido',
    label: 'Lido',
    hint: 'Lido stETH market cap & APR',
    icon: '🌊',
    Panel: lazy(() => import('../lido/LidoPanel').then((m) => ({ default: m.LidoPanel }))),
  },
  {
    id: 'aave',
    label: 'Aave',
    hint: 'Aave markets, TVL & rates',
    icon: '👻',
    Panel: lazy(() => import('../aave/AavePanel').then((m) => ({ default: m.AavePanel }))),
  },
  {
    id: 'compound',
    label: 'Compound',
    hint: 'Compound markets, TVL & rates',
    icon: '🏛️',
    Panel: lazy(() => import('../compound/CompoundPanel').then((m) => ({ default: m.CompoundPanel }))),
  },
  {
    id: 'euler',
    label: 'Euler',
    hint: 'Euler lending vaults, TVL & APY',
    icon: '🔷',
    Panel: lazy(() => import('../euler/EulerPanel').then((m) => ({ default: m.EulerPanel }))),
  },
  {
    id: 'yearn',
    label: 'Yearn',
    hint: 'Yearn vaults, TVL & net APR',
    icon: '🔵',
    Panel: lazy(() => import('../yearn/YearnPanel').then((m) => ({ default: m.YearnPanel }))),
  },
  {
    id: 'uniswap',
    label: 'Uniswap',
    hint: 'Uniswap major pools, TVL & volume',
    icon: '🦄',
    Panel: lazy(() => import('../uniswap/UniswapPanel').then((m) => ({ default: m.UniswapPanel }))),
  },
  {
    id: 'pancakeswap',
    label: 'PancakeSwap',
    hint: 'PancakeSwap major pools, TVL & volume',
    icon: '🥞',
    Panel: lazy(() =>
      import('../pancakeswap/PancakeSwapPanel').then((m) => ({ default: m.PancakeSwapPanel })),
    ),
  },
]
