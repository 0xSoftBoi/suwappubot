import toast from 'react-hot-toast'
import { usePair } from '../contexts/PairContext'
import { requestMobileTab } from '../components/layout/TradingLayout'
import type { VenuePair } from '../lib/swapDeskChains'
import { useIsMobile } from './useIsMobile'

// What every venue panel's "Trade" button does: pre-fill the swap desk with
// the pair. It signs and sends nothing; quoting and review stay on the desk.
export function useVenueTrade(): (pair: VenuePair) => void {
  const { setSelectedPair } = usePair()
  const isMobile = useIsMobile()
  return (pair) => {
    setSelectedPair(pair)
    if (isMobile) requestMobileTab('swap')
    toast.success(`${pair.base.symbol}/${pair.quote.symbol} loaded into swap`)
  }
}
