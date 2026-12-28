import { resolveBeijingTimes, resolveWallClockTimes, wallClockToEpochSeconds } from './market-time'
import { buildQuantifiedRulePool, enrichCritiqueComment, marketForAi, normalizeCheckStatus } from './discipline-rules'
import { beautifyHoldDurationInText, computeHoldSeconds, formatHoldDuration } from './hold-duration'

export { beautifyHoldDurationInText, computeHoldSeconds, formatHoldDuration } from './hold-duration'
/** 交易纪律复盘：确定性特征计算、AI 输出校验/降级、Markdown 笔记生成。纯函数，便于测试。 */

export interface ReviewTrade {
  id: number
  symbol: string
  direction: string
  entry_time: string
  exit_time: string | null
  entry_price: number | null
  exit_price: number | null
  lots: number | null
  return_amount: number | null
  risk_reward_ratio: number | null
  result: string | null
  timeframe: string | null
  trade_type: string | null
  patterns: string | null
  exit_type: string | null
  review: string | null
  mistake_tags?: string | null
}

export interface KlineBarLike {
  time: string
  open: number
  high: number
  low: number
  close: number
}

export interface ReviewProblem {
  title: string
  severity: 'high' | 'medium' | 'low'
  trade_ids: number[]
  detail: string
  fix: string
}

export interface ReviewTradeItem {
  trade_id: number
  verdict: 'good' | 'mixed' | 'mistake' | 'unclear'
  issues: string[]
  comment: string
}

export type RuleCheckStatus = 'kept' | 'broken' | 'partial' | 'unknown'

export interface RuleCheckItem {
  rule: string
  status: RuleCheckStatus
  trade_ids: number[]
  note: string
}

export interface DisciplineReview {
  summary: string
  verdict: '合规' | '一般' | '较差' | '无法判断' | string
  problems: ReviewProblem[]
  trades: ReviewTradeItem[]
  tomorrow_rules: string[]
  cooling_line: string
  rule_checks?: RuleCheckItem[]
  rule_check_source_date?: string
  /** AI 未完成时的错误原因（规则兜底行写入，供前端明确提示而非伪装成 AI 评级）。 */
  ai_error?: string | null
  /** 仅单笔立即分析生成的占位记录，不是整日评级。 */
  partial_day?: boolean
  /** 日评中因单个批次失败而用本地规则补全的逐笔条数（其余仍为 AI 生成）。 */
  partial_fallback_count?: number
  /** 逐笔判定分布计数，便于前端展示日评级依据。 */
  verdict_counts?: { good: number; mixed: number; mistake: number; unclear: number }
}

export interface TradeMarketContext {
  entry_vs_bar_pct: number | null
  range_position_pct: number | null
  mfe_pct_60m: number | null
  mae_pct_60m: number | null
  hold_seconds: number | null
  mfe_pct_hold: number | null
  mae_pct_hold: number | null
  hold_window_complete?: boolean | null
  ema20_m15: number | null
  ema60_m15: number | null
  trend_at_entry: string
  prior_day_change_pct: number | null
  direction_alignment: string
}

export interface DailySummary {
  total: number
  closed: number
  pending: number
  wins: number
  losses: number
  flats: number
  net: number
  gross_profit: number
  gross_loss: number
  win_rate: number
  avg_win: number
  avg_loss: number
  payoff: number | null
  total_lots: number
  max_win_streak: number
  max_loss_streak: number
  max_trades_10m: number
  max_trades_60m: number
  same_direction_cluster: number
  after_loss_lot_increase: number
  avg_hold_seconds: number | null
  min_hold_seconds: number | null
  quick_exits: number
  rapid_reentries: number
  /** 持仓 ≤30 秒且亏损平仓的冲动秒平笔数（区别于正常超短止盈/止损）。 */
  impulsive_exits?: number
}

export interface DayKlineSummary {
  date: string
  open: number
  high: number
  low: number
  close: number
  change_pct: number
  bars: number
}

export interface SymbolKlineContext {
  symbol: string
  provider: string
  source_symbol: string
  warning?: string
  days: DayKlineSummary[]
  indicators?: { ema20_m15: number | null; ema60_m15: number | null }
}

const round = (value: number, digits = 2) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** 解析北京时间文本为秒级时间戳（UTC 分量构造，仅用于同一批数据内部比较）。 */
function timeSeconds(text: string | null | undefined): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(text || ''))
  if (!match) return null
  const [, year, month, day, hour = '0', minute = '0', second = '0'] = match
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) / 1000
}

/** 优先使用原始字段，缺失时从 review「原始墙钟 A→B」补齐秒级开平仓时间，统一在同一墙钟时间轴比较。 */
function effectiveWallSeconds(trade: { entry_time: string; exit_time?: string | null; review?: string | null }): {
  entry: number | null
  exit: number | null
} {
  const wall = resolveWallClockTimes(trade)
  const entry = wall.entryWallClock ? wallClockToEpochSeconds(wall.entryWallClock) : timeSeconds(trade.entry_time)
  const exit = wall.exitWallClock ? wallClockToEpochSeconds(wall.exitWallClock) : timeSeconds(trade.exit_time ?? null)
  return { entry, exit }
}

function tradeHoldSeconds(trade: ReviewTrade): number | null {
  return computeHoldSeconds(trade)
}

function displayClock(text: string | null | undefined): string {
  const value = String(text || '')
  const space = value.indexOf(' ')
  return space >= 0 ? value.slice(space + 1) : value
}

function dayTextFromTime(text: string): string {
  return String(text || '').slice(0, 10)
}

function groupBarsByDay(bars: KlineBarLike[]): Map<string, KlineBarLike[]> {
  const days = new Map<string, KlineBarLike[]>()
  for (const bar of bars) {
    const day = bar.time.slice(0, 10)
    const list = days.get(day) || []
    list.push(bar)
    days.set(day, list)
  }
  for (const list of days.values()) list.sort((left, right) => left.time.localeCompare(right.time))
  return days
}

export function summarizeDay(bars: KlineBarLike[], date: string): DayKlineSummary | null {
  if (!bars.length) return null
  const ordered = [...bars].sort((left, right) => left.time.localeCompare(right.time))
  return {
    date,
    open: ordered[0].open,
    high: Math.max(...ordered.map((bar) => bar.high)),
    low: Math.min(...ordered.map((bar) => bar.low)),
    close: ordered[ordered.length - 1].close,
    change_pct: round(((ordered[ordered.length - 1].close - ordered[0].open) / ordered[0].open) * 100),
    bars: ordered.length
  }
}

function resampleMinutes(bars: KlineBarLike[], minutes: number): KlineBarLike[] {
  const buckets = new Map<string, KlineBarLike>()
  for (const bar of bars) {
    const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/.exec(bar.time)
    if (!match) continue
    const minute = Math.floor(Number(match[3]) / minutes) * minutes
    const bucketTime = `${match[1]} ${match[2]}:${String(minute).padStart(2, '0')}`
    const current = buckets.get(bucketTime)
    if (!current) {
      buckets.set(bucketTime, { time: bucketTime, open: bar.open, high: bar.high, low: bar.low, close: bar.close })
    } else {
      current.high = Math.max(current.high, bar.high)
      current.low = Math.min(current.low, bar.low)
      current.close = bar.close
    }
  }
  return [...buckets.values()].sort((left, right) => left.time.localeCompare(right.time))
}

function emaSeries(values: number[], period: number): number[] {
  if (!values.length) return []
  const k = 2 / (period + 1)
  const result: number[] = []
  let ema = values[0]
  for (let index = 0; index < values.length; index += 1) {
    ema = index === 0 ? values[0] : values[index] * k + ema * (1 - k)
    result.push(ema)
  }
  return result
}

export function buildSummary(trades: ReviewTrade[]): DailySummary {
  let wins = 0
  let losses = 0
  let flats = 0
  let closed = 0
  let net = 0
  let grossProfit = 0
  let grossLoss = 0
  let maxWinStreak = 0
  let maxLossStreak = 0
  let winStreak = 0
  let lossStreak = 0
  let afterLossLotIncrease = 0
  let previousAmount: number | null = null
  let previousLots: number | null = null
  const times: number[] = []
  const holdSamples: number[] = []
  let quickExits = 0
  let impulsiveExits = 0

  for (const trade of trades) {
    const at = effectiveWallSeconds(trade).entry
    if (at !== null) times.push(at)
    const hold = tradeHoldSeconds(trade)
    if (hold !== null) {
      holdSamples.push(hold)
      if (hold <= 60) quickExits += 1
      if (hold <= 30 && Number(trade.return_amount ?? 0) < 0) impulsiveExits += 1
    }
    const amount = trade.return_amount
    const lots = Number(trade.lots || 0)
    if (amount !== null && amount !== undefined && Number.isFinite(Number(amount))) {
      closed += 1
      const value = Number(amount)
      net += value
      if (value > 0) {
        wins += 1
        grossProfit += value
        winStreak += 1
        lossStreak = 0
        maxWinStreak = Math.max(maxWinStreak, winStreak)
      } else if (value < 0) {
        losses += 1
        grossLoss += Math.abs(value)
        lossStreak += 1
        winStreak = 0
        maxLossStreak = Math.max(maxLossStreak, lossStreak)
      } else {
        flats += 1
        winStreak = 0
        lossStreak = 0
      }
      if (previousAmount !== null && previousAmount < 0 && lots > (previousLots || 0) * 1.05) {
        afterLossLotIncrease += 1
      }
      previousAmount = value
      previousLots = lots
    }
  }

  times.sort((left, right) => left - right)
  let maxTrades10m = 0
  let maxTrades60m = 0
  let left = 0
  for (let right = 0; right < times.length; right += 1) {
    while (times[right] - times[left] > 10 * 60) left += 1
    maxTrades10m = Math.max(maxTrades10m, right - left + 1)
  }
  left = 0
  for (let right = 0; right < times.length; right += 1) {
    while (times[right] - times[left] > 60 * 60) left += 1
    maxTrades60m = Math.max(maxTrades60m, right - left + 1)
  }

  let maxCluster = 0
  for (const trade of trades) {
    const base = effectiveWallSeconds(trade).entry
    if (base === null) continue
    let count = 0
    for (const other of trades) {
      if (normalizeDirection(other.direction) !== normalizeDirection(trade.direction)) continue
      const at = timeSeconds(other.entry_time)
      if (at !== null && at >= base && at - base <= 15 * 60) count += 1
    }
    maxCluster = Math.max(maxCluster, count)
  }

  const orderedByEntry = trades
    .map((trade) => ({ trade, at: effectiveWallSeconds(trade).entry ?? Number.POSITIVE_INFINITY }))
    .sort((left, right) => left.at - right.at || left.trade.id - right.trade.id)
  let rapidReentries = 0
  for (let index = 1; index < orderedByEntry.length; index += 1) {
    const previous = orderedByEntry[index - 1].trade
    const currentAt = orderedByEntry[index].at
    const previousExit = effectiveWallSeconds(previous).exit
    if (
      previousExit !== null &&
      Number.isFinite(currentAt) &&
      currentAt >= previousExit &&
      currentAt - previousExit <= 60
    ) {
      rapidReentries += 1
    }
  }
  const avgHold = holdSamples.length
    ? Math.round(holdSamples.reduce((sum, value) => sum + value, 0) / holdSamples.length)
    : null
  const minHold = holdSamples.length ? Math.min(...holdSamples) : null

  const totalLots = trades.reduce((sum, trade) => sum + Number(trade.lots || 0), 0)
  return {
    total: trades.length,
    closed,
    pending: trades.length - closed,
    wins,
    losses,
    flats,
    net: round(net),
    gross_profit: round(grossProfit),
    gross_loss: round(grossLoss),
    win_rate: closed ? round((wins / closed) * 100, 1) : 0,
    avg_win: wins ? round(grossProfit / wins) : 0,
    avg_loss: losses ? round(grossLoss / losses) : 0,
    payoff: losses && grossLoss > 0 ? round(grossProfit / grossLoss) : null,
    total_lots: round(totalLots),
    max_win_streak: maxWinStreak,
    max_loss_streak: maxLossStreak,
    max_trades_10m: maxTrades10m,
    max_trades_60m: maxTrades60m,
    same_direction_cluster: maxCluster,
    after_loss_lot_increase: afterLossLotIncrease,
    avg_hold_seconds: avgHold,
    min_hold_seconds: minHold,
    quick_exits: quickExits,
    rapid_reentries: rapidReentries,
    impulsive_exits: impulsiveExits
  }
}

function normalizeDirection(value: string): string {
  const text = String(value || '')
  return text.includes('空') ? '空' : text.includes('多') ? '多' : text
}

export function buildTradeMarketContext(
  trade: ReviewTrade,
  bars: KlineBarLike[],
  options?: { alignMt5?: boolean }
): TradeMarketContext {
  const empty: TradeMarketContext = {
    entry_vs_bar_pct: null,
    range_position_pct: null,
    mfe_pct_60m: null,
    mae_pct_60m: null,
    hold_seconds: null,
    mfe_pct_hold: null,
    mae_pct_hold: null,
    hold_window_complete: null,
    ema20_m15: null,
    ema60_m15: null,
    trend_at_entry: '无 K 线数据',
    prior_day_change_pct: null,
    direction_alignment: '未知'
  }
  if (!bars.length) return empty
  const alignMt5 = options?.alignMt5 === true
  const aligned = alignMt5 ? resolveBeijingTimes(trade, 'mt5_auto') : null
  const entryRefText = aligned?.entryBeijing || trade.entry_time
  const exitRefText = aligned ? aligned.exitBeijing : trade.exit_time
  const day = String(entryRefText || '').slice(0, 10)
  const dayMap = groupBarsByDay(bars)
  const todayBars = dayMap.get(day) || []
  if (!todayBars.length) return empty
  const sortedBars = [...bars].sort((left, right) => left.time.localeCompare(right.time))
  const entryMinute = timeSeconds(entryRefText)
  const price =
    Number.isFinite(Number(trade.entry_price)) && trade.entry_price !== null ? Number(trade.entry_price) : null

  let atEntry: KlineBarLike | undefined
  for (const bar of sortedBars) {
    const minute = timeSeconds(bar.time)
    if (minute !== null && entryMinute !== null && minute <= entryMinute) atEntry = bar
  }
  // 区间位置只用「开仓时刻之前（含开仓当根）」近 4 小时已走出的 K 线，绝不使用开仓后/平仓后的行情（消除未来函数）。
  const preEntryBars = sortedBars.filter((bar) => {
    const minute = timeSeconds(bar.time)
    return minute !== null && entryMinute !== null && minute >= entryMinute - 4 * 3600 && minute <= entryMinute
  })
  const posBars =
    preEntryBars.length >= 3
      ? preEntryBars
      : sortedBars.filter((bar) => {
          const minute = timeSeconds(bar.time)
          return minute !== null && entryMinute !== null && minute <= entryMinute && String(bar.time).startsWith(day)
        })
  const rangeHigh = posBars.length ? Math.max(...posBars.map((bar) => bar.high)) : 0
  const rangeLow = posBars.length ? Math.min(...posBars.map((bar) => bar.low)) : 0
  // 优先用入场时对应的 1 分钟收盘价作百分比基准，保证 ETF 代理品种与平台指数点位不同也不影响百分比空间。
  const refPrice = atEntry?.close ?? price

  let mfe: number | null = null
  let mae: number | null = null
  let mfeHold: number | null = null
  let maeHold: number | null = null
  const holdSeconds = tradeHoldSeconds(trade)
  const exitSeconds = timeSeconds(exitRefText)
  let holdWindowComplete: boolean | null = null
  const rangePct = (source: KlineBarLike[]): { mfe: number | null; mae: number | null } => {
    if (refPrice === null || !source.length) return { mfe: null, mae: null }
    const high = Math.max(...source.map((bar) => bar.high))
    const low = Math.min(...source.map((bar) => bar.low))
    const isShort = normalizeDirection(trade.direction) === '空'
    const favorable = isShort ? refPrice - low : high - refPrice
    const adverse = isShort ? high - refPrice : refPrice - low
    return {
      mfe: round((Math.max(0, favorable) / refPrice) * 100, 2),
      mae: round((Math.max(0, adverse) / refPrice) * 100, 2)
    }
  }
  if (refPrice !== null && entryMinute !== null) {
    // 从入场所在的 K 线开始往后取 60 分钟，支持跨日（如 23:50 开仓到次日 00:50）。
    const entryBarIndex = atEntry ? sortedBars.indexOf(atEntry) : -1
    const windowBars =
      entryBarIndex >= 0
        ? sortedBars.slice(entryBarIndex).filter((bar) => {
            const minute = timeSeconds(bar.time)
            const windowEnd =
              exitSeconds !== null && exitSeconds >= entryMinute
                ? Math.min(entryMinute + 60 * 60, exitSeconds)
                : entryMinute + 60 * 60
            return minute !== null && minute <= windowEnd
          })
        : sortedBars.filter((bar) => {
            const minute = timeSeconds(bar.time)
            return minute !== null && minute >= entryMinute && minute <= entryMinute + 60 * 60
          })
    if (windowBars.length) {
      const range = rangePct(windowBars)
      mfe = range.mfe
      mae = range.mae
    }
    if (exitSeconds !== null && exitSeconds >= entryMinute) {
      const holdBars = sortedBars.filter((bar) => {
        const minute = timeSeconds(bar.time)
        return minute !== null && minute >= entryMinute && minute <= exitSeconds
      })
      if (holdBars.length) {
        const range = rangePct(holdBars)
        mfeHold = range.mfe
        maeHold = range.mae
        const firstMinute = timeSeconds(holdBars[0].time)
        const lastMinute = timeSeconds(holdBars[holdBars.length - 1].time)
        holdWindowComplete =
          firstMinute !== null &&
          lastMinute !== null &&
          Math.abs(firstMinute - entryMinute) <= 120 &&
          exitSeconds - lastMinute <= 120
      }
    }
  }

  // 使用当天及前两天的 M15 K 线计算 EMA20/60；只看入场前已完成的 K 线。
  const allBars = [...bars].sort((left, right) => left.time.localeCompare(right.time))
  const m15 = resampleMinutes(allBars, 15)
  const ema20 = emaSeries(
    m15.map((bar) => bar.close),
    20
  )
  const ema60 = emaSeries(
    m15.map((bar) => bar.close),
    60
  )
  let lastBefore = -1
  for (let index = 0; index < m15.length; index += 1) {
    // M15 桶时间 + 15 分钟必须早于等于入场时间。
    const at = timeSeconds(m15[index].time)
    if (at !== null && entryMinute !== null && at + 15 * 60 <= entryMinute) lastBefore = index
  }
  const ema20Value = lastBefore >= 0 ? ema20[lastBefore] : null
  const ema60Value = lastBefore >= 0 ? ema60[lastBefore] : null
  let trend = 'K 线不足，无法判断'
  if (refPrice !== null && ema20Value !== null && ema60Value !== null) {
    if (refPrice > ema20Value && ema20Value > ema60Value) trend = '价格在 M15 EMA20/60 上方（偏多排列）'
    else if (refPrice < ema20Value && ema20Value < ema60Value) trend = '价格在 M15 EMA20/60 下方（偏空排列）'
    else trend = '价格与 M15 EMA20/60 交错（震荡）'
  }

  const previousDay = dayMap.get(shiftDay(day, -1)) || []
  const dayBefore = dayMap.get(shiftDay(day, -2)) || []
  const prevSummary = summarizeDay(previousDay, shiftDay(day, -1))
  const beforeSummary = summarizeDay(dayBefore, shiftDay(day, -2))
  const priorChange =
    prevSummary && beforeSummary && beforeSummary.close > 0
      ? round(((prevSummary.close - beforeSummary.close) / beforeSummary.close) * 100)
      : null
  let alignment = '未知'
  if (priorChange !== null) {
    const isShort = normalizeDirection(trade.direction) === '空'
    alignment =
      priorChange > 0.05
        ? isShort
          ? '与前一交易日涨跌反向'
          : '与前一交易日涨跌同向'
        : priorChange < -0.05
          ? isShort
            ? '与前一交易日涨跌同向'
            : '与前一交易日涨跌反向'
          : '前一交易日基本持平'
  }

  return {
    entry_vs_bar_pct:
      price !== null && atEntry && atEntry.close > 0 && Math.abs(price - atEntry.close) / atEntry.close <= 0.03
        ? round(((price - atEntry.close) / atEntry.close) * 100)
        : null,
    range_position_pct:
      refPrice !== null && posBars.length && rangeHigh > rangeLow
        ? Math.max(0, Math.min(100, round(((refPrice - rangeLow) / (rangeHigh - rangeLow)) * 100, 1)))
        : null,
    mfe_pct_60m: mfe,
    mae_pct_60m: mae,
    hold_seconds: holdSeconds,
    mfe_pct_hold: mfeHold,
    mae_pct_hold: maeHold,
    hold_window_complete: holdWindowComplete,
    ema20_m15: ema20Value !== null ? round(ema20Value, 4) : null,
    ema60_m15: ema60Value !== null ? round(ema60Value, 4) : null,
    trend_at_entry: trend,
    prior_day_change_pct: priorChange,
    direction_alignment: alignment
  }
}

function shiftDay(dateKey: string, delta: number): string {
  const date = new Date(`${dateKey}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + delta)
  return date.toISOString().slice(0, 10)
}

export function buildMarketContext(
  symbols: string[],
  dateKey: string,
  klines: Record<string, { provider: string; sourceSymbol: string; bars: KlineBarLike[]; warning?: string }>
): SymbolKlineContext[] {
  const contexts: SymbolKlineContext[] = []
  for (const symbol of symbols) {
    const item = klines[symbol]
    if (!item || !item.bars.length) continue
    const days = new Map<string, KlineBarLike[]>()
    for (const day of [shiftDay(dateKey, -2), shiftDay(dateKey, -1), dateKey]) {
      const bars = item.bars.filter((bar) => bar.time.startsWith(day))
      if (bars.length) days.set(day, bars)
    }
    const daySummaries = [...days.entries()]
      .map(([date, bars]) => summarizeDay(bars, date))
      .filter((value): value is DayKlineSummary => Boolean(value))
    const m15 = resampleMinutes(item.bars, 15)
    const ema20 = emaSeries(
      m15.map((bar) => bar.close),
      20
    )
    const ema60 = emaSeries(
      m15.map((bar) => bar.close),
      60
    )
    contexts.push({
      symbol,
      provider: item.provider,
      source_symbol: item.sourceSymbol,
      ...(item.warning ? { warning: item.warning } : {}),
      days: daySummaries,
      indicators: {
        ema20_m15: ema20.length ? round(ema20[ema20.length - 1], 4) : null,
        ema60_m15: ema60.length ? round(ema60[ema60.length - 1], 4) : null
      }
    })
  }
  return contexts
}

/**
 * 风险/问题线索（只放真正不利或失控的客观信号，供 AI 参考而非直接定罪）：
 * - 区间位置为「开仓前 4 小时已走区间」口径：只标高位追多(≥85%)、低位追空(≤15%)，高位做空/低位做多是好位置不标问题；
 * - 短持仓本身不报错：只标持仓≤30秒且亏损的冲动秒平、持仓≥4小时且亏损的疑似扛单；
 * - 震荡、与昨日方向不同属于中性状态，不放进 flags。
 */
export function buildKlineFlags(trade: ReviewTrade, context: TradeMarketContext | undefined): string[] {
  if (!context) return []
  const flags: string[] = []
  const isShort = normalizeDirection(trade.direction) === '空'
  const position = context.range_position_pct
  const realized =
    trade.return_amount === null || trade.return_amount === undefined ? null : Number(trade.return_amount)
  if (position !== null) {
    if (!isShort && position >= 85) flags.push('在高位区间（85%以上）追多')
    else if (isShort && position <= 15) flags.push('在低位区间（15%以下）追空')
  }
  const isLongHold = context.hold_seconds !== null && context.hold_seconds > 3600
  if (!isLongHold && context.mae_pct_60m !== null && context.mfe_pct_60m !== null) {
    if (context.mae_pct_60m > context.mfe_pct_60m * 1.5 && context.mae_pct_60m >= 0.15) {
      flags.push('入场后短期逆向波动明显大于顺势空间')
    }
  }
  if (context.trend_at_entry.includes('偏空排列') && !isShort) flags.push('逆 M15 均线空头排列做多')
  if (context.trend_at_entry.includes('偏多排列') && isShort) flags.push('逆 M15 均线多头排列做空')
  if (context.hold_seconds !== null) {
    if (context.hold_seconds <= 30 && realized !== null && realized < 0) {
      flags.push(`持仓仅 ${formatHoldDuration(context.hold_seconds)} 即亏损平仓（疑似冲动秒平）`)
    } else if (context.hold_seconds >= 4 * 3600 && realized !== null && realized < 0) {
      flags.push(`持仓 ${formatHoldDuration(context.hold_seconds)} 仍亏损离场（超 4 小时疑似扛单）`)
    }
  }
  if (context.mfe_pct_hold !== null && realized !== null && realized < 0 && context.mfe_pct_hold >= 0.15) {
    flags.push(`持仓期间最大浮盈 ${context.mfe_pct_hold}% 但最终亏损`)
  }
  return flags
}

/** 正向执行亮点：让 AI 看到好位置、顺势、移动止损保护利润等加分证据，避免只找茬。 */
export function buildTradeStrengths(trade: ReviewTrade, context: TradeMarketContext | undefined): string[] {
  if (!context) return []
  const strengths: string[] = []
  const isShort = normalizeDirection(trade.direction) === '空'
  const position = context.range_position_pct
  if (position !== null) {
    if (!isShort && position <= 30) strengths.push(`开仓位置有优势（处于近4小时区间低位 ${position}%）`)
    else if (isShort && position >= 70) strengths.push(`开仓位置有优势（处于近4小时区间高位 ${position}%）`)
  }
  if (context.trend_at_entry.includes('偏多排列') && !isShort) strengths.push('顺 M15 均线多头排列做多')
  if (context.trend_at_entry.includes('偏空排列') && isShort) strengths.push('顺 M15 均线空头排列做空')
  if (
    context.mfe_pct_hold !== null &&
    context.mae_pct_hold !== null &&
    context.mfe_pct_hold >= 0.15 &&
    context.mfe_pct_hold >= context.mae_pct_hold * 1.5
  ) {
    strengths.push(`持仓顺势空间充足（最大浮盈 ${context.mfe_pct_hold}% / 最大浮亏 ${context.mae_pct_hold}%）`)
  }
  const exitType = String(trade.exit_type || '')
  const ret = trade.return_amount === null || trade.return_amount === undefined ? null : Number(trade.return_amount)
  if (exitType.includes('止损') && ret !== null && ret > 0) {
    strengths.push('以移动止损/保护止损方式盈利离场（exit_type 含止损但盈利属于保护利润，非止损犯错）')
  }
  return strengths
}

export function buildPrompt(
  dateKey: string,
  trades: ReviewTrade[],
  summary: DailySummary,
  marketContexts: SymbolKlineContext[],
  tradeContexts: Record<number, TradeMarketContext>,
  klineWarnings: string[],
  memories: Array<{ id?: number; kind?: string; content: string; trigger_text?: string | null; pinned?: boolean }> = [],
  options?: { previousRules?: { date: string; rules: string[] } | null }
): { system: string; user: string } {
  const hasYesterday = Boolean(options?.previousRules?.rules?.length)
  const system = `你是一名严格但克制的交易纪律复盘教练。你只能根据用户提供的当日交易记录、确定性统计和 K 线衍生特征做复盘，不能编造任何行情、价格、指标或交易。
规则：
1. 只评价执行过程（入场位置、方向一致性、手数/连亏后加仓、重复入场、频率、止盈止损处置、复盘记录），不预测行情，不给下一笔具体买卖方向。
2. 每条问题必须引用真实 trade_id（只能从提供的交易里选，且必须与问题主题直接相关）；没有证据就写“样本不足”，不要硬下结论。
3. 必须使用输入的 kline_alerts / trades[].market 与 behavior_notes：problems[].detail 至少有一条直接引用 kline_alerts 或 market 里的具体数字；每笔逐笔点评都要引用 market 或 trade 里的真实数字（range_position_pct、mfe_pct_60m、mae_pct_60m、hold_seconds、mfe_pct_hold、mae_pct_hold、return_amount 等）。
4. 输入中的 time（开仓时间）和 exit_time（平仓时间）已尽量补齐为 MT5 原始墙钟秒级时刻（若 exit_time 为空表示确实无法确认平仓时刻，不要编造）；hold_seconds 为持仓秒数，mfe_pct_hold / mae_pct_hold 为持仓期间最大浮盈/浮亏百分比。时间口径：输入 time / exit_time 为 MT5 墙钟（冬 UTC+2、夏 UTC+3），market 内行情指标已按北京时间（冬+6h、夏+5h）与 K 线对齐计算，请直接引用 market 数值，不要自行用原始墙钟推行情点位。
5. 所有数字必须原样引用输入里的 summary / behavior_notes / trade / market 字段；描述频率可直接引用 behavior_notes 的句子，禁止自行换算或编造数字、价位、指标。
6. market.window_note 非空时必须遵守：长持仓（hold_seconds>3600）只允许引用 mfe_pct_hold/mae_pct_hold 全程口径，禁止提“60分钟”；window_note 提到“部分区间”时引用 MFE/MAE 必须注明“部分区间参考”。
7. 输入中的 ai_memories 是历史长期记忆（含用户置顶的纪律承诺）：优先对照本次交易是否重蹈覆辙或违背承诺；若本次证据与记忆不一致，以本次证据为准并说明。
8. 明日规则 tomorrow_rules 铁律（极其重要）：
   - 最多 3 条（2-3 条），每条不超过 50 字；
   - 每条必须包含【触发条件 + 明确数字阈值 + 具体动作】，且必须出现阿拉伯数字！正确示例：“每10分钟最多开2笔，第3笔起暂停20分钟”“连续亏损2笔后30分钟内不开新仓，下一单手数减半”“当日累计亏损达-50美元立即收工”“上一笔平仓后间隔至少3分钟再开仓”；
   - 严禁输出“控制交易频率 / 优化入场位置 / 加强风险管理”这类无数字口号！
9. ${hasYesterday ? '输入 yesterday_rules 是上一交易日定下的规则：必须在 rule_checks 中逐条验收（与 yesterday_rules.rules 顺序和数量一一对应，rule 字段原样复制规则原文），status 只能是 kept(遵守)/broken(违反)/partial(部分违反)/unknown(证据不足)，trade_ids 填今天违反或支撑该判定的真实交易ID（没有就空数组），note 用25-50字带今天真实数字证据说明判定依据。今天新写的 tomorrow_rules 必须优先强化或延续昨天未达标(broken/partial)的规则，已达标规则不要简单重复堆砌。' : '当前无历史明日规则需要验收，rule_checks 返回空数组 []。'}
10. 逐笔点评 trades[].comment 铁律：写 45-85 字的 2 句完整中文句子——第 1 句引用至少 1 个真实数字指标陈述本笔事实（不要只复述“交易ID多少”），第 2 句说明为什么好/为什么错并给出带具体动作或数字阈值的改进方法；严禁只输出短语标签（如只写“入场位置偏下”）。
11. 只输出一个 JSON 对象，不要 Markdown 代码块，不要额外解释。字段：
{"summary":"今日整体表现 2-4 句","verdict":"合规|一般|较差|无法判断","problems":[{"title":"问题标题","severity":"high|medium|low","trade_ids":[1,2],"detail":"证据与原因","fix":"具体改法"}],"trades":[{"trade_id":1,"verdict":"good|mixed|mistake|unclear","issues":["简短问题"],"comment":"第1句带数字事实。第2句错因与具体改法。"}],"tomorrow_rules":["带数字阈值的规则1","带数字阈值的规则2"],"cooling_line":"一句冷静/降温提醒","rule_checks":[{"rule":"昨日规则原文","status":"kept|broken|partial|unknown","trade_ids":[1],"note":"带今日数字证据的判定说明"}]}
要求：problems 最多 5 条、按严重度排序；trades 必须覆盖输入中的每一笔交易（严格按输入顺序逐笔输出，严禁漏掉、合并或提前结束），summary 不超过 120 字，problems[].detail 不超过 80 字、fix 不超过 45 字，trades[].comment 控制在 45-85 字、issues 最多 2 个短语，tomorrow_rules 最多 3 条且每条含数字，cooling_line 不超过 50 字。`
  const behaviorNotes: string[] = []
  if (summary.max_trades_60m >= 4)
    behaviorNotes.push(`1小时内最多 ${summary.max_trades_60m} 笔交易（10分钟内最多 ${summary.max_trades_10m} 笔）`)
  if (summary.max_loss_streak >= 2) behaviorNotes.push(`当日最长连亏 ${summary.max_loss_streak} 笔`)
  if (summary.after_loss_lot_increase > 0) behaviorNotes.push(`亏损后加大手数 ${summary.after_loss_lot_increase} 次`)
  if (summary.same_direction_cluster >= 3)
    behaviorNotes.push(`15分钟内同方向最多集中 ${summary.same_direction_cluster} 笔`)
  if (summary.quick_exits > 0)
    behaviorNotes.push(
      `有 ${summary.quick_exits} 笔开仓后 60 秒内即平仓（最短持仓 ${formatHoldDuration(summary.min_hold_seconds)}，其中亏损秒平 ${summary.impulsive_exits || 0} 笔）`
    )
  if (summary.rapid_reentries > 0) behaviorNotes.push(`有 ${summary.rapid_reentries} 次在上一笔平仓后 60 秒内再次开仓`)
  if (summary.min_hold_seconds !== null)
    behaviorNotes.push(
      `已记录平仓时间的交易最短持仓 ${formatHoldDuration(summary.min_hold_seconds)}，平均持仓 ${formatHoldDuration(summary.avg_hold_seconds)}`
    )
  const klineAlerts = trades
    .slice(0, 80)
    .flatMap((trade) => buildKlineFlags(trade, tradeContexts[trade.id]).map((flag) => `交易 ${trade.id} ${flag}`))
  const payload = {
    date: dateKey,
    yesterday_rules: options?.previousRules
      ? { date: options.previousRules.date, rules: options.previousRules.rules.slice(0, 3) }
      : null,
    summary,
    behavior_notes: behaviorNotes,
    kline_alerts: klineAlerts.slice(0, 60),
    market_contexts: marketContexts,
    kline_warnings: klineWarnings.slice(0, 5),
    ai_memories: memories.slice(0, 30).map((item) => ({
      content: String(item.content || '').slice(0, 220),
      trigger: item.trigger_text || null,
      pinned: Boolean(item.pinned)
    })),
    trades: trades.slice(0, 80).map((trade) => {
      const wall = resolveWallClockTimes(trade)
      const effectiveExit = wall.exitWallClock || trade.exit_time
      return {
        id: trade.id,
        time: wall.entryWallClock || trade.entry_time,
        exit_time: effectiveExit,
        hold_seconds: tradeHoldSeconds(trade),
        symbol: trade.symbol,
        direction: trade.direction,
        lots: trade.lots,
        entry_price: trade.entry_price,
        exit_price: trade.exit_price,
        return_amount: trade.return_amount,
        hold_duration: formatHoldDuration(tradeHoldSeconds(trade)),
        result: trade.result,
        risk_reward_ratio: trade.risk_reward_ratio,
        timeframe: trade.timeframe,
        trade_type: trade.trade_type,
        patterns: trade.patterns,
        exit_type: trade.exit_type,
        mistake_tags: trade.mistake_tags || null,
        review: String(trade.review || '').slice(0, 200),
        market: (() => {
          const context = tradeContexts[trade.id]
          const baseMarket = marketForAi(context)
          if (!baseMarket) return null
          return { ...baseMarket, flags: buildKlineFlags(trade, context) }
        })()
      }
    })
  }
  return { system, user: JSON.stringify(payload) }
}

export function extractJsonObject(text: string): unknown {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|channel\|>analysis[\s\S]*?<\|message\|>/gi, '')
    .replace(/<\|channel\|>final<\|message\|>/gi, '')
    .replace(/<\|end\|>/gi, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim()

  const tryParse = (s: string): unknown | undefined => {
    try {
      return JSON.parse(s)
    } catch {
      return undefined
    }
  }

  const direct = tryParse(cleaned)
  if (direct !== undefined) return direct

  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const sliced = tryParse(cleaned.slice(start, end + 1))
    if (sliced !== undefined) return sliced
  }
  if (start < 0) return null

  // 截断修复：记录字符串外每个安全切点（完整子对象/数组结束或顶层字段逗号处）及其未闭合括号栈，
  // 从后往前尝试截断并补齐右括号，最大限度保留已完整生成的 problems / trades 条目。
  const body = cleaned.slice(start)
  const stack: string[] = []
  const cuts: Array<{ pos: number; closers: string }> = []
  let inString = false
  let escaped = false
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') stack.push('}')
    else if (ch === '[') stack.push(']')
    else if (ch === '}' || ch === ']') {
      const expected = stack.pop()
      if (ch !== expected) break
      const closedArrayElementObject = ch === '}' && stack.length >= 1 && stack[stack.length - 1] === ']'
      const closedRootArrayField = ch === ']' && stack.length === 1
      if (closedArrayElementObject || closedRootArrayField) {
        cuts.push({ pos: i + 1, closers: stack.slice().reverse().join('') })
      }
    } else if (ch === ',' && stack.length === 1) {
      // 根对象顶层完整字段之间的逗号可切；对象内部字段之间一律不切，保证绝不产出缺 comment 的半条对象。
      cuts.push({ pos: i, closers: stack.slice().reverse().join('') })
    }
  }

  for (let i = cuts.length - 1; i >= Math.max(0, cuts.length - 40); i -= 1) {
    const { pos, closers } = cuts[i]
    const prefix = body.slice(0, pos).replace(/,\s*$/, '')
    const candidate = tryParse(prefix + closers)
    if (candidate && typeof candidate === 'object') return candidate
  }
  return null
}

const VERDICTS = new Set(['合规', '一般', '较差', '无法判断'])
const TRADE_VERDICTS = new Set(['good', 'mixed', 'mistake', 'unclear'])
const SEVERITIES = new Set(['high', 'medium', 'low'])

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export function normalizeReview(
  raw: unknown,
  trades: ReviewTrade[],
  tradeContexts?: Record<number, TradeMarketContext>
): DisciplineReview | null {
  if (!raw || typeof raw !== 'object') return null
  const source = raw as Record<string, any>
  const validIds = new Set(trades.map((trade) => trade.id))
  const summary = text(source.summary, 900)
  if (!summary) return null
  const verdict = VERDICTS.has(String(source.verdict)) ? String(source.verdict) : '一般'
  const problems: ReviewProblem[] = Array.isArray(source.problems)
    ? source.problems
        .slice(0, 5)
        .map((item: any): ReviewProblem => ({
          title: text(item?.title, 80),
          severity: (SEVERITIES.has(String(item?.severity))
            ? String(item.severity)
            : 'medium') as ReviewProblem['severity'],
          trade_ids: (Array.isArray(item?.trade_ids)
            ? [...new Set(item.trade_ids.map(Number).filter((id: number) => validIds.has(id)))].slice(0, 12)
            : []) as number[],
          detail: text(item?.detail, 500),
          fix: text(item?.fix, 300)
        }))
        .filter((item) => Boolean(item.title && (item.detail || item.fix)))
    : []
  const returned = new Map<number, ReviewTradeItem>()
  if (Array.isArray(source.trades)) {
    for (const item of source.trades) {
      const id = Number(item?.trade_id)
      if (!validIds.has(id)) continue
      returned.set(id, {
        trade_id: id,
        verdict: (TRADE_VERDICTS.has(String(item?.verdict))
          ? String(item.verdict)
          : 'unclear') as ReviewTradeItem['verdict'],
        issues: Array.isArray(item?.issues)
          ? item.issues
              .map((value: unknown) => text(value, 80))
              .filter(Boolean)
              .slice(0, 4)
          : [],
        comment: text(item?.comment, 240)
      })
    }
  }
  const tradeItems: ReviewTradeItem[] = trades.slice(0, 80).map((trade) => {
    const item = returned.get(trade.id) || {
      trade_id: trade.id,
      verdict: 'unclear' as const,
      issues: [],
      comment: '模型未返回这笔交易的单独点评'
    }
    return {
      ...item,
      comment: enrichCritiqueComment(item.comment, trade, tradeContexts?.[trade.id], item.verdict)
    }
  })
  const ruleChecks: RuleCheckItem[] = Array.isArray(source.rule_checks)
    ? source.rule_checks
        .slice(0, 5)
        .map((item: any): RuleCheckItem => ({
          rule: text(item?.rule, 160),
          status: normalizeCheckStatus(item?.status),
          trade_ids: Array.isArray(item?.trade_ids)
            ? [...new Set<number>(item.trade_ids.map(Number).filter((id: number) => validIds.has(id)))].slice(0, 12)
            : [],
          note: text(item?.note, 240)
        }))
        .filter((item) => Boolean(item.rule))
    : []
  return {
    summary,
    verdict,
    problems,
    trades: tradeItems,
    tomorrow_rules: Array.isArray(source.tomorrow_rules)
      ? source.tomorrow_rules
          .map((value: unknown) => text(value, 160))
          .filter(Boolean)
          .slice(0, 5)
      : [],
    cooling_line: text(source.cooling_line, 120),
    rule_checks: ruleChecks
  }
}

/** AI 不可用时的规则版复盘：只陈述统计与明显行为特征，不假装有行情判断。 */
export function buildFallbackReview(
  dateKey: string,
  trades: ReviewTrade[],
  summary: DailySummary,
  reason: string,
  options?: { tradeItems?: ReviewTradeItem[] }
): DisciplineReview {
  const problems: ReviewProblem[] = []
  if (summary.after_loss_lot_increase > 0) {
    const ids: number[] = []
    let previousLoss = false
    let previousLots = 0
    for (const trade of trades) {
      const lots = Number(trade.lots || 0)
      if (previousLoss && lots > previousLots * 1.05) ids.push(trade.id)
      const amount = trade.return_amount
      previousLoss = amount !== null && Number(amount) < 0
      previousLots = lots
    }
    problems.push({
      title: '亏损后加大手数',
      severity: 'high',
      trade_ids: ids,
      detail: `今日出现 ${summary.after_loss_lot_increase} 次在上一笔亏损后提高手数，容易把正常止损变成情绪化加仓。`,
      fix: '亏损后的下一笔手数不得超过上一笔；先写清失效条件再执行。'
    })
  }
  if (summary.max_loss_streak >= 2) {
    problems.push({
      title: `连续亏损 ${summary.max_loss_streak} 笔`,
      severity: summary.max_loss_streak >= 3 ? 'high' : 'medium',
      trade_ids: [],
      detail: `当日最长连亏 ${summary.max_loss_streak} 笔，需检查是否在连亏后继续按原频率开单。`,
      fix: '连续亏损达到 2 笔后强制暂停至少 15 分钟，复盘后再决定是否继续。'
    })
  }
  if (summary.max_trades_60m >= 6) {
    problems.push({
      title: '短时间交易频率偏高',
      severity: 'medium',
      trade_ids: [],
      detail: `1 小时内最多出现 ${summary.max_trades_60m} 笔交易（10 分钟内最多 ${summary.max_trades_10m} 笔）。`,
      fix: '限制每小时的交易次数，等待完整信号而不是连续试单。'
    })
  }
  if (summary.same_direction_cluster >= 3) {
    problems.push({
      title: '短时间同方向集中开单',
      severity: 'medium',
      trade_ids: [],
      detail: `15 分钟内同方向最多集中 ${summary.same_direction_cluster} 笔，相关仓位可能被重复计算风险。`,
      fix: '同方向、同逻辑视为一个交易想法，合计风险不超过单笔预算。'
    })
  }
  if (summary.rapid_reentries > 0) {
    const rapidIds: number[] = []
    const ordered = trades
      .map((trade) => ({ trade, at: timeSeconds(trade.entry_time) ?? Number.POSITIVE_INFINITY }))
      .sort((left, right) => left.at - right.at || left.trade.id - right.trade.id)
    for (let index = 1; index < ordered.length; index += 1) {
      const previousExit = effectiveWallSeconds(ordered[index - 1].trade).exit
      const currentAt = ordered[index].at
      if (
        previousExit !== null &&
        Number.isFinite(currentAt) &&
        currentAt >= previousExit &&
        currentAt - previousExit <= 60
      ) {
        rapidIds.push(ordered[index - 1].trade.id, ordered[index].trade.id)
      }
    }
    problems.push({
      title: '平仓后 60 秒内再次入场',
      severity: 'medium',
      trade_ids: [...new Set(rapidIds)].slice(0, 12),
      detail: `当日出现 ${summary.rapid_reentries} 次在上一笔平仓后 60 秒内再次开仓，容易属于情绪化反手或追单。`,
      fix: '平仓后至少等待 5 分钟，重新写清入场条件后再下单。'
    })
  }
  if (summary.quick_exits > 0) {
    problems.push({
      title: '极短持仓（60 秒内平仓）',
      severity: 'low',
      trade_ids: [],
      detail: `当日有 ${summary.quick_exits} 笔开仓后 60 秒内即平仓，最短持仓 ${formatHoldDuration(summary.min_hold_seconds)}（含亏损秒平 ${summary.impulsive_exits || 0} 笔），需核对是否与计划一致。`,
      fix: '若为正常止损或主动止盈无需干预；若含亏损冲动秒平，先固定信号确认条件。'
    })
  }
  if (!problems.length) {
    problems.push({
      title: '暂无明显行为异常',
      severity: 'low',
      trade_ids: [],
      detail:
        trades.length === 0
          ? '这一天没有交易记录。'
          : '规则统计未发现连亏加仓、过度频繁或集中同向开单；本次为本地规则统计，未做 AI 行情复盘。',
      fix: '保持既定计划；如需 AI 逐笔点评，可点击重新分析。'
    })
  }
  const lossTrades = trades.filter((trade) => Number(trade.return_amount || 0) < 0).map((trade) => trade.id)
  if (lossTrades.length) {
    const first = problems.find((problem) => problem.severity === 'high') || problems[0]
    if (!first.trade_ids.length) first.trade_ids = lossTrades.slice(0, 6)
  }
  return {
    summary: `${dateKey} 共 ${summary.total} 笔交易，已出结果 ${summary.closed} 笔，净盈亏 ${summary.net >= 0 ? '+' : ''}${summary.net.toFixed(2)}，胜率 ${summary.win_rate}%。${reason}，以下为本地规则统计参考（非 AI 评级）。`,
    verdict: '无法判断',
    problems,
    trades:
      options?.tradeItems ||
      trades.slice(0, 80).map((trade) => {
        const hold = tradeHoldSeconds(trade)
        const ret =
          trade.return_amount === null || trade.return_amount === undefined ? null : Number(trade.return_amount)
        const mistake = hold !== null && hold <= 30 && ret !== null && ret < 0
        const verdict: ReviewTradeItem['verdict'] =
          ret === null && hold === null ? 'unclear' : mistake ? 'mistake' : ret !== null && ret < 0 ? 'mixed' : 'good'
        return {
          trade_id: trade.id,
          verdict,
          issues: verdict === 'unclear' ? ['缺少结果数据'] : verdict === 'good' ? [] : ['需对照计划复核'],
          comment: enrichCritiqueComment(
            verdict === 'good' ? '本笔进出场数据完整，可按既定计划核对执行细节' : '本笔存在需对照计划复核的波动',
            trade,
            null,
            verdict
          )
        }
      }),
    tomorrow_rules: buildQuantifiedRulePool(summary).slice(0, 3),
    cooling_line: '先看规则，再看盈亏；今天只总结，不急着证明自己。',
    ai_error: reason
  }
}

export function buildMarkdown(
  dateKey: string,
  review: DisciplineReview,
  summary: DailySummary,
  meta: {
    model: string
    dataSource: string
    temperatures?: string
    warnings?: string[]
    trades: ReviewTrade[]
  }
): string {
  const lines: string[] = []
  const isRuleFallback = meta.model === '规则降级'
  lines.push(isRuleFallback ? `# ${dateKey} 交易纪律统计（规则兜底，非 AI 评级）` : `# ${dateKey} 交易纪律复盘（AI）`)
  lines.push('')
  lines.push(
    `> 当日 ${summary.total} 笔（已出结果 ${summary.closed} 笔），净盈亏 ${summary.net >= 0 ? '+' : ''}${summary.net.toFixed(2)}，胜率 ${summary.win_rate}%，盈亏比 ${summary.payoff ?? '—'}。${summary.min_hold_seconds !== null ? `最短持仓 ${formatHoldDuration(summary.min_hold_seconds)}，平均持仓 ${formatHoldDuration(summary.avg_hold_seconds)}。` : ''}`
  )
  lines.push(`> 模型：${meta.model} ｜ 行情：${meta.dataSource} ｜ K 线仅当次内存使用，未保存`)
  if (meta.warnings?.length) lines.push(`> 提示：${meta.warnings.join('；')}`)
  lines.push('')
  lines.push('## 今日结论')
  lines.push(review.summary)
  lines.push('')
  if (review.problems.length) {
    lines.push('## 主要问题')
    review.problems.forEach((problem, index) => {
      const severity = problem.severity === 'high' ? '高' : problem.severity === 'medium' ? '中' : '低'
      lines.push(`### ${index + 1}. ${problem.title}（${severity}）`)
      if (problem.trade_ids.length) lines.push(`- 涉及交易：${problem.trade_ids.map((id) => `交易 ${id}`).join('、')}`)
      if (problem.detail) lines.push(`- 证据：${problem.detail}`)
      if (problem.fix) lines.push(`- 改法：${problem.fix}`)
      lines.push('')
    })
  }
  if (review.trades.length) {
    lines.push('## 逐笔指正')
    const tradeMap = new Map(meta.trades.map((trade) => [trade.id, trade]))
    for (const item of review.trades) {
      const trade = tradeMap.get(item.trade_id)
      const label =
        item.verdict === 'good'
          ? '合规'
          : item.verdict === 'mistake'
            ? '错误'
            : item.verdict === 'mixed'
              ? '有瑕疵'
              : '待核实'
      const hold = trade ? tradeHoldSeconds(trade) : null
      const wall = trade ? resolveWallClockTimes(trade) : null
      const entryClock = wall?.entryWallClock || trade?.entry_time || ''
      const exitClock = wall?.exitWallClock || trade?.exit_time || ''
      const timeText = trade
        ? exitClock
          ? `${displayClock(entryClock)}–${displayClock(exitClock)}`
          : displayClock(entryClock)
        : ''
      const context = trade
        ? `${timeText} ${trade.symbol} ${trade.direction} ${trade.lots} 手，盈亏 ${trade.return_amount === null ? '待定' : trade.return_amount.toFixed(2)}${hold !== null ? `，持仓 ${formatHoldDuration(hold)}` : ''}`
        : ''
      const issues = item.issues.length ? `：${item.issues.join('；')}` : ''
      lines.push(
        `- 交易 ${item.trade_id} ${context} — **${label}**${issues}${item.comment ? `；${beautifyHoldDurationInText(item.comment)}` : ''}`
      )
    }
    lines.push('')
  }
  if (review.rule_checks && review.rule_checks.length) {
    lines.push('## 昨日规则验收')
    const statusText: Record<string, string> = {
      kept: '已遵守',
      broken: '违反',
      partial: '部分违反',
      unknown: '待核对'
    }
    for (const check of review.rule_checks) {
      const ids = check.trade_ids.length ? `（涉及交易 ${check.trade_ids.join('、')}）` : ''
      lines.push(
        `- [${statusText[check.status] || '待核对'}] ${check.rule}${ids}${check.note ? ` — ${check.note}` : ''}`
      )
    }
    lines.push('')
  }
  if (review.tomorrow_rules.length) {
    lines.push('## 明日规则')
    for (const rule of review.tomorrow_rules) lines.push(`- ${rule}`)
    lines.push('')
  }
  if (isRuleFallback && review.ai_error) {
    lines.push(`> 说明：${beautifyHoldDurationInText(review.ai_error)}（本地规则统计仅供参考，不作为当日 AI 纪律评级）`)
    lines.push('')
  }
  if (review.cooling_line) {
    lines.push('## 降温提醒')
    lines.push(`> ${review.cooling_line}`)
    lines.push('')
  }
  lines.push('#交易日志/纪律复盘')
  // YAF 会把正文里的 #数字 识别成标签，统一把交易编号的 # 去掉，只保留最后的复盘标签。
  return lines.join('\n').replace(/#(\d+)\b/g, '交易 $1')
}

/** 将 SQLite datetime('now')（UTC，无 Z 后缀）或 ISO 时间转为北京时间 YYYY-MM-DD HH:mm:ss 展示。 */
export function formatBeijingTimestamp(value: string | null | undefined): string {
  const text = String(value || '').trim()
  if (!text) return text
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(text)
    ? `${text.replace(' ', 'T')}${text.length === 16 ? ':00' : ''}Z`
    : text
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return text
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19)
}
