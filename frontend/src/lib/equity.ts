/**
 * 收益曲线的纯计算部分：范围筛选、按日 / 按笔累计、回撤与连亏统计、坐标刻度。
 * 不依赖 Vue 与 DOM，既供图表组件使用，也可以直接在测试里验证。
 */

export interface EquityTrade {
  id: number
  symbol: string
  direction: string
  lots: number
  entry_time: string
  return_amount: number | null
  result: string | null
  timeframe?: string | null
  trade_type?: string | null
  market_cycle?: string | null
  patterns?: string | null
  exit_type?: string | null
}

export type EquityGranularity = 'day' | 'trade'
export type EquityRange = 'all' | 'ytd' | '90d' | '30d'

export interface EquityPoint {
  /** 仅用于排序和计算间隔的毫秒数：由北京时间的年月日时分直接构造，不做时区换算。 */
  time: number
  /** YYYY-MM-DD */
  date: string
  /** 截至该点的累计盈亏 */
  value: number
  /** 该点自身的盈亏：按日为当日合计，按笔为单笔 */
  change: number
  trades: number
  wins: number
  losses: number
  /** 相对此前最高点的回撤，恒不大于 0 */
  drawdown: number
  /** 按笔模式下对应的原交易 */
  trade?: EquityTrade
}

export interface DrawdownStats {
  /** 最大回撤金额（跌幅，不小于 0） */
  maxAmount: number
  /** 发生最大回撤之前的累计高点，即这段回撤是从多少钱上跌下来的 */
  maxPeak: number
  peakDate: string | null
  troughDate: string | null
  /** 最长的一次回撤期：从高点到重新创出新高（未修复则统计到最后一个点）的天数 */
  longestDays: number
  /** 同一段回撤期内的数据点数：按日是交易日数，按笔是交易笔数。日内交易回撤的天数是 0，只能靠它体现长短。 */
  longestPoints: number
  longestRecovered: boolean
  longestStartDate: string | null
}

export interface LosingStreak {
  count: number
  amount: number
  endDate: string | null
}

export interface Tick {
  value: number
  label: string
}

const DAY_MS = 86400000
// 金额保留 2 位小数，小于半分钱的差异只可能来自浮点误差。
const EPSILON = 0.005
const TIME_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function pad(number: number): string {
  return String(number).padStart(2, '0')
}

/**
 * 库里的 entry_time 是不带时区的北京时间文本（`YYYY-MM-DD HH:mm`，历史数据可能带秒）。
 * 直接交给 `new Date()` 解析时各浏览器行为不一致，所以按分量自行构造；
 * 得到的毫秒数只在同一批文本之间做减法，日期差因此不受服务器时区影响。
 */
export function journalTimeMillis(text: string | null | undefined): number {
  const match = text ? TIME_TEXT.exec(text) : null
  if (!match) return Number.NaN
  const [, year, month, day, hour = '0', minute = '0', second = '0'] = match
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
}

function dateKey(time: number): string {
  return new Date(time).toISOString().slice(0, 10)
}

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 所选范围的起点（含）。近 30 天 / 近 90 天都把今天算在内，以浏览器本地日期为准，与盈亏日历一致。 */
export function rangeStartDate(range: EquityRange, now: Date = new Date()): string | null {
  if (range === 'all') return null
  if (range === 'ytd') return `${now.getFullYear()}-01-01`
  const days = range === '30d' ? 29 : 89
  return localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days))
}

export function filterTradesInRange(trades: EquityTrade[], range: EquityRange, now: Date = new Date()): EquityTrade[] {
  const start = rangeStartDate(range, now)
  if (!start) return trades
  const startMs = journalTimeMillis(start)
  return trades.filter((trade) => journalTimeMillis(trade.entry_time) >= startMs)
}

function isResultReady(trade: EquityTrade): boolean {
  const amount = trade.return_amount
  // Number(null) 是 0，必须先排除空值，否则还没出结果的交易会被当成保本单计入曲线。
  return (
    amount !== null &&
    amount !== undefined &&
    Number.isFinite(Number(amount)) &&
    !Number.isNaN(journalTimeMillis(trade.entry_time))
  )
}

/**
 * 把交易按时间顺序累计成曲线上的点。曲线从 0 起步：起点不计入返回值，由图表在第一个点的位置补画。
 * 还没有结果或时间无法识别的交易不参与，否则累计值会在这些位置报出偏低的权益。
 */
export function buildEquityPoints(trades: EquityTrade[], granularity: EquityGranularity): EquityPoint[] {
  const ordered = trades
    .filter(isResultReady)
    .map((trade) => ({ trade, time: journalTimeMillis(trade.entry_time), amount: Number(trade.return_amount) }))
    .sort((left, right) => left.time - right.time || left.trade.id - right.trade.id)

  const points: EquityPoint[] = []
  let cumulative = 0
  let current: EquityPoint | null = null

  for (const item of ordered) {
    const key = dateKey(item.time)
    // 按日：同一天的交易并成一个点；按笔：每一笔自成一个点。
    if (!current || granularity === 'trade' || current.date !== key) {
      current = { time: item.time, date: key, value: 0, change: 0, trades: 0, wins: 0, losses: 0, drawdown: 0 }
      if (granularity === 'trade') current.trade = item.trade
      points.push(current)
    }
    cumulative = round2(cumulative + item.amount)
    current.value = cumulative
    current.change = round2(current.change + item.amount)
    current.trades += 1
    if (item.amount > EPSILON) current.wins += 1
    else if (item.amount < -EPSILON) current.losses += 1
  }

  // 起点的权益是 0，所以回撤从此前的最高累计值（含 0）算起。
  let peak = 0
  for (const point of points) {
    point.drawdown = round2(Math.min(0, point.value - peak))
    if (point.value > peak) peak = point.value
  }
  return points
}

function daysBetween(from: number, to: number): number {
  return Math.round((to - from) / DAY_MS)
}

/** 最大回撤与最长回撤期可能来自不同的回撤段，所以分别记录。并列时保留先出现的那一段。 */
export function computeDrawdownStats(points: EquityPoint[]): DrawdownStats {
  const stats: DrawdownStats = {
    maxAmount: 0,
    maxPeak: 0,
    peakDate: null,
    troughDate: null,
    longestDays: 0,
    longestPoints: 0,
    longestRecovered: true,
    longestStartDate: null
  }
  if (!points.length) return stats

  // 起点的权益是 0，第一笔亏损同样构成回撤；peakIndex 为 -1 表示高点就是起点。
  let peak = 0
  let peakIndex = -1
  let peakTime = points[0].time
  let peakDate = points[0].date
  let trough = 0
  let troughDate = peakDate
  let underwater = false

  const settle = (endIndex: number, recovered: boolean) => {
    const amount = round2(peak - trough)
    if (amount > stats.maxAmount) {
      stats.maxAmount = amount
      stats.maxPeak = peak
      stats.peakDate = peakDate
      stats.troughDate = troughDate
    }
    const days = Math.max(0, daysBetween(peakTime, points[endIndex].time))
    // 天数相同时（例如全部发生在同一天）改比点数，保证按笔模式下也能分出长短。
    if (days > stats.longestDays || (days === stats.longestDays && endIndex - peakIndex > stats.longestPoints)) {
      stats.longestDays = days
      stats.longestPoints = endIndex - peakIndex
      stats.longestRecovered = recovered
      stats.longestStartDate = peakDate
    }
  }

  for (let index = 0; index < points.length; index += 1) {
    const point = points[index]
    if (!underwater) {
      if (point.value < peak - EPSILON) {
        underwater = true
        trough = point.value
        troughDate = point.date
      } else if (point.value > peak) {
        peak = point.value
        peakIndex = index
        peakTime = point.time
        peakDate = point.date
      }
      continue
    }
    if (point.value < trough) {
      trough = point.value
      troughDate = point.date
    }
    // 回到前高就算修复：此时回撤已经归零，不需要超过前高。
    if (point.value >= peak - EPSILON) {
      settle(index, true)
      underwater = false
      if (point.value > peak) {
        peak = point.value
        peakIndex = index
        peakTime = point.time
        peakDate = point.date
      }
    }
  }
  if (underwater) settle(points.length - 1, false)
  return stats
}

/** 最长连续亏损：按笔为连续亏损的交易数，按日为连续亏损的交易日数（以当日合计为准）。 */
export function computeLosingStreak(points: EquityPoint[]): LosingStreak {
  const worst: LosingStreak = { count: 0, amount: 0, endDate: null }
  let count = 0
  let amount = 0
  let endDate: string | null = null
  for (const point of points) {
    if (point.change < -EPSILON) {
      count += 1
      amount = round2(amount + point.change)
      endDate = point.date
    } else {
      count = 0
      amount = 0
      endDate = null
    }
    if (count > worst.count) {
      worst.count = count
      worst.amount = amount
      worst.endDate = endDate
    }
  }
  return worst
}

function niceStep(raw: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const normalized = raw / magnitude
  const factor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10
  return factor * magnitude
}

/** 把范围向外取整到“好看的”刻度，刻度之间恰好是 1 / 2 / 2.5 / 5 × 10ⁿ，避免出现 3.7 这种轴标签。 */
export function niceTicks(min: number, max: number, targetCount = 5): { min: number; max: number; ticks: number[] } {
  let lo = Math.min(min, max)
  let hi = Math.max(min, max)
  if (hi - lo < EPSILON) {
    if (Math.abs(lo) < EPSILON) {
      lo = -1
      hi = 1
    } else if (lo > 0) {
      hi = lo * 2
      lo = 0
    } else {
      lo *= 2
      hi = 0
    }
  }
  const step = niceStep((hi - lo) / Math.max(1, targetCount - 1))
  // 刻度的小数位跟着步长走（2.5 × 10ⁿ 会多出一位），否则 0.25 这样的步长会被四舍五入成 0.3。
  const stepText = String(step)
  const decimals = stepText.includes('e')
    ? Math.max(0, -Number(stepText.split('e')[1]))
    : (stepText.split('.')[1] || '').length
  const start = Math.floor(lo / step) * step
  const end = Math.ceil(hi / step) * step
  const ticks: number[] = []
  // 用序号乘步长而不是逐步累加，避免 0.1 + 0.2 这类浮点误差进入轴标签。
  for (let index = 0; index < 1000; index += 1) {
    const value = Number((start + index * step).toFixed(decimals))
    if (value > end + step / 2) break
    ticks.push(value)
  }
  return { min: start, max: end, ticks }
}

function utcParts(time: number) {
  const date = new Date(time)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth(), day: date.getUTCDate(), weekday: date.getUTCDay() }
}

type TimeStep = {
  days: number
  unit: 'day' | 'week' | 'month' | 'year'
  count: number
  label: 'day' | 'month' | 'year'
}

const TIME_STEPS: TimeStep[] = [
  { days: 1, unit: 'day', count: 1, label: 'day' },
  { days: 2, unit: 'day', count: 2, label: 'day' },
  { days: 7, unit: 'week', count: 1, label: 'day' },
  { days: 14, unit: 'week', count: 2, label: 'day' },
  { days: 30.44, unit: 'month', count: 1, label: 'month' },
  { days: 91.31, unit: 'month', count: 3, label: 'month' },
  { days: 182.62, unit: 'month', count: 6, label: 'month' },
  { days: 365.25, unit: 'year', count: 1, label: 'year' }
]

/** 第一个落在日历边界（整点日 / 周一 / 月初 / 年初）且不早于 from 的时刻。 */
function alignUp(from: number, step: TimeStep): number {
  const parts = utcParts(from)
  if (step.unit === 'day') {
    return Date.UTC(parts.year, parts.month, parts.day + ((step.count - (parts.day % step.count)) % step.count))
  }
  if (step.unit === 'week') {
    const offset = (parts.weekday + 6) % 7
    return Date.UTC(parts.year, parts.month, parts.day - offset + (offset === 0 ? 0 : 7))
  }
  if (step.unit === 'month') {
    const month = parts.month + ((step.count - (parts.month % step.count)) % step.count)
    // 当月的 1 日可能早于 from，这时要顺延到下一个边界。
    return Date.UTC(parts.year, month, 1) < from
      ? Date.UTC(parts.year, month + step.count, 1)
      : Date.UTC(parts.year, month, 1)
  }
  return parts.month === 0 && parts.day === 1 ? Date.UTC(parts.year, 0, 1) : Date.UTC(parts.year + 1, 0, 1)
}

function advance(time: number, step: TimeStep): number {
  const parts = utcParts(time)
  if (step.unit === 'day') return Date.UTC(parts.year, parts.month, parts.day + step.count)
  if (step.unit === 'week') return Date.UTC(parts.year, parts.month, parts.day + 7 * step.count)
  if (step.unit === 'month') return Date.UTC(parts.year, parts.month + step.count, 1)
  return Date.UTC(parts.year + 1, 0, 1)
}

/** 每种标签至少要占的横向像素（标签宽度加留白），用来决定刻度能排多密。 */
const MIN_TICK_GAP: Record<TimeStep['label'], number> = { day: 72, month: 56, year: 64 }
// 按笔模式的横轴标签是交易序号，最多五六位数字。
const MIN_INDEX_GAP = 50

/** 按时间轴取刻度：在放得下的前提下取最密的一档，跨度小的标到日，跨度大的标到月或年，标签始终落在日历边界上。 */
export function timeTicks(from: number, to: number, plotWidth: number): Array<{ time: number; label: string }> {
  const span = Math.max(0, to - from)
  const step =
    TIME_STEPS.find((candidate) => (span / DAY_MS / candidate.days + 1) * MIN_TICK_GAP[candidate.label] <= plotWidth) ||
    TIME_STEPS[TIME_STEPS.length - 1]
  const ticks: Array<{ time: number; label: string }> = []
  const start = alignUp(from, step)
  // 跨度很短时刻度可能一个都对不齐，这时至少把起点标出来，避免横轴空着。
  if (start > to) {
    const parts = utcParts(from)
    return [{ time: from, label: `${pad(parts.month + 1)}-${pad(parts.day)}` }]
  }
  for (let time = start; time <= to && ticks.length < 50; time = advance(time, step)) {
    const parts = utcParts(time)
    const label =
      step.label === 'year'
        ? String(parts.year)
        : step.label === 'month'
          ? `${parts.year}-${pad(parts.month + 1)}`
          : `${pad(parts.month + 1)}-${pad(parts.day)}`
    ticks.push({ time, label })
  }
  return ticks
}

/** 按笔模式的横轴是交易序号，等距取“好看的”间隔（10 / 20 / 50 …）。 */
export function indexTicks(count: number, plotWidth: number): Array<{ index: number; label: string }> {
  if (count <= 0) return []
  const room = Math.max(1, Math.floor(plotWidth / MIN_INDEX_GAP) - 1)
  const step = Math.max(1, niceStep((count - 1) / room))
  const ticks: Array<{ index: number; label: string }> = []
  // 从最后一笔向前排：总笔数是最有信息的刻度，宁可不标第 1 笔也要标出它。
  for (let index = count; index >= 1 && ticks.length < 50; index -= step) {
    ticks.unshift({ index, label: String(index) })
  }
  // 最左边的刻度如果离第 1 笔太近会挤在一起，直接改成 1。
  const leftmost = ticks[0]
  if (leftmost && leftmost.index > 1 && leftmost.index - 1 < step / 2) {
    ticks[0] = { index: 1, label: '1' }
  }
  return ticks
}

/** 与看板其它位置一致的带符号金额。 */
export function formatSigned(value: number): string {
  const rounded = round2(Number(value) || 0)
  // -0 没有意义，统一显示成 +0.00。
  return `${rounded > 0 ? '+' : rounded < 0 ? '-' : '+'}${Math.abs(rounded).toFixed(2)}`
}

/** 坐标轴上的紧凑金额：绝对值上千后改用 k，避免长数字把绘图区挤没。 */
export function formatAxis(value: number): string {
  const rounded = round2(value)
  const magnitude = Math.abs(rounded)
  if (magnitude >= 10000) return `${Math.round(rounded / 1000)}k`
  if (magnitude >= 1000) return `${Number((rounded / 1000).toFixed(1))}k`
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(Math.abs(rounded) < 10 ? 1 : 0)
}
