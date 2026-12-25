export interface Token {
  symbol: string
  name: string
  address: string
  chain: string
  balance: string
  usdValue: number
  logoUrl?: string
}

export interface Portfolio {
  totalUsdValue: number
  tokens: Token[]
  lastUpdated: string
}

export interface ApiError {
  detail: string
  status: number
  // Seconds to wait before retrying — populated from the response's
  // `Retry-After` header on 429s (e.g. the per-IP-limited intel endpoint).
  retryAfter?: number
}

export interface SwapToken {
  symbol: string
  name: string
  address: string
  chain: string
  decimals: number
  logoUrl?: string
  balance?: string
  balanceUsd?: number
}

export interface SwapQuoteRequest {
  fromToken: string
  toToken: string
  fromChain: string
  toChain: string
  amount: string
  fromDecimals: number
  slippage?: number
}

/** One leg of a quoted route. A field is null when the provider didn't state it. */
export interface SwapRouteStep {
  kind: 'swap' | 'bridge'
  provider?: string | null
  fromToken?: string | null
  toToken?: string | null
  fromChain?: string | null
  toChain?: string | null
  fromAmount?: string | null
  toAmount?: string | null
  estimatedSeconds?: number | null
  feeUsd?: number | null
  /** Share of `fromToken` taking this leg; only set where the route splits. */
  percent?: number | null
}

export interface SwapQuote {
  id: string
  fromToken: SwapToken
  toToken: SwapToken
  fromAmount: string
  toAmount: string
  fromAmountUsd: number
  toAmountUsd: number
  exchangeRate: number
  priceImpact: number
  estimatedGas: string
  gasUsd: number
  route: string
  expiresAt: string
  minReceived: string
  slippage: number
  estimatedDuration?: number
  /** USD edge of this route over the runner-up, estimated at quote time. */
  priceImprovementUsd?: number | null
  /** Provider id of the runner-up this edge is measured against. */
  runnerUpProvider?: string | null
  /** Leg-by-leg route, null when the provider returned only a venue. */
  routeSteps?: SwapRouteStep[] | null
  /** All provider-listed route fees; null unless every one is known in USD. */
  routeFeeUsd?: number | null
}

export interface SwapExecuteRequest {
  quoteId: string
}

export interface SwapExecuteResult {
  success: boolean
  swapId: number
  status: 'signed' | 'submitted' | 'completed' | 'failed'
  txHash?: string
  explorerUrl?: string
  swap: {
    fromChain: string
    toChain: string
    fromToken: string
    toToken: string
    fromAmount: string
    expectedToAmount: string
  }
}

// --- Non-custodial (external wallet) swaps ---

export interface UnsignedTx {
  to: string
  data: string
  value: string // hex quantity, e.g. "0x0"
  chainId: number
  gas?: string // hex quantity; absent => wallet estimates
}

export type SolanaPriorityTier = 'normal' | 'fast' | 'turbo'

export interface SwapBuildRequest {
  fromToken: string
  toToken: string
  fromChain: string
  toChain: string
  amount: string
  slippage?: number
  fromAddress: string
  // Solana priority-fee tier (landing speed). EVM swaps ignore it.
  priority?: SolanaPriorityTier
  // Live per-CU priority price (micro-lamports) from the client; overrides the
  // tier's cap on the non-Jito path. EVM swaps ignore it.
  computeUnitPriceMicroLamports?: number
}

export interface SwapBuildResult {
  quoteId: string
  chain: 'evm' | 'solana'
  // EVM (MetaMask / WalletConnect)
  chainId?: number
  tx?: UnsignedTx
  approval?: UnsignedTx | null
  spender?: string
  // Solana (Phantom): base64 VersionedTransaction
  swapTransaction?: string
  // When true (turbo tier), submit the signed tx to the Jito block engine via
  // /swap/submit-jito instead of broadcasting through Phantom's RPC.
  jito?: boolean
  fromToken: SwapToken
  toToken: SwapToken
  fromAmount: string
  toAmount: string
  minReceived: string
  priceImpact: number
  gasUsd: number
  route: string
  expiresAt: string
}

export interface SwapRecordRequest {
  quoteId: string
  txHash: string
  /** Launch/micro-product attribution label (e.g. "mcp", "producthunt"). */
  ref?: string
}

export interface SwapRecordResult {
  success: boolean
  swapId: number
  status: string
  txHash: string
  explorerUrl?: string
}

export type SwapHistoryStatus = 'completed' | 'pending' | 'failed' | 'cancelled' | 'unverified'
export type SwapHistorySort = 'newest' | 'oldest' | 'largest' | 'best_pnl'

/** Why a swap has no realized PnL figure. */
export type SwapPnlUnknownReason =
  | 'not_completed'
  | 'purchase'
  | 'no_cost_basis'
  | 'partial_cost_basis'
  | 'unpriced_cost_basis'
  | 'no_usd_value'
  | 'history_too_long'

/** One swap from GET /webapp/swaps/history. null always means "not known". */
export interface SwapHistoryItem {
  id: string
  status: string
  fromChain: string
  fromChainName: string
  toChain: string
  toChainName: string
  fromToken: string
  toToken: string
  /** Human units, full precision. */
  fromAmount: string | null
  toAmount: string | null
  /** true when toAmount is what the quote promised, not what was seen to arrive. */
  toAmountIsQuote: boolean
  valueUsd: number | null
  fromAmountUsd: number | null
  toAmountUsd: number | null
  realizedPnlUsd: number | null
  realizedPnlPercent: number | null
  pnlUnknownReason: SwapPnlUnknownReason | null
  provider: string | null
  txHash: string | null
  txUrl: string | null
  bridgeTxHash: string | null
  destinationTxHash: string | null
  destinationTxUrl: string | null
  createdAt: string | null
  completedAt: string | null
  durationSeconds: number | null
  failureReason: string | null
}

export interface SwapHistoryPage {
  items: SwapHistoryItem[]
  total: number
  nextOffset: number | null
}

/** Totals for every swap matching the filters (GET /webapp/swaps/summary). */
export interface SwapHistorySummary {
  swapCount: number
  completedCount: number
  volumeUsd: number | null
  volumeUnknownCount: number
  realizedPnlUsd: number | null
  realizedCostUsd: number | null
  pnlCount: number
  pnlUnknownCount: number
  unverifiedCount: number
  topPair: { fromToken: string; toToken: string; count: number } | null
  topChain: { id: string; name: string; count: number } | null
  /** true when the totals cover only the most recent matching swaps. */
  truncated: boolean
  /** Every chain the user has swapped on, whatever the filters. */
  chains: { id: string; name: string }[]
}

/** Server-side filters shared by the history page and its summary. */
export interface SwapHistoryQuery {
  chain?: string
  status?: SwapHistoryStatus
  /** ISO timestamp, inclusive. */
  from?: string
  /** ISO timestamp, exclusive. */
  before?: string
  token?: string
}

/** One swap from GET /webapp/swaps/{id}. Amounts are human-scaled. */
export interface TerminalSwapDetail {
  id: string
  fromChain: string
  toChain: string
  fromToken: string
  toToken: string
  /** Null when the server can't scale the token's amount. */
  fromAmount: string | null
  /** Quoted output, not what arrived. */
  toAmount: string | null
  /** What arrived, when a provider reported it. Null means not observed. */
  receivedAmount: string | null
  /** False when `completed` proves only the source leg of a cross-chain route. */
  arrivalTracked: boolean
  status: string
  txHash: string | null
  destinationTxHash: string | null
  createdAt: string
  completedAt: string | null
  errorMessage: string | null
  errorCategory: string | null
}

export interface CopilotResponse {
  type: 'text' | 'quote' | 'portfolio' | 'error'
  content: string
  data?: Record<string, unknown>
}

export interface PasskeyAuthInitResponse {
  challenge: string
  rpId: string
  allowCredentials?: Array<{
    id: string
    type: 'public-key'
    transports?: string[]
  }> | null
}

export interface PasskeyAuthCompleteResponse {
  success: boolean
  userId: number
  walletAddress: string
  token: string
  expiresAt: string
}

export interface SwapStatusResponse {
  id: number
  status: 'pending' | 'signed' | 'submitted' | 'completed' | 'failed'
  fromChain: string
  toChain: string
  fromToken: string
  toToken: string
  fromAmount: string
  toAmount: string | null
  txHash: string | null
  bridgeTxHash: string | null
  destinationTxHash: string | null
  errorMessage: string | null
  createdAt: string
  completedAt: string | null
}

export interface ChainInfo {
  id: string
  name: string
  chainId: number
  nativeCurrency: string
  explorerUrl: string
}

export interface OHLCVCandle {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

// A single point of a prediction-market probability line: unix seconds + the
// outcome's implied probability as a percentage (0–100).
export interface PredictHistoryPoint {
  time: number
  value: number
}

export interface OrderBookLevel {
  price: number
  size: number
  total: number
}

export interface OrderBookData {
  bids: OrderBookLevel[]
  asks: OrderBookLevel[]
  spread: number
  spreadPercent: number
  midPrice: number
}

export interface TerminalTrade {
  id: string
  price: number
  size: number
  side: 'buy' | 'sell'
  time: number
  isNew?: boolean
}

export interface HLMarket {
  name: string
  asset: string
  szDecimals: number
  maxLeverage: number
  markPrice: number
  fundingRate: number
}

// Per-market intelligence from HyperLiquid's public metaAndAssetCtxs feed —
// the data behind a pro perps desk (open interest, basis, 24h stats, funding).
export interface PerpsMarketContext {
  asset: string // bare HL symbol, e.g. "ETH"
  name: string // "ETH-USD"
  markPrice: number
  oraclePrice: number
  basisPct: number // spot-perp premium, % (mark vs oracle)
  funding: number // hourly funding rate, decimal
  oiNotional: number // open interest in USD
  dayVolume: number // 24h notional volume, USD
  dayChangePct: number // 24h price change, %
  maxLeverage: number
}

// One whale's live position in a market, reconstructed from public HL data.
export interface WhalePosition {
  address: string // shortened 0x…
  side: 'long' | 'short'
  size: number
  notional: number // USD
  leverage: number
  entryPrice: number
  liquidationPrice: number | null // exchange-computed
  unrealizedPnl: number
}

// Smart-money positioning snapshot for a perp from public on-chain positions.
export interface WhaleSnapshot {
  coin: string // "ETH-USD"
  markPrice: number
  sampled: number // number of top accounts inspected
  longNotional: number
  shortNotional: number
  longCount: number
  shortCount: number
  longPct: number // long share of notional, 0–100
  shortLiqAboveNotional: number // "squeeze fuel" above mark
  longLiqBelowNotional: number // downside liquidation exposure
  positions: WhalePosition[] // biggest, by notional
}

// One custodial balance row (per chain + token).
export interface WalletBalance {
  chain: string
  token: string
  /** For display and sorting only. */
  amount: number
  /** Exact sendable amount as a plain decimal string. Use this for money math. */
  amountText?: string
  /** Null when this balance can't be sent from the terminal. */
  decimals?: number | null
  tokenAddress?: string | null
  sendable?: boolean
  priceUsd?: number | null
}

/** One of the user's own custodial sends from the last 24 hours. */
export interface RecentSend {
  chain: string
  token: string
  amount: string
  toAddress: string | null
  txHash: string | null
  status: 'pending' | 'confirming' | 'completed' | 'failed' | 'cancelled'
  idempotencyKey: string | null
  createdAt: string | null
}

export interface WalletSendStatus {
  enabled: boolean
  reason: 'off' | 'paused' | 'unavailable' | null
  recent: RecentSend[]
  perSendLimitUsd?: number
  dailyLimitUsd?: number
  dailyRemainingUsd?: number
  /** Sends from this USD value need 2FA, which only the Telegram bot can ask for. */
  twoFactorFromUsd?: number | null
  /** An earlier withdrawal is still pending, so a new one is refused. */
  unresolved?: boolean
}

// Custodial wallet overview: this user's OWN deposit address + their balances.
// The address is per user, not shared — EVM has no memo field, so a shared
// address gives the watcher nothing to attribute an inbound transfer with.
export interface WalletSummary {
  evmDepositAddress: string | null
  // Null until the SPL side of the deposit watcher lands. An address nothing
  // credits must not be shown as a way to add funds.
  solanaDepositAddress: string | null
  balances: WalletBalance[]
  // Server-side kill-switch — when false the UI pauses the withdraw form.
  withdrawEnabled?: boolean
  // Whether THIS form may send, plus limits and recent sends. Missing means off.
  send?: WalletSendStatus
  // What the watcher actually books. Only these tokens are credited; native
  // transfers emit no log and are not detected at all.
  creditableTokens?: string[]
  creditableChains?: string[]
  // chain -> confirmations required before crediting, so the UI can say how
  // long the wait is instead of guessing.
  depositConfirmations?: Record<string, number>
}

export interface WalletWithdrawResult {
  ok: boolean
  txHash: string | null
  // `checking` (HTTP 202): the outcome is unknown, not failed.
  status: 'submitted' | 'checking'
  message?: string
}

// Always-on macro context for the terminal header. Any field may be null when
// its upstream (alternative.me / CoinGecko / DefiLlama) is unreachable.
export interface MarketRegime {
  fearGreed: { value: number; label: string } | null
  btcDominance: number | null // %
  totalMcap: number | null // USD
  mcapChange24h: number | null // %
  stablecoinMcap: number | null // USD — "dry powder"
}

// A single plain-language card in the cross-market Signals feed.
export interface MarketSignal {
  id: string
  category: 'regime' | 'mover' | 'funding' | 'squeeze'
  severity: 'alert' | 'warn' | 'info'
  emoji: string
  title: string
  detail: string
  market: string // "ETH-USD" or "" for market-wide
}

export interface HLPositionQuote {
  market: string
  side: 'long' | 'short'
  size: number
  leverage: number
  entryPrice: number
  margin: number
  liquidationPrice: number
  fundingRate: number
  fee: number
}

export interface HLPosition {
  id: string
  market: string
  side: 'long' | 'short'
  size: number
  leverage: number
  entryPrice: number
  markPrice: number
  margin: number
  unrealizedPnl: number
  liquidationPrice: number
  fundingRate: number
}

export interface PoolToken {
  symbol: string
  address: string
}

export interface Pool {
  name: string
  address: string
  createdAt: string
  baseToken: PoolToken
  quoteToken: PoolToken
  priceUsd: string | null
  fdvUsd: string | null
  volumeH24: string | null
  reserveUsd: string | null
  priceChangeH1: number | null
  priceChangeH24: number | null
}

export interface TokenSecurity {
  isHoneypot: boolean
  ownerRenounced: boolean
  lpBurned: number
  topHolderPercent: number
  mintAuthority: boolean
  riskLevel: 'safe' | 'caution' | 'danger'
  trustScore?: number
  devHoldingsPercent?: number
}

// A single human-readable safety flag from the aggregated report.
export interface SafetyFlag {
  label: string
  level: 'danger' | 'warn' | 'ok'
}

// Aggregated token-safety report — GoPlus + Honeypot.is (EVM) or RugCheck
// (Solana). Every field is nullable; riskLevel is 'unknown' when no provider
// answered. Powers the pre-trade safety strip.
export interface TokenSafetyReport {
  chain: string
  address: string
  isHoneypot: boolean | null
  canSell: boolean | null
  buyTaxPct: number | null
  sellTaxPct: number | null
  mintable: boolean | null
  freezable: boolean | null
  ownerRenounced: boolean | null
  lpLockedPct: number | null
  topHolderPct: number | null
  holderCount: number | null
  score: number | null // 0–100 trust
  riskLevel: 'safe' | 'caution' | 'danger' | 'unknown'
  flags: SafetyFlag[]
  sources: string[]
}

// One tradeable outcome of a prediction market — the CLOB tokenId is what an
// order is placed against.
export interface MarketToken {
  tokenId: string
  outcome: string
}

export interface PredictionMarket {
  id: string
  // On-chain CTF condition id (0x… hash). Required for resolution/settlement —
  // sent as the order's marketId so predict_monitor can settle the position.
  conditionId?: string
  question: string
  description?: string
  outcomes: string[]
  outcomePrices: number[]
  tokens?: MarketToken[]
  volume: number
  liquidity: number
  endDate?: string
  active: boolean
}

// === Terminal trading (Python /terminal/* execution routes) ===

// HyperLiquid connection status + live account health for the signed-in user.
// Financial fields are best-effort (null when the live HL fetch fails).
export interface PerpsAccountStatus {
  connected: boolean
  address: string | null
  accountValue?: number | null // equity
  maintenanceMarginUsed?: number | null // cross maintenance margin in use now
  totalMarginUsed?: number | null // initial margin in use now
  withdrawable?: number | null
}

// A resting (open) HyperLiquid order as returned by /terminal/perps/orders —
// e.g. a limit entry or a TP/SL trigger. Cancelled by (market, orderId).
export interface TerminalPerpsOrder {
  orderId: string
  market: string
  side: 'buy' | 'sell'
  size: number
  price: number
  orderType: string // "Limit", "Stop Market", "Take Profit Market", …
  reduceOnly: boolean
  isTrigger: boolean
  triggerPrice: number | null
  tpsl: 'tp' | 'sl' | null // set for a trigger that closes a position
  wholePosition: boolean // the trigger follows the position's size
}

// A live open perp position as returned by /terminal/perps/positions. `id` is
// the local PerpPosition row id used to close; it's null when a live HL position
// has no matching local row (e.g. opened outside Suwappu).
export interface TerminalPerpsPosition {
  id: number | null
  market: string
  side: 'long' | 'short'
  size: number
  leverage: number
  entryPrice: number
  markPrice: number | null
  unrealizedPnl: number
  liquidationPrice: number // 0 when HyperLiquid reports none
}

// A level left out is not touched.
export interface PerpsTpSlParams {
  positionId: number
  takeProfit?: number
  stopLoss?: number
  removeTakeProfit?: boolean
  removeStopLoss?: boolean
}

export type PerpsOrderType = 'market' | 'limit'

export interface PerpsExecuteParams {
  market: string
  side: 'long' | 'short'
  size: number
  leverage: number
  marginMode?: 'cross' | 'isolated'
  orderType?: PerpsOrderType
  limitPrice?: number // required when orderType === 'limit'
  tpPrice?: number // market only
  slPrice?: number // market only
}

export interface PerpsExecuteResult {
  ok: boolean
  kind?: 'position' | 'order'
  // Present for a filled market order.
  position?: {
    id: number
    market: string
    side: 'long' | 'short'
    size: number
    entryPrice: number
    leverage: number
    // Null when the level was not requested or HyperLiquid did not confirm it.
    takeProfit?: number | null
    stopLoss?: number | null
  }
  // Present for a resting limit order.
  order?: {
    id: number
    market: string
    side: 'long' | 'short'
    size: number
    price: number
    status: string
  }
}

// A held prediction-market position as returned by /terminal/predict/positions.
export interface PredictionPositionRow {
  id: string
  marketId: string
  question: string
  outcome: string
  tokenId: string
  shares: number
  avgPrice: number
  currentPrice: number
  unrealizedPnl: number
  isResolved: boolean
  claimable: boolean
}

export interface PredictOrderParams {
  tokenId: string
  marketId: string
  question: string
  outcome: string
  side: 'BUY' | 'SELL'
  amount: number
  price: number
}

export interface PredictOrderResult {
  ok: boolean
  orderId?: string
  error?: string
}

export interface PredictRedeemResult {
  ok: boolean
  // True when the redeem tx was broadcast but hasn't confirmed yet.
  pending?: boolean
  txHash?: string | null
  message?: string
  category?: string | null
}

// === Copy Trading ===

export type CopyMode = 'notify' | 'fixed' | 'percentage'

export interface FollowSettings {
  copyMode: CopyMode
  fixedAmount?: number
  percentageAmount?: number
  maxPerTrade?: number
  dailyLimit?: number
  /** Most the follow may copy in total since it started (USD). */
  totalLimit?: number
  /** Copying pauses once the follow has lost this much (USD). */
  stopLoss?: number
  chainFilter?: string[]
  maxSlippage?: number
  /** Restart a paused follow. Saving settings alone never does. */
  resume?: boolean
}

/** Saved settings as the server returns them; null means never set. */
export interface SavedFollowSettings {
  copyMode: CopyMode | 'paper'
  fixedAmount: number | null
  percentageAmount: number | null
  maxPerTrade: number | null
  dailyLimit: number | null
  totalLimit: number | null
  stopLoss: number | null
  chainFilter: string[] | null
  maxSlippage: number | null
}

export type CopyLimitName =
  | 'fixedAmount'
  | 'percentageAmount'
  | 'maxPerTrade'
  | 'dailyLimit'
  | 'totalLimit'
  | 'stopLoss'
  | 'maxSlippage'

export interface CopyAccess {
  /** Server flag for starting or enlarging automatic copying. */
  enabled: boolean
  /** null when signed out. */
  hasPro: boolean | null
  /** Wallet families the server can sign with for this user. */
  signableChains: ('evm' | 'solana')[]
  maxFollows: number
  limits: Record<CopyLimitName, { min: number; max: number; default: number }>
}

export interface TopTrader {
  id: string
  address: string
  name?: string
  // null = no realized result to base it on yet, which is not the same as 0
  pnl7d: number | null
  pnl30d: number | null
  winRate: number | null
  followers: number
  copiers?: number
  totalTrades: number
  trackRecordDays: number
  jellyLinked: boolean
  jellyUsername?: string | null
  jellyWatchUrl?: string | null
}

export interface TraderActivity {
  id: string
  action: 'buy' | 'sell'
  token: string
  tokenPair: string
  chain: string
  fromToken: string
  toToken: string
  fromChain: string
  toChain: string
  amountUsd: number
  pnlUsd: number
  timestamp: string
}

export interface TraderFeedItem extends TraderActivity {
  traderId: string
  traderName?: string | null
  traderAddress: string
  winRate: number | null
  jellyLinked: boolean
  jellyUsername?: string | null
  jellyWatchUrl?: string | null
}

export interface TraderProfile {
  id: string
  address: string
  name?: string
  bio?: string | null
  pnl7d: number | null
  pnl30d: number | null
  winRate: number | null
  followers: number
  totalTrades: number
  bestTrade: number | null
  worstTrade: number | null
  avgTradeSize: number | null
  isFollowing: boolean
  trackRecordDays: number
  jellyLinked: boolean
  jellyUsername?: string | null
  jellyWatchUrl?: string | null
  recentTrades: TraderActivity[]
}

export interface FollowedTrader {
  traderId: string
  address: string
  name?: string
  copyMode: CopyMode | 'paper'
  isPublic: boolean
  paused: boolean
  pauseReason: 'user' | 'loss_limit' | null
  /** USD copied since the follow started; null when not automatic. */
  totalUsed: number | null
  totalLimitReached: boolean
  dailyPnl: number | null
  totalPnl: number | null
  settings: SavedFollowSettings
}

export interface CopyTrade {
  id: string
  traderAddress: string
  traderName?: string | null
  action: 'buy' | 'sell'
  tokenPair: string
  amount: number
  pnl: number | null
  reason?: string | null
  status?:
    | 'pending'
    | 'auto_pending'
    | 'notified'
    | 'executing'
    | 'copied'
    | 'completed'
    | 'paper'
    | 'outcome_unknown'
    | 'skipped'
    | 'failed'
  timestamp: string
}

// === Points / Gamification ===

export type TierName = 'Bronze' | 'Silver' | 'Gold' | 'Platinum' | 'Diamond'

export interface PointsProfile {
  xp: number
  level: number
  tier: TierName
  nextLevelXp: number
  currentLevelXp: number
  streak: number
  longestStreak: number
  lastCheckin: string | null
  rank: number
}

export interface CheckinResponse {
  success: boolean
  xpEarned: number
  newStreak: number
  totalXp: number
}

export interface Milestone {
  id: string
  title: string
  description: string
  icon: string
  category: string
  progress: number
  target: number
  completed: boolean
  xpReward: number
  completedAt?: string
}

export interface Reward {
  id: string
  name: string
  description: string
  cost: number
  stock: number
  category: string
  imageUrl?: string
}

export interface RewardStoreResponse {
  rewards: Reward[]
  userXp: number
}

export interface RedeemRewardResponse {
  success: boolean
  remainingXp: number
  message: string
}

export interface LeaderboardEntry {
  rank: number
  address: string
  xp: number
  level: number
  tier: TierName
}

// === Alerts ===

// The form offers only what GET /webapp/alerts/config lists; percent_change
// alerts can still appear in the list when they were made in the bot.
export type AlertType = 'price_above' | 'price_below' | 'percent_change'
export type AlertStatus = 'active' | 'inactive' | 'triggered'

export interface Alert {
  id: string
  tokenSymbol: string
  tokenAddress?: string
  chain?: string
  alertType: AlertType
  targetValue: number
  triggeredPrice?: number | null
  status: AlertStatus
  // False when the price checker cannot fire this alert.
  monitored?: boolean
  createdAt: string
  triggeredAt?: string | null
}

export interface AlertToken {
  symbol: string
  price: number | null
}

export interface AlertsConfig {
  alertTypes: AlertType[]
  tokens: AlertToken[]
  maxActive: number
  telegramLinked: boolean
}

export interface CreateAlertParams {
  tokenSymbol: string
  chain?: string
  alertType: AlertType
  targetValue: number
}

// === DCA ===

export type DCAFrequency = 'hourly' | 'daily' | 'weekly' | 'monthly'
export type DCAStatus = 'active' | 'paused' | 'completed' | 'cancelled'

// Token amounts are decimal text, so they never pass through a float. Null means
// the server does not know the value.
export interface DCAOrder {
  id: string
  chain: string
  toChain: string
  fromToken: string
  toToken: string
  amountPerOrder: string | null
  totalAmount: string | null
  totalInvested: string | null
  frequency: DCAFrequency | null
  intervalHours: number
  // Null for plans made in the bot, which run until they are stopped.
  totalOrders: number | null
  completedOrders: number
  status: DCAStatus
  nextExecution: string | null
  lastError: string | null
  lastErrorAt: string | null
  createdAt: string
}

export interface DCAChainOption {
  id: string
  name: string
  nativeToken: string | null
  fundingTokens: string[]
  tokens: { symbol: string; name: string }[]
}

export interface DCAConfig {
  enabled: boolean
  // The wallet the server can sign for; null when the account has none.
  walletAddress: string | null
  chains: DCAChainOption[]
  frequencies: { id: DCAFrequency; intervalHours: number }[]
  limits: {
    minPerBuy: string
    maxPerBuy: string
    minBuys: number
    maxBuys: number
    maxTotal: string
    maxOpenPlans: number
  }
}

export interface CreateDCAParams {
  chain: string
  fromToken: string
  toToken: string
  amountPerOrder: string
  frequency: DCAFrequency
  numberOfOrders: number
  idempotencyKey: string
}

// === Limit Orders ===

export type LimitOrderType = 'limit_buy' | 'limit_sell' | 'stop_loss' | 'take_profit'
export type LimitOrderStatus = 'pending' | 'triggered' | 'executed' | 'cancelled' | 'expired' | 'failed'

export interface LimitOrder {
  id: string
  orderType: LimitOrderType
  status: LimitOrderStatus
  fromToken: string
  toToken: string
  fromChain: string
  toChain: string
  amountRaw: string
  triggerPrice: number
  executionPrice?: number | null
  slippage: number
  expiresAt?: string | null
  executedAt?: string | null
  txHash?: string | null
  createdAt: string
}

export interface CreateLimitOrderParams {
  orderType: LimitOrderType
  fromToken: string
  toToken: string
  fromChain: string
  toChain: string
  amount: number
  triggerPrice: number
  slippage: number
  expiresInHours?: number | null
}

// === Lending ===

/** UI shape for a lending market. APYs and utilization are fractions (0.05 = 5%). */
export interface LendingMarket {
  id: string
  asset: string
  /** Collateral token for isolated (Morpho-style) markets. */
  collateral?: string
  chain: string
  supplyAPY: number
  borrowAPY: number
  utilization: number
  /** USD; null when upstream pricing is unavailable (render as unavailable, not $0). */
  totalSupplied: number | null
  totalBorrowed: number | null
  lltv: number
  /** False for markets the API flags as not whitelisted / unsafe. */
  listed: boolean
  /** API risk flags, e.g. bad_debt_unrealized, not_whitelisted. */
  warnings: string[]
}

/**
 * Wire shape of GET /v1/agent/lend/markets (list) and GET /v1/agent/lend/market/:id
 * (detail), api-ts since f81a05f2.
 * APYs and utilization are PERCENT (4.35 = 4.35%), not fractions.
 */
export interface ApiLendMarket {
  id: string
  loanToken?: string | null
  collateralToken?: string | null
  lltv?: number | null
  supplyApy?: number | null
  borrowApy?: number | null
  totalSupplyUsd?: number | null
  totalBorrowUsd?: number | null
  utilization?: number | null
  chainId?: number | null
  listed?: boolean | null
  warnings?: Array<string | { type?: string }> | null
}

// === Wallet Tracker ===

export interface TrackedWallet {
  address: string
  label?: string
  chain: string
  addedAt: string
}

export interface WalletActivity {
  id: string
  walletAddress: string
  walletLabel?: string
  action: 'buy' | 'sell'
  tokenSymbol: string
  tokenAddress: string
  amount: number
  priceUsd: number
  chain: string
  timestamp: string
  txHash?: string
}

export interface WalletStats {
  address: string
  pnl7d: number
  pnl30d: number
  winRate: number
  totalTrades: number
  topHoldings: { symbol: string; valueUsd: number }[]
}

// === Tweet Monitor ===

export interface TrackedTwitterAccount {
  handle: string
  displayName: string
  avatarColor: string
  addedAt: string
}

export interface TweetData {
  id: string
  authorHandle: string
  authorName: string
  authorAvatarColor: string
  content: string
  tokenMentions: string[]
  sentiment: 'bullish' | 'bearish' | 'neutral'
  likes: number
  retweets: number
  timestamp: string
}

// === Pulse (Token Lifecycle Discovery) ===

export interface PulseToken {
  address: string
  symbol: string
  name: string
  chain: string
  stage: 'new' | 'final_stretch' | 'migrated'
  createdAt: string
  marketCap: number
  volume24h: number
  holders: number
  topHolderPercent: number
  devPercent: number
  sniperPercent: number
  bondingProgress?: number // 0-100 for final_stretch
  liquidityUsd: number
  priceUsd: number
  // 24h transaction activity (real, from DexScreener).
  txns24h?: number
  buys24h?: number
  sells24h?: number
  priceChange5m: number
  trustScore?: number
  riskLevel?: 'safe' | 'caution' | 'danger'
  isBundled?: boolean
  bundleCount?: number
  priceChange1h?: number
  priceChange6h?: number
  priceChange24h?: number
  // Final Stretch (pre-migration) signals — best-effort proxies, null when
  // there isn't enough tape/data to judge (never fabricated).
  insidersPercent?: number | null
  bundlePercent?: number | null
}

export interface PulseFilters {
  minMarketCap: number | null
  maxMarketCap: number | null
  minLiquidity: number | null
  minVolume: number | null
  minTxns: number | null
  maxAgeMinutes: number | null
  maxTopHolderPercent: number | null
  maxDevPercent: number | null
  maxSniperPercent: number | null
  maxBundleCount: number | null
  minHolders: number | null
  maxInsidersPercent: number | null
  maxBundlePercent: number | null
}

export interface ReferralStats {
  referral_code: string
  referral_link: string
  total_referrals: number
  active_referrals: number
  total_earnings_usd: number
  pending_rewards_usd: number
  pending_rewards_count: number
  code_times_used: number
  tier: 'standard' | 'power' | 'elite'
  reward_rate_pct: number
  // Web claims. Optional: an older API that omits them reads as "claiming is off".
  claim_enabled?: boolean
  min_claim_usd?: number
  claim_review_threshold_usd?: number
  claim_token?: string
  claim_chain?: string
  held_for_review_usd?: number
  last_claim?: {
    status: string // processing | completed | failed | pending_review | approving | rejected
    amount_usd: string
    created_at: string | null
  } | null
}

// POST /webapp/referrals/claim. `unknown` also covers a response that never arrived.
export interface ReferralClaimResult {
  status:
    | 'credited'
    | 'held_for_review'
    | 'nothing_to_claim'
    | 'below_minimum'
    | 'error'
    | 'disabled'
    | 'unknown'
  amount_usd?: string
  token?: string
  chain?: string
  message?: string
}

export interface ReferralEntry {
  user_id: string
  username: string
  joined_at: string
  total_rewards_usd: number
}

export interface ReferralLeaderboardEntry {
  rank: number
  username: string
  total_reward_usd: number
}

// On-chain fee-cashback rewards (Rewards v1) — GET /webapp/rewards/*
export interface RewardsEntry {
  epochIndex: number
  amountUsd: number
  cashbackUsd: number
  carryoverUsd: number
  status: string // claimable | onchain | credited | claimed_onchain | carryover | rolled
  claimDeadline: string | null
  claimedTxHash: string | null
  hasOnchainLeaf: boolean
}

export interface RewardsSummary {
  accruingUsd: number
  accruingEpochIndex: number
  accruingEndsAt: string
  claimableUsd: number
  onchainUsd: number
  lifetimeUsd: number
  carryoverUsd: number
  cashbackRate: number
  payoutToken: string
  payoutChain: string
  entries: RewardsEntry[]
}

// Token Intel — Bubblemaps/Solscan-style deployer + holder-cluster analysis.
// GET /terminal/intel/{chain}/{token_address}. Every field may be null/empty —
// the backend degrades gracefully and explains what's missing in `notes`.
export interface IntelHolder {
  address: string
  balance: number
  pct: number
}

export type IntelFlag = 'HIGH_TOP10' | 'BUNDLED' | 'SNIPED' | 'SERIAL_DEPLOYER' | 'CLUSTERED'

export interface TokenIntel {
  token_address: string
  chain: string
  name: string | null
  symbol: string | null
  total_supply: number | null
  deployer: string | null
  deployer_prior_deploys: number | null
  deployer_dead_deploys: number | null
  mint_authority: string | null
  top_holders: IntelHolder[]
  top10_pct: number | null
  cluster_groups: string[][]
  bundle_buyer_count: number | null
  snipe_buyer_count: number | null
  pair_created_at: string | null
  flags: IntelFlag[]
  notes: string[]
  generated_at: string | null
}

export interface DevWatchEntry {
  id: number
  deployer_address: string
  chain: string
  label: string | null
  created_at: string
  hits_count: number
}

export interface DevWatchHit {
  token_address: string
  chain: string
  detected_at: string
  label: string | null
}

// Sniping (Solana instant buys). Mirrors bot/services/sniping/terminal_snipe.py.
export interface SnipeLimits {
  minSolPerOrder: number
  maxSolPerOrder: number
  maxSolPerDay: number
  minSlippageBps: number
  maxSlippageBps: number
  minTipLamports: number
  maxTipLamports: number
}

export interface SnipeConfig {
  enabled: boolean
  eligibility: {
    eligible: boolean
    code: string | null
    message: string | null
    walletAddress: string | null
  }
  limits: SnipeLimits
  usedTodaySol: number
  settings: { quickAmounts: number[]; slippageBps: number; tipLamports: number }
  autoSnipe: { available: boolean; active: boolean; activeRules: number }
}

export interface SnipeConfigUpdate {
  quickAmounts?: number[]
  slippageBps?: number
  tipLamports?: number
  autoSnipeEnabled?: false // the server never accepts true
}

export interface SnipeLaunch {
  mint: string
  platform: string
  name: string | null
  symbol: string | null
  detectedAt: string
  liquiditySol: number | null
  hasSocials: boolean
}

export interface SnipePreviewParams {
  mint: string
  solAmount: string
  slippageBps: number
  tipLamports: number
}

export interface SnipePreview {
  previewId: string | null // null when the buy is blocked or the balance is too low
  expiresInSeconds: number
  mint: string
  name: string | null
  symbol: string | null
  safety: {
    blocked: boolean
    blockers: string[]
    warnings: string[]
    score: number
    riskLevel: string
    roundTripLossPct: number | null
    top10Pct: number | null
  }
  walletAddress: string
  walletBalanceSol: number
  enoughBalance: boolean
  slippageBps: number
  expectedTokens: number
  minTokens: number
  cost: {
    buySol: number
    tipSol: number
    maxNetworkFeeSol: number
    maxAccountRentSol: number
    maxTotalSol: number
    platformFeeBps: number
  }
}

export interface SnipeOrder {
  id: number
  mint: string | null
  name: string | null
  symbol: string | null
  solAmount: number
  tipLamports: number
  slippageBps: number | null
  status: string
  message: string | null
  txSignature: string | null
  cancellable: boolean
  createdAt: string | null
}

export interface RewardsClaimPayload {
  epochId: number
  index: number
  account: string
  amount: string // uint256 base units, as string
  merkleProof: string[]
  distributor: string | null
  chainId: number
  claimDeadline: string | null
  alreadyClaimed: boolean | null // null = chain not configured/reachable
}
