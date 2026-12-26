/**
 * 人民币折算前端纯函数与类型：KPI 汇总、货币格式化、汇率说明标签。
 * 注意：手数与胜率不因汇率变化；点位绝不参与换算。
 */

export type DisplayCurrency = 'USD' | 'CNY'
export type CurrencyMode = 'latest' | 'daily' | 'fixed'

export interface CurrencySettings {
  display_currency: DisplayCurrency
  dual_currency_enabled: boolean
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
  usd_amount: number | null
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

export interface CurrencyAmountAggregates {
  overview: CurrencyOverviewMetrics
  symbols: CurrencySymbolStat[]
  daily_series: CurrencySeriesItem[]
  day_summaries: Record<string, CurrencyDaySummary>
}

export interface CurrencyOverviewResponse {
  settings: CurrencySettings
  rate_info: CurrencyRateInfo
  overview: CurrencyOverviewMetrics
  symbols: CurrencySymbolStat[]
  daily_series: CurrencySeriesItem[]
  day_summaries: Record<string, CurrencyDaySummary>
  /** 同一批交易、同一分组的原始 USD 汇总（供双币模式与 USD 主币直接使用）。 */
  usd: CurrencyAmountAggregates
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

export const DISPLAY_CURRENCY_CACHE_KEY = 'trading-journal:display-currency'
export const DUAL_CURRENCY_CACHE_KEY = 'trading-journal:dual-currency'

// ---------- 汇率对账日历（设置页使用） ----------

export interface ReconcileCalendarCell {
  key: string
  day: number
  inMonth: boolean
  isToday: boolean
  item?: DailyReconcileItem
  cnyFull: string
  cnyCompact: string
  usdText: string
  usdLine: string
  usdCompact: string
  rateText: string
  countText: string
  tooltip: string
}

export interface ReconcileMonthSummary {
  days: number
  trades: number
  usdNet: number
  cnyNet: number
  avgRate: number
  minRate: number
  maxRate: number
}

export function localMonthKey(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function localDateKeyText(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function shiftReconcileMonth(month: string, delta: number): string {
  const [year, m] = month.split('-').map(Number)
  const date = new Date(Date.UTC(year, m - 1 + delta, 1))
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

/** 精确两位小数、不带千分位（便于在日历格内对齐）：+¥444.56 / -¥272.00。 */
export function formatReconcileCnyPlain(value: number): string {
  const n = Number(value || 0)
  return `${n >= 0 ? '+' : '-'}¥${Math.abs(n).toFixed(2)}`
}

/** 窄屏格子专用紧凑人民币金额：+¥445；超过 1 万用万缩写保证任何金额都不溢出格子。 */
export function formatReconcileCnyCompact(value: number): string {
  const n = Number(value || 0)
  const sign = n >= 0 ? '+' : '-'
  const abs = Math.abs(n)
  if (abs >= 100000) return `${sign}¥${(abs / 10000).toFixed(0)}万`
  if (abs >= 10000) return `${sign}¥${(abs / 10000).toFixed(1)}万`
  return `${sign}¥${Math.round(abs)}`
}

export function buildReconcileCalendarCells(
  month: string,
  rows: DailyReconcileItem[],
  todayKey: string = localDateKeyText()
): ReconcileCalendarCell[] {
  const [year, m] = month.split('-').map(Number)
  const firstDowMonday0 = (new Date(Date.UTC(year, m - 1, 1)).getUTCDay() + 6) % 7
  const daysInMonth = new Date(Date.UTC(year, m, 0)).getUTCDate()
  const cellCount = Math.ceil((firstDowMonday0 + daysInMonth) / 7) * 7
  const byDate = new Map(rows.map((row) => [row.date, row]))

  return Array.from({ length: cellCount }, (_, index) => {
    const dayIndex = index - firstDowMonday0 + 1
    const date = new Date(Date.UTC(year, m - 1, dayIndex))
    const key = date.toISOString().slice(0, 10)
    const day = date.getUTCDate()
    const inMonth = date.getUTCMonth() === m - 1
    const item = inMonth ? byDate.get(key) : undefined
    if (!item) {
      return {
        key,
        day,
        inMonth,
        isToday: key === todayKey,
        cnyFull: '',
        cnyCompact: '',
        usdText: '',
        usdLine: '',
        usdCompact: '',
        rateText: '',
        countText: '',
        tooltip: `${key} · 无已出结果交易`
      }
    }
    const usdText = `${item.usd_net >= 0 ? '+' : ''}${Number(item.usd_net).toFixed(2)}`
    const cnyFull = formatReconcileCnyPlain(item.cny_net)
    const rateText = Number(item.rate_avg || 0) > 0 ? Number(item.rate_avg).toFixed(4) : '—'
    return {
      key,
      day,
      inMonth,
      isToday: key === todayKey,
      item,
      cnyFull,
      cnyCompact: formatReconcileCnyCompact(item.cny_net),
      usdText,
      usdLine: `USD ${usdText}`,
      usdCompact: formatSymbolCompact(item.usd_net, '$'),
      rateText,
      countText: `${item.trade_count}笔`,
      tooltip: `${key} · ${item.trade_count} 笔 · USD ${usdText} · CNY ${cnyFull}`
    }
  })
}

export function summarizeReconcileMonth(month: string, rows: DailyReconcileItem[]): ReconcileMonthSummary {
  const selected = rows.filter((row) => row.date.slice(0, 7) === month)
  let usdCents = 0
  let cnyCents = 0
  let trades = 0
  let minRate = Infinity
  let maxRate = 0
  for (const row of selected) {
    usdCents += Math.round(Number(row.usd_net || 0) * 100)
    cnyCents += Math.round(Number(row.cny_net || 0) * 100)
    trades += Number(row.trade_count || 0)
    const r = Number(row.rate_avg || 0)
    if (r > 0) {
      if (r < minRate) minRate = r
      if (r > maxRate) maxRate = r
    }
  }
  const usdNet = usdCents / 100
  const cnyNet = cnyCents / 100
  const rates = selected.map((r) => Number(r.rate_avg || 0)).filter((r) => r > 0)
  const avgRate = usdNet !== 0 ? cnyNet / usdNet : rates.length ? rates.reduce((s, r) => s + r, 0) / rates.length : 0
  return {
    days: selected.length,
    trades,
    usdNet,
    cnyNet,
    avgRate: Math.round(avgRate * 10000) / 10000,
    minRate: Number.isFinite(minRate) ? minRate : 0,
    maxRate
  }
}

/** 带货币符号的精确金额（格子/小胶囊使用，不带千分位以便等宽对齐）：+¥444.56 / +$66.50 / -$18.26。 */
export function formatSignedSymbol(value: number | null | undefined, symbol: string): string {
  const n = Number(value || 0)
  if (!Number.isFinite(n)) return '—'
  return `${n >= 0 ? '+' : '-'}${symbol}${Math.abs(n).toFixed(2)}`
}

/** 带货币符号的紧凑金额（窄屏双行格使用）：+$67 / +¥445；≥1 万用万缩写。 */
export function formatSymbolCompact(value: number | null | undefined, symbol: string): string {
  const n = Number(value || 0)
  if (!Number.isFinite(n)) return '—'
  const sign = n >= 0 ? '+' : '-'
  const abs = Math.abs(n)
  if (abs >= 100000) return `${sign}${symbol}${(abs / 10000).toFixed(0)}万`
  if (abs >= 10000) return `${sign}${symbol}${(abs / 10000).toFixed(1)}万`
  return `${sign}${symbol}${Math.round(abs)}`
}

/** 双币附注胶囊/小字：≈ +¥3,083.69 或 ≈ +$461.31（带千分位，便于阅读）。 */
export function formatDualCurrencyRef(value: number | null | undefined, currency: DisplayCurrency): string {
  const n = Number(value || 0)
  if (!Number.isFinite(n)) return '—'
  const symbol = currency === 'CNY' ? '¥' : '$'
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `≈ ${n >= 0 ? '+' : '-'}${symbol}${abs}`
}

/**
 * 数据看板日历格金额：7 字符以内保留两位小数（如 +444.56、-122.09）；
 * 更长金额在格子内显示四舍五入整数，精确值放在 dayHint 与当日弹窗，杜绝顶出卡片。
 */
export function formatDashboardCalendarAmount(value: number | null | undefined): string {
  const n = Number(value || 0)
  const full = `${n >= 0 ? '+' : ''}${n.toFixed(2)}`
  if (full.length <= 7) return full
  if (Math.abs(n) < 100000) return `${n >= 0 ? '+' : ''}${Math.round(n)}`
  return `${n >= 0 ? '+' : ''}${(n / 1000).toFixed(0)}k`
}
