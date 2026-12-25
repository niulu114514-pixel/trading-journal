/** 交易纪律复盘：确定性特征计算、AI 输出校验/降级、Markdown 笔记生成。纯函数，便于测试。 */

export interface ReviewTrade {
  id: number
  symbol: string
  direction: string
  entry_time: string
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

export interface DisciplineReview {
  summary: string
  verdict: '合规' | '一般' | '较差' | '无法判断' | string
  problems: ReviewProblem[]
  trades: ReviewTradeItem[]
  tomorrow_rules: string[]
  cooling_line: string
}

export interface TradeMarketContext {
  entry_vs_bar_pct: number | null
  range_position_pct: number | null
  mfe_pct_60m: number | null
  mae_pct_60m: number | null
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

function timeMinutes(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(text || '')
  if (!match) return null
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5])) / 60000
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

  for (const trade of trades) {
    const minute = timeMinutes(trade.entry_time)
    if (minute !== null) times.push(minute)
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
    while (times[right] - times[left] > 10) left += 1
    maxTrades10m = Math.max(maxTrades10m, right - left + 1)
  }
  left = 0
  for (let right = 0; right < times.length; right += 1) {
    while (times[right] - times[left] > 60) left += 1
    maxTrades60m = Math.max(maxTrades60m, right - left + 1)
  }

  let maxCluster = 0
  for (const trade of trades) {
    const base = timeMinutes(trade.entry_time)
    if (base === null) continue
    let count = 0
    for (const other of trades) {
      if (normalizeDirection(other.direction) !== normalizeDirection(trade.direction)) continue
      const minute = timeMinutes(other.entry_time)
      if (minute !== null && minute >= base && minute - base <= 15) count += 1
    }
    maxCluster = Math.max(maxCluster, count)
  }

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
    after_loss_lot_increase: afterLossLotIncrease
  }
}

function normalizeDirection(value: string): string {
  const text = String(value || '')
  return text.includes('空') ? '空' : text.includes('多') ? '多' : text
}

export function buildTradeMarketContext(trade: ReviewTrade, bars: KlineBarLike[]): TradeMarketContext {
  const empty: TradeMarketContext = {
    entry_vs_bar_pct: null,
    range_position_pct: null,
    mfe_pct_60m: null,
    mae_pct_60m: null,
    ema20_m15: null,
    ema60_m15: null,
    trend_at_entry: '无 K 线数据',
    prior_day_change_pct: null,
    direction_alignment: '未知'
  }
  if (!bars.length) return empty
  const day = dayTextFromTime(trade.entry_time)
  const dayMap = groupBarsByDay(bars)
  const todayBars = dayMap.get(day) || []
  if (!todayBars.length) return empty
  const entryMinute = timeMinutes(trade.entry_time)
  const price =
    Number.isFinite(Number(trade.entry_price)) && trade.entry_price !== null ? Number(trade.entry_price) : null

  const dayHigh = Math.max(...todayBars.map((bar) => bar.high))
  const dayLow = Math.min(...todayBars.map((bar) => bar.low))
  let atEntry: KlineBarLike | undefined
  for (const bar of todayBars) {
    const minute = timeMinutes(bar.time)
    if (minute !== null && entryMinute !== null && minute <= entryMinute) atEntry = bar
  }
  const refPrice = price ?? atEntry?.close ?? null

  let mfe: number | null = null
  let mae: number | null = null
  if (refPrice !== null && entryMinute !== null) {
    const windowBars = todayBars.filter((bar) => {
      const minute = timeMinutes(bar.time)
      return minute !== null && minute >= entryMinute && minute <= entryMinute + 60
    })
    if (windowBars.length) {
      const high = Math.max(...windowBars.map((bar) => bar.high))
      const low = Math.min(...windowBars.map((bar) => bar.low))
      const isShort = normalizeDirection(trade.direction) === '空'
      const favorable = isShort ? refPrice - low : high - refPrice
      const adverse = isShort ? high - refPrice : refPrice - low
      mfe = round((Math.max(0, favorable) / refPrice) * 100, 2)
      mae = round((Math.max(0, adverse) / refPrice) * 100, 2)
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
    const minute = timeMinutes(m15[index].time)
    if (minute !== null && entryMinute !== null && minute + 15 <= entryMinute) lastBefore = index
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
      refPrice !== null && atEntry && atEntry.close > 0
        ? round(((refPrice - atEntry.close) / atEntry.close) * 100)
        : null,
    range_position_pct:
      refPrice !== null && dayHigh > dayLow ? round(((refPrice - dayLow) / (dayHigh - dayLow)) * 100, 1) : null,
    mfe_pct_60m: mfe,
    mae_pct_60m: mae,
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

/** 把 K 线衍生特征转成可读的确定性提示，供 AI 引用，避免模型自行编造。 */
export function buildKlineFlags(trade: ReviewTrade, context: TradeMarketContext | undefined): string[] {
  if (!context) return []
  const flags: string[] = []
  const isShort = normalizeDirection(trade.direction) === '空'
  const position = context.range_position_pct
  if (position !== null) {
    if (position >= 80) flags.push(isShort ? '在当日高位区间做空' : '在当日高位区间追多')
    else if (position <= 20) flags.push(isShort ? '在当日低位区间追空' : '在当日低位区间做多')
    else if (position >= 60) flags.push('入场位于当日区间偏上（60%以上）')
    else if (position <= 40) flags.push('入场位于当日区间偏下（40%以下）')
  }
  if (context.mae_pct_60m !== null && context.mfe_pct_60m !== null) {
    if (context.mae_pct_60m > context.mfe_pct_60m && context.mae_pct_60m >= 0.15) {
      flags.push('入场后60分钟逆向波动大于顺势空间')
    } else if (context.mfe_pct_60m >= context.mae_pct_60m * 2 && context.mfe_pct_60m >= 0.2) {
      flags.push('入场后60分钟顺势空间明显大于逆向波动')
    }
  }
  if (context.trend_at_entry.includes('偏空排列') && !isShort) flags.push('逆 M15 均线空头排列做多')
  if (context.trend_at_entry.includes('偏多排列') && isShort) flags.push('逆 M15 均线多头排列做空')
  if (context.trend_at_entry.includes('震荡')) flags.push('入场时 M15 均线交错震荡')
  if (context.direction_alignment.includes('反向')) flags.push('与前一交易日涨跌方向相反')
  return flags
}

export function buildPrompt(
  dateKey: string,
  trades: ReviewTrade[],
  summary: DailySummary,
  marketContexts: SymbolKlineContext[],
  tradeContexts: Record<number, TradeMarketContext>,
  klineWarnings: string[]
): { system: string; user: string } {
  const system = `你是一名严格但克制的交易纪律复盘教练。你只能根据用户提供的当日交易记录、确定性统计和 K 线衍生特征做复盘，不能编造任何行情、价格、指标或交易。
规则：
1. 只评价执行过程（入场位置、方向一致性、手数/连亏后加仓、重复入场、频率、止盈止损处置、复盘记录），不预测行情，不给下一笔具体买卖方向。
2. 每条问题必须引用真实 trade_id（只能从提供的交易里选）；没有证据就写“样本不足”，不要硬下结论。
3. 必须使用输入的 kline_alerts / trades[].market 与 behavior_notes：problems[].detail 至少有一条直接引用 kline_alerts 里的具体条目（例如“交易 295 在当日高位区间追多”）；逐笔点评至少对 3 笔交易引用 market 字段（range_position_pct、mfe_pct_60m、mae_pct_60m、trend_at_entry、flags）。
4. 所有数字必须原样引用输入里的 summary / behavior_notes / trade / market 字段；需要描述频率时直接复制 behavior_notes 的句子，禁止自行换算或编造数字、价位、指标。
5. 点评要具体、可执行，避免空话和人身攻击；中文输出。
6. 只输出一个 JSON 对象，不要 Markdown 代码块，不要额外解释。字段：
{"summary":"今日整体表现 2-4 句","verdict":"合规|一般|较差|无法判断","problems":[{"title":"问题标题","severity":"high|medium|low","trade_ids":[1,2],"detail":"证据与原因","fix":"具体改法"}],"trades":[{"trade_id":1,"verdict":"good|mixed|mistake|unclear","issues":["简短问题"],"comment":"一句点评"}],"tomorrow_rules":["明天的一条可执行规则"],"cooling_line":"一句冷静/降温提醒"}
要求：problems 最多 5 条、按严重度排序；trades 必须覆盖输入中的每一笔交易；tomorrow_rules 2-4 条；cooling_line 不超过 60 字。`
  const behaviorNotes: string[] = []
  if (summary.max_trades_60m >= 4)
    behaviorNotes.push(`1小时内最多 ${summary.max_trades_60m} 笔交易（10分钟内最多 ${summary.max_trades_10m} 笔）`)
  if (summary.max_loss_streak >= 2) behaviorNotes.push(`当日最长连亏 ${summary.max_loss_streak} 笔`)
  if (summary.after_loss_lot_increase > 0) behaviorNotes.push(`亏损后加大手数 ${summary.after_loss_lot_increase} 次`)
  if (summary.same_direction_cluster >= 3)
    behaviorNotes.push(`15分钟内同方向最多集中 ${summary.same_direction_cluster} 笔`)
  const klineAlerts = trades
    .slice(0, 80)
    .flatMap((trade) => buildKlineFlags(trade, tradeContexts[trade.id]).map((flag) => `交易 ${trade.id} ${flag}`))
  const payload = {
    date: dateKey,
    summary,
    behavior_notes: behaviorNotes,
    kline_alerts: klineAlerts.slice(0, 60),
    market_contexts: marketContexts,
    kline_warnings: klineWarnings.slice(0, 5),
    trades: trades.slice(0, 80).map((trade) => ({
      id: trade.id,
      time: trade.entry_time,
      symbol: trade.symbol,
      direction: trade.direction,
      lots: trade.lots,
      entry_price: trade.entry_price,
      exit_price: trade.exit_price,
      return_amount: trade.return_amount,
      result: trade.result,
      risk_reward_ratio: trade.risk_reward_ratio,
      timeframe: trade.timeframe,
      trade_type: trade.trade_type,
      patterns: trade.patterns,
      exit_type: trade.exit_type,
      review: String(trade.review || '').slice(0, 200),
      market: (() => {
        const context = tradeContexts[trade.id]
        if (!context) return null
        return {
          entry_vs_bar_pct: context.entry_vs_bar_pct,
          range_position_pct: context.range_position_pct,
          mfe_pct_60m: context.mfe_pct_60m,
          mae_pct_60m: context.mae_pct_60m,
          trend_at_entry: context.trend_at_entry,
          prior_day_change_pct: context.prior_day_change_pct,
          direction_alignment: context.direction_alignment,
          flags: buildKlineFlags(trade, context)
        }
      })()
    }))
  }
  return { system, user: JSON.stringify(payload) }
}

export function extractJsonObject(text: string): unknown {
  const cleaned = String(text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
  try {
    return JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

const VERDICTS = new Set(['合规', '一般', '较差', '无法判断'])
const TRADE_VERDICTS = new Set(['good', 'mixed', 'mistake', 'unclear'])
const SEVERITIES = new Set(['high', 'medium', 'low'])

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export function normalizeReview(raw: unknown, trades: ReviewTrade[]): DisciplineReview | null {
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
  const tradeItems: ReviewTradeItem[] = trades.slice(0, 80).map(
    (trade) =>
      returned.get(trade.id) || {
        trade_id: trade.id,
        verdict: 'unclear',
        issues: [],
        comment: '模型未返回这笔交易的单独点评'
      }
  )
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
    cooling_line: text(source.cooling_line, 120)
  }
}

/** AI 不可用时的规则版复盘：只陈述统计与明显行为特征，不假装有行情判断。 */
export function buildFallbackReview(
  dateKey: string,
  trades: ReviewTrade[],
  summary: DailySummary,
  reason: string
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
  if (!problems.length) {
    problems.push({
      title: '暂无明显行为异常',
      severity: 'low',
      trade_ids: [],
      detail:
        trades.length === 0
          ? '这一天没有交易记录。'
          : '规则统计未发现连亏加仓、过度频繁或集中同向开单；AI 分析不可用，未做更细的 K 线位置判断。',
      fix: '继续保持；如已配置 AI 额度，可稍后重新分析。'
    })
  }
  const lossTrades = trades.filter((trade) => Number(trade.return_amount || 0) < 0).map((trade) => trade.id)
  if (lossTrades.length) {
    const first = problems.find((problem) => problem.severity === 'high') || problems[0]
    if (!first.trade_ids.length) first.trade_ids = lossTrades.slice(0, 6)
  }
  return {
    summary: `${dateKey} 共 ${summary.total} 笔交易，已出结果 ${summary.closed} 笔，净盈亏 ${summary.net >= 0 ? '+' : ''}${summary.net.toFixed(2)}，胜率 ${summary.win_rate}%。${reason}，以下为规则统计结果。`,
    verdict: summary.net < 0 ? '一般' : '无法判断',
    problems,
    trades: trades.slice(0, 80).map((trade) => ({
      trade_id: trade.id,
      verdict: 'unclear',
      issues: [],
      comment: `盈亏 ${trade.return_amount === null ? '待定' : Number(trade.return_amount).toFixed(2)}，AI 未参与逐笔点评`
    })),
    tomorrow_rules: ['每笔开单前写下失效条件与最大可接受亏损。', '连亏两笔后暂停，复核手数与方向。'],
    cooling_line: '先看规则，再看盈亏；今天只总结，不急着证明自己。'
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
  lines.push(`# ${dateKey} 交易纪律复盘（AI）`)
  lines.push('')
  lines.push(
    `> 当日 ${summary.total} 笔（已出结果 ${summary.closed} 笔），净盈亏 ${summary.net >= 0 ? '+' : ''}${summary.net.toFixed(2)}，胜率 ${summary.win_rate}%，盈亏比 ${summary.payoff ?? '—'}。`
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
              : '数据不足'
      const context = trade
        ? `${trade.entry_time.slice(11, 16)} ${trade.symbol} ${trade.direction} ${trade.lots} 手，盈亏 ${trade.return_amount === null ? '待定' : trade.return_amount.toFixed(2)}`
        : ''
      const issues = item.issues.length ? `：${item.issues.join('；')}` : ''
      lines.push(`- 交易 ${item.trade_id} ${context} — **${label}**${issues}${item.comment ? `；${item.comment}` : ''}`)
    }
    lines.push('')
  }
  if (review.tomorrow_rules.length) {
    lines.push('## 明日规则')
    for (const rule of review.tomorrow_rules) lines.push(`- ${rule}`)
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
