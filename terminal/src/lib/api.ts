import { getAuthToken } from './auth'
import { getRef } from './attribution'
import type {
  BridgeBuildRequest,
  BridgeBuildResult,
  BridgeRoutesRequest,
  BridgeRoutesResponse,
  BridgeTransfer,
} from '../types/bridge'
import type {
  SwapQuoteRequest,
  SwapQuote,
  SwapExecuteRequest,
  SwapExecuteResult,
  SwapBuildRequest,
  SwapBuildResult,
  SwapRecordRequest,
  SwapRecordResult,
  TerminalSwapDetail,
  SwapHistoryPage,
  SwapHistoryQuery,
  SwapHistorySort,
  SwapHistorySummary,
  CopilotResponse,
  PasskeyAuthInitResponse,
  PasskeyAuthCompleteResponse,
  Portfolio,
  ChainInfo,
  SwapToken,
  OHLCVCandle,
  PredictHistoryPoint,
  OrderBookData,
  TerminalTrade,
  Pool,
  TokenSecurity,
  TokenSafetyReport,
  HLMarket,
  PerpsMarketContext,
  WhaleSnapshot,
  WalletSummary,
  WalletWithdrawResult,
  MarketRegime,
  MarketSignal,
  PulseToken,
  HLPosition,
  PredictionMarket,
  PerpsAccountStatus,
  TerminalPerpsPosition,
  TerminalPerpsOrder,
  PerpsTpSlParams,
  PerpsExecuteParams,
  PerpsExecuteResult,
  PredictionPositionRow,
  PredictOrderParams,
  PredictOrderResult,
  PredictRedeemResult,
  TopTrader,
  TraderFeedItem,
  TraderProfile,
  FollowedTrader,
  CopyAccess,
  CopyTrade,
  FollowSettings,
  PointsProfile,
  CheckinResponse,
  Milestone,
  Reward,
  RewardStoreResponse,
  RedeemRewardResponse,
  LeaderboardEntry,
  Alert,
  AlertsConfig,
  CreateAlertParams,
  DCAConfig,
  DCAOrder,
  CreateDCAParams,
  LimitOrder,
  ReferralStats,
  ReferralClaimResult,
  ReferralEntry,
  ReferralLeaderboardEntry,
  RewardsSummary,
  RewardsClaimPayload,
  CreateLimitOrderParams,
  LendingMarket,
  ApiLendMarket,
  TrackedWallet,
  TrackedTwitterAccount,
  TweetData,
  WalletActivity,
  TokenIntel,
  DevWatchEntry,
  DevWatchHit,
  SnipeConfig,
  SnipeConfigUpdate,
  SnipeLaunch,
  SnipeOrder,
  SnipePreview,
  SnipePreviewParams,
} from '../types/api'
import type {
  MarketDataStatus,
  MarketDataOhlcvResponse,
  MarketDataPerpsMarketsResponse,
  MarketDataPerpsHistoryResponse,
  MarketDataPredictionsMarketsResponse,
  MarketDataPredictionsHistoryResponse,
  MarketDataLendMarketsResponse,
} from '../types/marketData'

const BASE_URL = import.meta.env.VITE_API_URL || ''

/** Signal for calls that may use the whole 60s gateway window. */
function slowRequestSignal(): AbortSignal | null {
  return typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(58_000) : null
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getAuthToken()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }

  // Dev mode header
  if (!token && typeof window !== 'undefined' && window.location.hostname === 'localhost') {
    headers['X-Dev-User-Id'] = '12345'
  }

  // A hung backend (nginx holds the proxy open for up to 60s) left requests
  // with no caller-supplied signal pending forever — the UI just froze with no
  // error. Only add the timeout when the caller didn't pass its own signal, so
  // TanStack's unmount/refetch cancellation keeps working untouched.
  const timeoutSignal =
    options.signal === undefined && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(20_000)
      : undefined

  let res: Response
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      credentials: 'include',
      ...options,
      headers,
      ...(timeoutSignal ? { signal: timeoutSignal } : {}),
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw { detail: 'Suwappu is taking too long to respond. Try again.', status: 0 }
    }
    // TanStack supplies an AbortSignal to quote/route queries. Preserve an
    // intentional cancellation instead of misreporting it as a network outage.
    if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error
    }
    // fetch() rejects (TypeError "Load failed" / "Failed to fetch") on network/CORS
    // failures — surface a human message instead of the raw browser error.
    throw { detail: "Can't reach Suwappu right now. Check your connection and try again.", status: 0 }
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({ detail: res.statusText }))
    const friendly =
      res.status === 401
        ? token
          ? 'Your session expired — reconnect your wallet.'
          : 'Sign in to see this — connect a wallet, Google or passkey.'
      : res.status === 403 ? "You don't have access to that."
      : res.status === 429 ? 'Too many requests — slow down a moment.'
      : res.status >= 500 ? 'Server hiccup — please retry in a few seconds.'
      : null
    // Rate-limited endpoints (e.g. /terminal/intel/*) send Retry-After (seconds)
    // — surface it so callers can back off instead of hammering the API.
    const retryAfterHeader = res.headers.get('Retry-After')
    const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : undefined
    throw {
      // For 401 our copy (sign in vs. session expired) beats the API's generic
      // "Not authenticated".
      detail: (res.status === 401 && friendly) || body.detail || body.message || friendly || res.statusText,
      status: res.status,
      ...(Number.isFinite(retryAfter) ? { retryAfter } : {}),
      // A failed /swap/execute names the swap row it created, if any.
      ...(typeof body.swapId === 'number' ? { swapId: body.swapId } : {}),
    }
  }
  return res.json()
}

function swapHistoryParams(query: SwapHistoryQuery): URLSearchParams {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value)
  return params
}

const LEND_CHAIN_NAMES: Record<number, string> = {
  1: 'Ethereum',
  10: 'Optimism',
  137: 'Polygon',
  8453: 'Base',
  42161: 'Arbitrum',
}

/** Adapt the api-ts lend wire shape (percent units) to the UI's LendingMarket (fractions). */
export function toLendingMarket(m: ApiLendMarket): LendingMarket {
  const pct = (v: number | null | undefined) => (Number.isFinite(v) ? (v as number) / 100 : 0)
  const num = (v: number | null | undefined) => (Number.isFinite(v) ? (v as number) : 0)
  return {
    id: m.id,
    asset: m.loanToken || '?',
    collateral: m.collateralToken || undefined,
    chain: m.chainId != null ? (LEND_CHAIN_NAMES[m.chainId] ?? `Chain ${m.chainId}`) : '',
    supplyAPY: pct(m.supplyApy),
    borrowAPY: pct(m.borrowApy),
    utilization: pct(m.utilization),
    totalSupplied: Number.isFinite(m.totalSupplyUsd) ? (m.totalSupplyUsd as number) : null,
    totalBorrowed: Number.isFinite(m.totalBorrowUsd) ? (m.totalBorrowUsd as number) : null,
    lltv: num(m.lltv),
    // Fail closed: only an explicit listed=true counts as verified.
    listed: m.listed === true,
    warnings: (m.warnings ?? [])
      .map((w) => (typeof w === 'string' ? w : w?.type ?? ''))
      .filter(Boolean),
  }
}

export const api = {
  // Auth
  // `chainId` is the chain the wallet is connected to. Smart accounts
  // (Coinbase Smart Wallet, Safe, passkey/4337) verify their own signature
  // on-chain via EIP-1271 and bind it to block.chainid, so the backend must
  // know which chain to check — send it whenever wagmi knows it.
  async walletChallenge(address: string, chainId?: number) {
    const result = await request<{ nonce: string; challenge: string }>('/auth/turnkey/challenge', {
      method: 'POST',
      body: JSON.stringify({ address, ...(chainId ? { chainId } : {}) }),
    })
    return { nonce: result.nonce, message: result.challenge }
  },

  async walletVerify(address: string, signature: string, nonce: string, provider?: string) {
    const result = await request<{
      token: string
      expiresAt: string
      user?: { id?: number }
    }>('/auth/turnkey/verify', {
      method: 'POST',
      // `provider` lets the client tag a hardware wallet ("ledger"); the backend
      // defaults to "external" when it's absent. Either way the wallet is keyless.
      body: JSON.stringify({ address, signature, nonce, ...(provider ? { provider } : {}) }),
    })
    return { token: result.token, expiresAt: result.expiresAt, userId: result.user?.id ?? 0 }
  },

  // Solana (Phantom) SIWS auth — mirrors the EVM challenge/verify but ed25519.
  async solanaChallenge(address: string) {
    const result = await request<{ nonce: string; challenge: string }>('/auth/solana/challenge', {
      method: 'POST',
      body: JSON.stringify({ address }),
    })
    return { nonce: result.nonce, message: result.challenge }
  },

  async solanaVerify(address: string, signature: string, nonce: string) {
    const result = await request<{
      token: string
      expiresAt: string
      user?: { id?: number }
    }>('/auth/solana/verify', {
      method: 'POST',
      body: JSON.stringify({ address, signature, nonce }),
    })
    return { token: result.token, expiresAt: result.expiresAt, userId: result.user?.id ?? 0 }
  },

  async getMe() {
    const result = await request<{
      authenticated: boolean
      userId?: number
      address?: string
      walletProvider?: string
      sessionSource?: string
    }>('/auth/me')
    if (!result.authenticated || !result.userId || !result.address) {
      throw { detail: 'Not authenticated', status: 401 }
    }
    return {
      userId: result.userId,
      walletAddress: result.address,
      walletProvider: result.walletProvider ?? null,
      sessionSource: result.sessionSource ?? null,
    }
  },

  logout() {
    return request<{ success: boolean }>('/auth/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    })
  },

  // Telegram Mini App login: validate the WebApp initData server-side (HMAC over
  // the bot token), resolve/create the user + wallet, and mint the same session
  // JWT the passkey/OAuth flows mint (also sets the httponly suwappu_auth cookie).
  async telegramAuth(initData: string) {
    const result = await request<{
      token: string
      expiresAt: string
      user?: { id?: number }
      address?: string
    }>('/auth/telegram', {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': initData },
      body: JSON.stringify({ initData }),
    })
    return {
      token: result.token,
      expiresAt: result.expiresAt,
      userId: result.user?.id ?? 0,
      walletAddress: result.address ?? '',
    }
  },

  passkeyRegisterInit(displayName?: string) {
    return request<{
      challenge: string
      userId: string
      userName: string
      rpId: string
      rpName: string
      attestation: string
    }>('/auth/passkey/register/init', {
      method: 'POST',
      body: JSON.stringify({ displayName }),
    })
  },

  passkeyRegisterComplete(body: {
    credentialId: string
    attestationObject: string
    clientDataJSON: string
    userHandle?: string
    transports: string[]
  }) {
    return request<{
      success: boolean
      userId: number
      walletAddress: string
      subOrgId: string
      token: string
      expiresAt: string
    }>('/auth/passkey/register/complete', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  },

  // OAuth (Google one-tap / social login). The start endpoint 302-redirects to
  // the provider, so callers must do a full-page navigation to oauthStartUrl()
  // rather than fetch() it (XHR can't follow the cross-origin redirect).
  oauthStartUrl(provider: 'google' | 'twitter', redirectUrl: string) {
    const params = new URLSearchParams({ redirect_url: redirectUrl })
    return `${BASE_URL}/auth/oauth/${provider}/authorize?${params}`
  },

  // Forward the provider's callback (code+state) to the backend so it can
  // exchange the code, provision/link the wallet, mint the session JWT and set
  // the httponly cookie. Returns the backend's callback URL so the caller can
  // do a full-page navigation (which lets the browser persist the Set-Cookie
  // from the backend's 302 response).
  oauthCallbackUrl(provider: 'google' | 'twitter', search: string) {
    const qs = search.startsWith('?') ? search.slice(1) : search
    return `${BASE_URL}/auth/oauth/${provider}/callback?${qs}`
  },

  passkeyAuthenticateInit() {
    return request<PasskeyAuthInitResponse>('/auth/passkey/authenticate/init', {
      method: 'POST',
      body: JSON.stringify({}),
    })
  },

  passkeyAuthenticateComplete(body: {
    credentialId: string
    authenticatorData: string
    clientDataJSON: string
    signature: string
    userHandle?: string
  }) {
    return request<PasskeyAuthCompleteResponse>('/auth/passkey/authenticate/complete', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  },

  // Bridge — cross-chain routes and in-flight tracking. Separate from swap
  // because the interesting state is what happens *between* the chains, which
  // a single quote/execute pair has nowhere to put.
  getBridgeRoutes(req: BridgeRoutesRequest, signal?: AbortSignal) {
    return request<BridgeRoutesResponse>('/webapp/bridge/routes', {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    })
  },

  // Build the unsigned tx(s) AND start tracking the transfer. The server issues
  // the transferId before anything is signed, so a broadcast always has
  // something to be recorded against.
  buildBridgeTransfer(req: BridgeBuildRequest) {
    return request<BridgeBuildResult>('/webapp/bridge/build', {
      method: 'POST',
      body: JSON.stringify(req),
    })
  },

  recordBridgeTransfer(req: { transferId: number; txHash: string }) {
    return request<BridgeTransfer>('/webapp/bridge/record', {
      method: 'POST',
      body: JSON.stringify(req),
    })
  },

  getBridgeTransfer(id: string) {
    return request<BridgeTransfer>(`/webapp/bridge/transfers/${encodeURIComponent(id)}`)
  },

  // Swap
  getSwapQuote(req: SwapQuoteRequest, signal?: AbortSignal) {
    return request<SwapQuote>('/webapp/swap/quote', {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    })
  },

  executeSwap(req: SwapExecuteRequest) {
    return request<SwapExecuteResult>('/webapp/swap/execute', {
      method: 'POST',
      body: JSON.stringify(req),
    })
  },

  // Non-custodial swap: build unsigned tx(s) for the connected external wallet to
  // sign client-side (server holds no key), then record the broadcast tx hash.
  buildSwap(req: SwapBuildRequest) {
    return request<SwapBuildResult>('/webapp/swap/build', {
      method: 'POST',
      body: JSON.stringify(req),
    })
  },

  recordSwap(req: SwapRecordRequest) {
    // Attach the launch/micro-product attribution captured on landing (if any).
    const ref = req.ref ?? getRef()
    return request<SwapRecordResult>('/webapp/swap/record', {
      method: 'POST',
      body: JSON.stringify(ref ? { ...req, ref } : req),
    })
  },

  // Swap history for the current session (JWT auth) — terminal/external-wallet
  // users can't reach the Telegram-only /users/me/swaps, so this is the parallel.
  getSwapHistory(query: SwapHistoryQuery, sort: SwapHistorySort, offset: number, limit = 25) {
    const params = swapHistoryParams(query)
    params.set('sort', sort)
    params.set('offset', String(offset))
    params.set('limit', String(limit))
    return request<SwapHistoryPage>(`/webapp/swaps/history?${params}`)
  },

  getSwapSummary(query: SwapHistoryQuery) {
    return request<SwapHistorySummary>(`/webapp/swaps/summary?${swapHistoryParams(query)}`)
  },

  // Live status of one of the session user's swaps; 404 for anyone else's.
  getSwap(swapId: string) {
    return request<TerminalSwapDetail>(`/webapp/swaps/${encodeURIComponent(swapId)}`)
  },

  // Submit a Phantom-signed Solana tx to the Jito block engine (MEV-protected
  // bundle landing) via the server proxy. Returns the on-chain signature.
  submitJitoSwap(signedTransaction: string) {
    return request<{ signature: string }>('/webapp/swap/submit-jito', {
      method: 'POST',
      body: JSON.stringify({ signedTransaction }),
    })
  },

  // Tokens
  getPopularTokens(chain?: string) {
    const params = chain ? `?chain=${chain}` : ''
    return request<SwapToken[]>(`/webapp/tokens/popular${params}`)
  },

  searchTokens(query: string, chain?: string) {
    const params = new URLSearchParams({ q: query })
    if (chain) params.set('chain', chain)
    return request<SwapToken[]>(`/webapp/tokens/search?${params}`)
  },

  getChains() {
    return request<ChainInfo[]>('/webapp/chains')
  },

  // Chart
  getOHLCV(pair: string, chain: string, interval: string, limit: number) {
    const params = new URLSearchParams({ pair, chain, interval, limit: String(limit) })
    return request<OHLCVCandle[]>(`/terminal/chart/ohlcv?${params}`)
  },

  // Perps candles — HyperLiquid candleSnapshot (public). `coin` is the HL asset
  // symbol; "ETH-USD" is accepted and reduced server-side.
  getPerpsCandles(coin: string, interval: string, limit = 300) {
    const params = new URLSearchParams({ coin, interval, limit: String(limit) })
    return request<OHLCVCandle[]>(`/terminal/perps/candles?${params}`)
  },

  // Perps market intelligence — HyperLiquid metaAndAssetCtxs (public): mark/
  // oracle, basis, funding, open interest, 24h volume + change per market.
  getPerpsContext() {
    return request<PerpsMarketContext[]>('/terminal/perps/context')
  },

  // Smart-money positioning — top accounts' live positions in a coin,
  // aggregated long-vs-short, from public HyperLiquid on-chain data.
  // Custodial wallet — deposit addresses + balances (authed).
  getWalletSummary() {
    return request<WalletSummary>('/terminal/wallet/summary')
  },

  // Send a custodial balance to an external address (authed, money path).
  // `amount` is the exact decimal string; the server rejects JSON numbers.
  withdrawFunds(params: { chain: string; token: string; amount: string; toAddress: string; idempotency_key: string }) {
    return request<WalletWithdrawResult>('/terminal/wallet/withdraw', {
      method: 'POST',
      body: JSON.stringify(params),
      // Longer than the default 20s (and the 60s proxy limit): giving up early
      // here would only turn a clear answer into an unknown one.
      signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(70_000) : undefined,
    })
  },

  getPerpsWhales(coin: string) {
    return request<WhaleSnapshot>(`/terminal/perps/whales?coin=${encodeURIComponent(coin)}`)
  },

  // Macro regime — Fear&Greed + BTC dominance/mcap + stablecoin supply (public).
  getMarketRegime() {
    return request<MarketRegime>('/terminal/market/regime')
  },

  // Cross-market Signals feed — movers, funding extremes, squeezes, regime.
  getSignals() {
    return request<MarketSignal[]>('/terminal/signals')
  },

  // Final Stretch (pre-migration/pre-graduation) Pulse discovery stage —
  // public, read-only, display/filter only.
  getFinalStretch(limit = 30) {
    return request<PulseToken[]>(`/terminal/discovery/final-stretch?limit=${limit}`)
  },

  // Prediction probability history — Polymarket prices-history (public) for a
  // single outcome's CLOB token id. `range` is a window: 1H/6H/1D/1W/1M/ALL.
  getPredictHistory(tokenId: string, range = '1W') {
    const params = new URLSearchParams({ tokenId, range })
    return request<PredictHistoryPoint[]>(`/terminal/predict/history?${params}`)
  },

  getOrderBook(symbol = 'ETHUSDC', depth = 15) {
    const params = new URLSearchParams({ symbol, depth: String(depth) })
    return request<OrderBookData>(`/terminal/orderbook?${params}`)
  },

  getRecentTrades(symbol = 'ETHUSDC', limit = 50) {
    const params = new URLSearchParams({ symbol, limit: String(limit) })
    return request<TerminalTrade[]>(`/terminal/trades?${params}`)
  },

  // Portfolio — real route: GET /webapp/me/portfolio
  getPortfolio() {
    return request<Portfolio>('/webapp/me/portfolio')
  },

  // Solana data proxy — the Helius key stays server-side; the client never sees it.
  solanaRpc<T = unknown>(method: string, params: unknown) {
    return request<T>('/webapp/solana/rpc', {
      method: 'POST',
      body: JSON.stringify({ method, params }),
    })
  },

  solanaTxHistory<T = unknown>(address: string, limit = 15) {
    return request<T>(`/webapp/solana/tx-history?address=${address}&limit=${limit}`)
  },

  // Referrals
  getReferralStats() {
    return request<ReferralStats>('/webapp/referrals/stats')
  },

  // Claims every pending reward (authed, money path). No body: the server takes
  // the user from the session and the amount from its own ledger.
  claimReferralRewards() {
    return request<ReferralClaimResult>('/webapp/referrals/claim', { method: 'POST' })
  },

  getReferralsList(limit = 50) {
    return request<{ referrals: ReferralEntry[] }>(`/webapp/referrals?limit=${limit}`).then(r => r.referrals ?? [])
  },

  getReferralCode() {
    return request<{ code: string; link: string }>('/webapp/referrals/code')
  },

  getReferralLeaderboard(limit = 20) {
    return request<{ leaderboard: ReferralLeaderboardEntry[] }>(`/webapp/referrals/leaderboard?limit=${limit}`).then(r => r.leaderboard ?? [])
  },

  // Rewards (on-chain fee cashback) — read-only; custodial claims happen in the
  // Telegram bot, on-chain claims are submitted from the user's own wallet.
  getRewardsSummary() {
    return request<RewardsSummary>('/webapp/rewards/summary')
  },

  getRewardsClaimPayload(epochIndex: number) {
    return request<RewardsClaimPayload>(`/webapp/rewards/claim/${epochIndex}`)
  },

  // Discovery
  getNewPools(chain: string, limit: number) {
    return request<Pool[]>(`/webapp/discovery/new?chain=${chain}&limit=${limit}`)
  },

  getTrendingPools(chain: string, limit: number) {
    return request<Pool[]>(`/webapp/discovery/trending?chain=${chain}&limit=${limit}`)
  },

  getTokenSecurity(chain: string, address: string) {
    return request<TokenSecurity>(`/webapp/discovery/security?chain=${chain}&address=${address}`)
  },

  // Aggregated token safety — GoPlus + Honeypot.is (EVM) / RugCheck (Solana).
  getTokenSafety(chain: string, address: string) {
    const params = new URLSearchParams({ chain, address })
    return request<TokenSafetyReport>(`/terminal/token/safety?${params}`)
  },

  // Perps (HyperLiquid). api-ts wraps these in { markets } / { positions };
  // unwrap to the bare array the panels expect (else markets.find/map -> TypeError).
  getPerpsMarkets() {
    return request<{ markets: HLMarket[] }>('/v1/agent/perps/markets').then((r) => r.markets ?? [])
  },

  getPerpsPositions(walletAddress: string) {
    return request<{ positions: HLPosition[] }>(
      `/v1/agent/perps/positions?address=${walletAddress}`
    ).then((r) => r.positions ?? [])
  },

  // Predictions (Polymarket). Also wrapped in { markets }.
  getPredictionMarkets(search?: string) {
    const params = search ? `?search=${encodeURIComponent(search)}` : ''
    return request<{ markets: PredictionMarket[] }>(
      `/v1/agent/predict/markets${params}`
    ).then((r) => r.markets ?? [])
  },

  // === Terminal trading execution (Python /terminal/* routes, session-JWT auth) ===
  // These are the browser-callable write paths that reuse the same proven
  // perps_service + Polymarket client the Telegram bot trades through.

  getPerpsAccount() {
    return request<PerpsAccountStatus>('/terminal/perps/account')
  },

  connectPerps(apiKey: string, apiSecret: string) {
    return request<PerpsAccountStatus>('/terminal/perps/connect', {
      method: 'POST',
      body: JSON.stringify({ apiKey, apiSecret }),
    })
  },

  getTerminalPerpsPositions() {
    return request<{ positions: TerminalPerpsPosition[] }>(
      '/terminal/perps/positions'
    ).then((r) => r.positions ?? [])
  },

  executePerps(params: PerpsExecuteParams) {
    return request<PerpsExecuteResult>('/terminal/perps/execute', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  closePerps(positionId: number, percent = 100) {
    return request<{ ok: boolean; result?: { percent_closed?: number } }>('/terminal/perps/close', {
      method: 'POST',
      body: JSON.stringify({ positionId, percent }),
    })
  },

  setPerpsTpSl(params: PerpsTpSlParams) {
    return request<{ ok: boolean; warnings?: string[] }>('/terminal/perps/tpsl', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  getTerminalPerpsOrders() {
    return request<{ orders: TerminalPerpsOrder[] }>('/terminal/perps/orders').then(
      (r) => r.orders ?? []
    )
  },

  cancelPerpsOrder(market: string, orderId: string) {
    return request<{ ok: boolean }>('/terminal/perps/cancel', {
      method: 'POST',
      body: JSON.stringify({ market, orderId }),
    })
  },

  getPredictionPositions() {
    return request<{ positions: PredictionPositionRow[] }>(
      '/terminal/predict/positions'
    ).then((r) => r.positions ?? [])
  },

  placePredictionOrder(params: PredictOrderParams) {
    return request<PredictOrderResult>('/terminal/predict/order', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  redeemPrediction(positionId: number) {
    return request<PredictRedeemResult>('/terminal/predict/redeem', {
      method: 'POST',
      body: JSON.stringify({ positionId }),
    })
  },

  // Token Intel — deployer/holder/cluster analysis (Bubblemaps/Solscan-style).
  getTokenIntel(chain: string, tokenAddress: string) {
    return request<TokenIntel>(
      `/terminal/intel/${encodeURIComponent(chain)}/${encodeURIComponent(tokenAddress)}`
    )
  },

  getDevWatchList() {
    return request<DevWatchEntry[]>('/terminal/intel/devwatch')
  },

  addDevWatch(params: { deployer_address: string; chain: string; label?: string }) {
    return request<DevWatchEntry>('/terminal/intel/devwatch', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  removeDevWatch(watchId: number) {
    return request<void>(`/terminal/intel/devwatch/${watchId}`, {
      method: 'DELETE',
    })
  },

  getDevWatchHits(limit = 50) {
    return request<DevWatchHit[]>(`/terminal/intel/devwatch/hits?limit=${limit}`)
  },

  // Sniping — instant buys of new Solana launches, signed server-side.
  getSnipeConfig() {
    return request<SnipeConfig>('/terminal/snipe/config')
  },

  updateSnipeConfig(params: SnipeConfigUpdate) {
    return request<SnipeConfig>('/terminal/snipe/config', {
      method: 'PUT',
      body: JSON.stringify(params),
    })
  },

  getSnipeLaunches() {
    return request<{ detectorRunning: boolean; launches: SnipeLaunch[] }>(
      '/terminal/snipe/launches'
    )
  },

  // Both calls below wait on Solana RPC and Jupiter, so they get the full
  // gateway window (60s) instead of the default 20s.
  previewSnipe(params: SnipePreviewParams) {
    return request<SnipePreview>('/terminal/snipe/preview', {
      method: 'POST',
      body: JSON.stringify(params),
      signal: slowRequestSignal(),
    })
  },

  createSnipeOrder(params: {
    previewId: string
    idempotencyKey: string
    acknowledgedRisk: boolean
  }) {
    return request<SnipeOrder>('/terminal/snipe/orders', {
      method: 'POST',
      body: JSON.stringify(params),
      signal: slowRequestSignal(),
    })
  },

  getSnipeOrders() {
    return request<{ orders: SnipeOrder[] }>('/terminal/snipe/orders').then((r) => r.orders ?? [])
  },

  cancelSnipeOrder(orderId: number) {
    return request<SnipeOrder>(`/terminal/snipe/orders/${orderId}`, { method: 'DELETE' })
  },

  // Copy Trading — Terminal-aware routes accept the same browser session used
  // everywhere else in Terminal. Trader discovery/profile reads are public;
  // follow/copy state stays authenticated server-side.
  getTopTraders(timeframe?: string, limit?: number, query?: string) {
    const params = new URLSearchParams()
    if (timeframe) params.set('timeframe', timeframe)
    if (limit) params.set('limit', String(limit))
    if (query) params.set('q', query)
    const qs = params.toString()
    return request<TopTrader[]>(`/webapp/copy-trading/top-traders${qs ? `?${qs}` : ''}`)
  },

  getTraderFeed(limit = 50) {
    return request<TraderFeedItem[]>(`/webapp/copy-trading/feed?limit=${limit}`)
  },

  getTraderProfile(traderId: string) {
    return request<TraderProfile>(`/webapp/copy-trading/traders/${traderId}`)
  },

  followTrader(traderId: string, settings: FollowSettings) {
    return request<void>(`/webapp/copy-trading/follow/${traderId}`, {
      method: 'POST',
      body: JSON.stringify(settings),
    })
  },

  unfollowTrader(traderId: string) {
    return request<void>(`/webapp/copy-trading/unfollow/${traderId}`, { method: 'POST' })
  },

  pauseCopying(traderId: string) {
    return request<void>(`/webapp/copy-trading/follow/${traderId}/pause`, { method: 'POST' })
  },

  getCopyAccess() {
    return request<CopyAccess>('/webapp/copy-trading/access')
  },

  getFollowing() {
    return request<FollowedTrader[]>('/webapp/copy-trading/following')
  },

  getCopyTrades(limit?: number) {
    const params = limit ? `?limit=${limit}` : ''
    return request<CopyTrade[]>(`/webapp/copy-trading/trades${params}`)
  },

  updateFollowSettings(traderId: string, settings: FollowSettings) {
    return request<void>(`/webapp/copy-trading/follow/${traderId}/settings`, {
      method: 'PUT',
      body: JSON.stringify(settings),
    })
  },

  // Alerts
  getAlerts() {
    return request<Alert[]>('/webapp/alerts')
  },

  getAlertsConfig() {
    return request<AlertsConfig>('/webapp/alerts/config')
  },

  createAlert(params: CreateAlertParams) {
    return request<Alert>('/webapp/alerts', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  deleteAlert(alertId: string) {
    return request<void>(`/webapp/alerts/${alertId}`, { method: 'DELETE' })
  },

  // DCA
  getDCAOrders() {
    return request<DCAOrder[]>('/webapp/dca/orders')
  },

  getDCAConfig() {
    return request<DCAConfig>('/webapp/dca/config')
  },

  createDCAOrder(params: CreateDCAParams) {
    return request<DCAOrder>('/webapp/dca/orders', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  cancelDCAOrder(orderId: string) {
    return request<void>(`/webapp/dca/orders/${orderId}/cancel`, { method: 'POST' })
  },

  pauseDCAOrder(orderId: string) {
    return request<void>(`/webapp/dca/orders/${orderId}/pause`, { method: 'POST' })
  },

  resumeDCAOrder(orderId: string) {
    return request<DCAOrder>(`/webapp/dca/orders/${orderId}/resume`, { method: 'POST' })
  },

  // Limit Orders — real routes: GET/POST /webapp/me/limit-orders, DELETE /webapp/me/limit-orders/:id
  getLimitOrders() {
    return request<LimitOrder[]>('/webapp/me/limit-orders')
  },

  createLimitOrder(params: CreateLimitOrderParams) {
    return request<LimitOrder>('/webapp/me/limit-orders', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  cancelLimitOrder(orderId: string) {
    // Backend expects DELETE (not POST) to cancel
    return request<void>(`/webapp/me/limit-orders/${orderId}`, { method: 'DELETE' })
  },

  // Points / Gamification — real routes under /webapp/me/points/*
  getPoints() {
    // Real route: GET /webapp/me/points/stats
    return request<PointsProfile>('/webapp/me/points/stats')
  },

  checkin() {
    return request<CheckinResponse>('/webapp/me/points/checkin', { method: 'POST' })
  },

  getMilestones() {
    // No milestones endpoint exists in backend — returns history instead (closest available).
    // Panel falls back to empty array gracefully.
    return request<Milestone[]>('/webapp/me/points/history')
  },

  getRewardStore() {
    // Real route: GET /webapp/me/points/rewards (returns raw reward array, not wrapped)
    return request<Reward[]>('/webapp/me/points/rewards').then((rewards) => ({
      rewards,
      userXp: 0, // will be filled by getPoints()
    })) as Promise<RewardStoreResponse>
  },

  redeemReward(rewardId: string) {
    // Real route: POST /webapp/me/points/redeem/:rewardId (not /rewards/:id/redeem)
    return request<RedeemRewardResponse>(`/webapp/me/points/redeem/${rewardId}`, {
      method: 'POST',
    })
  },

  getPointsLeaderboard(timeframe?: string, limit?: number) {
    const params = new URLSearchParams()
    if (timeframe) params.set('timeframe', timeframe)
    if (limit) params.set('limit', String(limit))
    const qs = params.toString()
    return request<LeaderboardEntry[]>(`/webapp/me/points/leaderboard${qs ? `?${qs}` : ''}`)
  },

  // Lending — real routes: GET /v1/agent/lend/markets and /v1/agent/lend/market/:id
  // These endpoints are public (no agentBearerAuth) and callable from the browser.
  getLendingMarkets() {
    return request<{ markets: ApiLendMarket[] }>('/v1/agent/lend/markets').then((r) =>
      (r.markets ?? []).map(toLendingMarket),
    )
  },

  getLendingMarket(id: string) {
    return request<ApiLendMarket>(`/v1/agent/lend/market/${id}`).then(toLendingMarket)
  },

  // Wallet tracker
  getTrackedWallets() {
    return request<TrackedWallet[]>('/webapp/wallet-tracker/wallets')
  },

  addTrackedWallet(params: { address: string; label?: string; chain?: string }) {
    return request<TrackedWallet>('/webapp/wallet-tracker/wallets', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  },

  removeTrackedWallet(address: string) {
    return request<void>(`/webapp/wallet-tracker/wallets/${encodeURIComponent(address)}`, {
      method: 'DELETE',
    })
  },

  getWalletActivities() {
    return request<WalletActivity[]>('/webapp/wallet-tracker/activities')
  },

  // Tweet monitor
  getTrackedTwitterAccounts() {
    return request<TrackedTwitterAccount[]>('/webapp/tweets/accounts')
  },

  addTrackedTwitterAccount(handle: string) {
    return request<TrackedTwitterAccount>('/webapp/tweets/accounts', {
      method: 'POST',
      body: JSON.stringify({ handle }),
    })
  },

  removeTrackedTwitterAccount(handle: string) {
    return request<void>(`/webapp/tweets/accounts/${encodeURIComponent(handle)}`, {
      method: 'DELETE',
    })
  },

  getTweetFeed() {
    return request<TweetData[]>('/webapp/tweets/feed')
  },

  // Proprietary market-data store — coverage/status + candles + perp
  // funding/OI + prediction odds + lending rates. Distinct from the
  // HyperLiquid/Polymarket/Morpho-live routes above (getPerpsMarkets,
  // getPredictionMarkets, getLendingMarkets) — this reads our own capture
  // pipeline's warehouse, which can be empty pre-deploy.
  getMarketDataStatus() {
    return request<MarketDataStatus>('/webapp/data/status')
  },

  getMarketDataOhlcv(symbol: string, chain: string, timeframe: string, limit = 200) {
    const params = new URLSearchParams({ symbol, chain, timeframe, limit: String(limit) })
    return request<MarketDataOhlcvResponse>(`/webapp/data/ohlcv?${params}`)
  },

  getMarketDataPerpsMarkets(limit = 100) {
    return request<MarketDataPerpsMarketsResponse>(`/webapp/data/perps/markets?limit=${limit}`)
  },

  getMarketDataPerpsHistory(symbol: string, venue: string, limit = 200) {
    const params = new URLSearchParams({ symbol, venue, limit: String(limit) })
    return request<MarketDataPerpsHistoryResponse>(`/webapp/data/perps/history?${params}`)
  },

  getMarketDataPredictionMarkets(q = '', limit = 50) {
    const params = new URLSearchParams({ q, limit: String(limit) })
    return request<MarketDataPredictionsMarketsResponse>(`/webapp/data/predictions/markets?${params}`)
  },

  getMarketDataPredictionHistory(marketId: string, outcome: string, limit = 200) {
    const params = new URLSearchParams({ market_id: marketId, outcome, limit: String(limit) })
    return request<MarketDataPredictionsHistoryResponse>(`/webapp/data/predictions/history?${params}`)
  },

  getMarketDataLendMarkets(limit = 50) {
    return request<MarketDataLendMarketsResponse>(`/webapp/data/lend/markets?limit=${limit}`)
  },

  // Agent / Copilot
  copilotCommand(text: string) {
    return request<CopilotResponse>('/webapp/copilot', {
      method: 'POST',
      body: JSON.stringify({ text }),
    })
  },
}
