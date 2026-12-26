/**
 * 人民币折算前端纯函数与类型：KPI 汇总、货币格式化、汇率说明标签。
 * 注意：手数与胜率不因汇率变化；点位绝不参与换算。
 */

export type DisplayCurrency = 'USD' | 'CNY'
export type CurrencyMode = 'latest' | 'daily' | 'fixed'

export interface CurrencySettings {
  display_currency: DisplayCurrency
  mode: CurrencyMode
  fixed_rate: number | null
}

export interface CurrencyRateInfo {
  mode: CurrencyMode
  effective_rate: number
  source: string
  source_label: string
  rate_date: string | null
  fetched_at: string | null
  cached_days: number
  warning: string | null
}

export interface DailyReconcileItem {
  date: string
  trade_count: number
  usd_net: number
  cny_net: number
  rate_avg: number
  mixed: boolean
  wins: number
  losses: number
}

export interface CurrencyOverviewMetrics {
  total: number
  wins: number
  losses: number
  breakevens: number
  avg_rr: number | null
  total_lots: number
  rr_count: number
  total_return: number
  expectancy: number
  gross_profit: number
  gross_loss: number
  best_trade: number
  worst_trade: number
  avg_win: number
  avg_loss: number
}

export interface CurrencySymbolStat {
  symbol: string
  trades: number
  wins: number
  total_return: number
  avg_rr: number | null
}

export interface CurrencySeriesItem {
  period: string
  trades: number
  wins: number
  losses: number
  total_return: number
}

export interface CurrencyDaySummary {
  total: number
  wins: number
  losses: number
  breakevens: number
  total_return: number
  total_lots: number
  expectancy: number
  avg_win: number
  avg_loss: number
  best_trade: number
  worst_trade: number
  avg_rr: number | null
}

export interface CurrencyDayTrade {
  id: number
  symbol: string
  direction: string
  lots: number
  entry_time: string
  return_amount: number | null
  risk_reward_ratio: number | null
  effective_rr: number | null
  result: string | null
  timeframe: string | null
  exit_type: string | null
}

export interface CurrencyConvertedTrade extends Omit<CurrencyDayTrade, 'return_amount'> {
  return_amount: number
  usd_amount: number
  rate_used: number
  rate_date: string | null
  trade_type: string | null
  market_cycle: string | null
  patterns: string | null
}

export interface CurrencyOverviewResponse {
  settings: CurrencySettings
  rate_info: CurrencyRateInfo
  overview: CurrencyOverviewMetrics
  symbols: CurrencySymbolStat[]
  daily_series: CurrencySeriesItem[]
  day_summaries: Record<string, CurrencyDaySummary>
  day_trades: CurrencyDayTrade[]
  trades: CurrencyConvertedTrade[]
  daily_reconcile: DailyReconcileItem[]
}

/** 海报右上角汇率口径说明（仅人民币报告使用）。 */
export function currencyRateSummaryLabel(rateInfo?: CurrencyRateInfo | null): string | undefined {
  if (!rateInfo) return undefined
  const rate = Number(rateInfo.effective_rate || 0)
  if (rateInfo.mode === 'fixed') {
    return rate > 0 ? `固定汇率 1 USD = ${rate.toFixed(4)} CNY` : '固定汇率折算'
  }
  if (rateInfo.mode === 'daily') {
    return '汇率口径：按平仓日历史汇率折算'
  }
  return rate > 0 ? `参考汇率 1 USD ≈ ${rate.toFixed(4)} CNY` : '最新汇率折算'
}

export interface CnyTradeInput {
  id: number
  symbol: string
  direction: string
  lots: number
  entry_time: string
  return_amount: number
  usd_amount: number
  rate_used: number
  rate_date: string | null
  result: string | null
}

export interface CurrencyKpis {
  count: number
  wins: number
  losses: number
  breakevens: number
  winRate: number
  netCny: number
  netUsd: number
  profitFactor: number | null
  payoff: number | null
  expectancyCny: number
  expectancyUsd: number
  avgWinCny: number
  avgLossCny: number
  avgWinUsd: number
  avgLossUsd: number
  totalLots: number
  bestCny: number
  worstCny: number
  bestUsd: number
  worstUsd: number
}

const round2 = (v: number) => Math.round(v * 100) / 100

export function computeCurrencyKpis(trades: CnyTradeInput[]): CurrencyKpis {
  let wins = 0
  let losses = 0
  let breakevens = 0
  let netCny = 0
  let netUsd = 0
  let grossProfitCny = 0
  let grossLossCny = 0
  let grossProfitUsd = 0
  let grossLossUsd = 0
  let totalLots = 0
  let bestCny = 0
  let worstCny = 0
  let bestUsd = 0
  let worstUsd = 0

  trades.forEach((t, index) => {
    const cny = Number(t.return_amount || 0)
    const usd = Number(t.usd_amount || 0)
    netCny += cny
    netUsd += usd
    totalLots += Number(t.lots || 0)
    if (index === 0 || cny > bestCny) bestCny = cny
    if (index === 0 || cny < worstCny) worstCny = cny
    if (index === 0 || usd > bestUsd) bestUsd = usd
    if (index === 0 || usd < worstUsd) worstUsd = usd
    if (cny > 0) {
      wins += 1
      grossProfitCny += cny
    } else if (cny < 0) {
      losses += 1
      grossLossCny += Math.abs(cny)
    } else {
      breakevens += 1
    }
    if (usd > 0) grossProfitUsd += usd
    else if (usd < 0) grossLossUsd += Math.abs(usd)
  })

  const count = trades.length
  return {
    count,
    wins,
    losses,
    breakevens,
    winRate: count ? (wins / count) * 100 : 0,
    netCny: round2(netCny),
    netUsd: round2(netUsd),
    profitFactor: grossLossCny > 0 ? round2(grossProfitCny / grossLossCny) : null,
    payoff: losses > 0 && wins > 0 && grossLossUsd > 0 ? round2(grossProfitUsd / wins / (grossLossUsd / losses)) : null,
    expectancyCny: count ? round2(netCny / count) : 0,
    expectancyUsd: count ? round2(netUsd / count) : 0,
    avgWinCny: wins ? round2(grossProfitCny / wins) : 0,
    avgLossCny: losses ? round2(grossLossCny / losses) : 0,
    avgWinUsd: wins ? round2(grossProfitUsd / wins) : 0,
    avgLossUsd: losses ? round2(grossLossUsd / losses) : 0,
    totalLots: round2(totalLots),
    bestCny: round2(bestCny),
    worstCny: round2(worstCny),
    bestUsd: round2(bestUsd),
    worstUsd: round2(worstUsd)
  }
}

/** 人民币大数字格式：+¥1,234.56 / -¥50.00（千元分隔）。 */
export function formatCny(value: number | null | undefined, digits = 2): string {
  const n = Number(value || 0)
  if (!Number.isFinite(n)) return '—'
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  return `${n >= 0 ? '+' : '-'}¥${abs}`
}

/** USD 对照小字格式：≈ +461.31 USD。 */
export function formatUsdRef(value: number | null | undefined): string {
  const n = Number(value || 0)
  if (!Number.isFinite(n)) return '—'
  return `≈ ${n >= 0 ? '+' : ''}${n.toFixed(2)} USD`
}

export interface CnySymbolRow {
  symbol: string
  count: number
  wins: number
  winRate: number
  netCny: number
  netUsd: number
  lots: number
}

export function computeCnySymbolRows(trades: CnyTradeInput[], limit = 8): CnySymbolRow[] {
  const map = new Map<string, CnySymbolRow>()
  for (const t of trades) {
    const item = map.get(t.symbol) || {
      symbol: t.symbol,
      count: 0,
      wins: 0,
      winRate: 0,
      netCny: 0,
      netUsd: 0,
      lots: 0
    }
    item.count += 1
    item.lots += Number(t.lots || 0)
    if (Number(t.return_amount) > 0) item.wins += 1
    item.netCny += Number(t.return_amount || 0)
    item.netUsd += Number(t.usd_amount || 0)
    map.set(t.symbol, item)
  }
  return [...map.values()]
    .map((row) => ({
      ...row,
      winRate: row.count ? (row.wins / row.count) * 100 : 0,
      netCny: round2(row.netCny),
      netUsd: round2(row.netUsd),
      lots: round2(row.lots)
    }))
    .sort((a, b) => b.netCny - a.netCny || b.count - a.count)
    .slice(0, limit)
}
