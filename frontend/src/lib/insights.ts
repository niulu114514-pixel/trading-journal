/**
 * 看板洞察的纯计算：方向、星期、时段、标签表现、盈亏分布、连续战绩与月度趋势。
 * 登录看板与公开分享页共用，全部基于已出结果的交易列表计算。
 */

export interface InsightTrade {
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

export interface GroupStat {
  key: string
  label: string
  trades: number
  wins: number
  winRate: number
  total_return: number
}

export interface HistogramBin {
  label: string
  from: number
  to: number
  count: number
  tone: 'profit' | 'loss' | 'flat'
}

export interface MonthlyStat {
  key: string
  label: string
  fullLabel: string
  trades: number
  total_return: number
}

export interface StreakStats {
  maxWin: number
  maxLoss: number
  currentType: 'win' | 'loss' | null
  currentCount: number
}

export interface TradeInsights {
  directions: GroupStat[]
  weekdays: GroupStat[]
  sessions: GroupStat[]
  tags: Record<string, GroupStat[]>
  histogram: HistogramBin[]
  streaks: StreakStats
  monthly: MonthlyStat[]
}

export const TAG_FIELDS: Array<{ key: keyof InsightTrade & string; label: string }> = [
  { key: 'timeframe', label: '时间级别' },
  { key: 'patterns', label: '交易形态' },
  { key: 'trade_type', label: '交易类型' },
  { key: 'market_cycle', label: '市场周期' },
  { key: 'exit_type', label: '出场方式' }
]

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const SESSION_BUCKETS = [
  { key: '00-06', label: '凌晨 00–06', from: 0, to: 6 },
  { key: '06-12', label: '上午 06–12', from: 6, to: 12 },
  { key: '12-18', label: '下午 12–18', from: 12, to: 18 },
  { key: '18-24', label: '晚间 18–24', from: 18, to: 24 }
]
const TIME_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/

function closed(trades: InsightTrade[]): Array<InsightTrade & { amount: number }> {
  return trades
    .map((trade) => ({ trade, amount: Number(trade.return_amount) }))
    .filter(
      ({ trade, amount }) =>
        trade.return_amount !== null && trade.return_amount !== undefined && Number.isFinite(amount)
    )
    .map(({ trade, amount }) => ({ ...trade, amount }))
}

export function parseEntryTime(
  text: string | null | undefined
): { year: number; month: number; day: number; hour: number; weekday: number } | null {
  const match = text ? TIME_TEXT.exec(text) : null
  if (!match) return null
  const [, year, month, day, hour = '0'] = match
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
  return {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    weekday: (date.getUTCDay() + 6) % 7
  }
}

function summarize(key: string, label: string, rows: Array<InsightTrade & { amount: number }>): GroupStat {
  let wins = 0
  let total = 0
  for (const row of rows) {
    if (row.amount > 0) wins += 1
    total += row.amount
  }
  return {
    key,
    label,
    trades: rows.length,
    wins,
    winRate: rows.length ? (wins / rows.length) * 100 : 0,
    total_return: Math.round(total * 100) / 100
  }
}

function groupBy(
  rows: Array<InsightTrade & { amount: number }>,
  keyOf: (row: InsightTrade & { amount: number }) => string | null,
  labels: Record<string, string>
) {
  const groups = new Map<string, Array<InsightTrade & { amount: number }>>()
  for (const row of rows) {
    const values = keyOf(row)
    if (!values) continue
    const bucket = groups.get(values) || []
    bucket.push(row)
    groups.set(values, bucket)
  }
  return Object.entries(labels).map(([key, label]) => summarize(key, label, groups.get(key) || []))
}

function splitTags(value: unknown): string[] {
  if (!value) return []
  return [
    ...new Set(
      String(value)
        .split(/[,，、]/)
        .map((part) => part.trim())
        .filter(Boolean)
    )
  ]
}

function compactAmount(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 10000) return `${(value / 1000).toFixed(abs >= 100000 ? 0 : 1)}k`
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function boundaryLabel(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 10000) return `${(value / 1000).toFixed(abs >= 100000 ? 0 : 1)}k`
  if (Number.isInteger(value)) return String(value)
  return String(Number(value.toFixed(2)))
}

function niceStep(raw: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)))
  const normalized = raw / magnitude
  const factor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10
  return factor * magnitude
}

/** 以 0 为中心、步长取整的盈亏区间分布：区间数 2–6 个，标签整洁，适合横向条形展示。 */
function buildHistogram(rows: Array<InsightTrade & { amount: number }>): HistogramBin[] {
  if (!rows.length) return []
  const amounts = rows.map((row) => row.amount)
  const maxAbs = Math.max(...amounts.map((value) => Math.abs(value)))
  if (maxAbs === 0) return [{ label: '0', from: 0, to: 0, count: rows.length, tone: 'flat' }]
  const step = niceStep(maxAbs / 3)
  const half = Math.max(1, Math.ceil(maxAbs / step))
  const binCount = half * 2
  const bins: HistogramBin[] = Array.from({ length: binCount }, (_, index) => {
    const from = Number((-half * step + step * index).toFixed(4))
    const to = Number((-half * step + step * (index + 1)).toFixed(4))
    return {
      label: `${boundaryLabel(from)} ~ ${boundaryLabel(to)}`,
      from,
      to,
      count: 0,
      tone: from >= 0 ? 'profit' : to <= 0 ? 'loss' : 'flat'
    }
  })
  for (const amount of amounts) {
    let index = Math.floor((amount + half * step) / step)
    if (index >= binCount) index = binCount - 1
    if (index < 0) index = 0
    bins[index].count += 1
  }
  return bins
}

function buildStreaks(rows: Array<InsightTrade & { amount: number }>): StreakStats {
  let maxWin = 0
  let maxLoss = 0
  let currentType: 'win' | 'loss' | null = null
  let currentCount = 0
  let winRun = 0
  let lossRun = 0
  const ordered = [...rows].sort((left, right) => {
    const timeCompare = String(left.entry_time || '').localeCompare(String(right.entry_time || ''))
    return timeCompare || left.id - right.id
  })
  for (const row of ordered) {
    if (row.amount > 0) {
      winRun += 1
      lossRun = 0
      currentType = 'win'
      currentCount = winRun
      maxWin = Math.max(maxWin, winRun)
    } else if (row.amount < 0) {
      lossRun += 1
      winRun = 0
      currentType = 'loss'
      currentCount = lossRun
      maxLoss = Math.max(maxLoss, lossRun)
    } else {
      winRun = 0
      lossRun = 0
      currentType = null
      currentCount = 0
    }
  }
  return { maxWin, maxLoss, currentType, currentCount }
}

function buildMonthly(rows: Array<InsightTrade & { amount: number }>): MonthlyStat[] {
  const months = new Map<string, { trades: number; total: number }>()
  for (const row of rows) {
    const parsed = parseEntryTime(row.entry_time)
    if (!parsed) continue
    const key = `${parsed.year}-${String(parsed.month).padStart(2, '0')}`
    const current = months.get(key) || { trades: 0, total: 0 }
    current.trades += 1
    current.total += row.amount
    months.set(key, current)
  }
  return [...months.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(-12)
    .map(([key, value]) => {
      const [year, month] = key.split('-')
      return {
        key,
        label: `${Number(month)}月`,
        fullLabel: `${year}年${Number(month)}月`,
        trades: value.trades,
        total_return: Math.round(value.total * 100) / 100
      }
    })
}

export function computeTradeInsights(trades: InsightTrade[]): TradeInsights {
  const rows = closed(trades)
  const directions = groupBy(rows, (row) => row.direction || '未知', { 多: '做多', 空: '做空' })
  const weekdays = groupBy(
    rows,
    (row) => {
      const parsed = parseEntryTime(row.entry_time)
      return parsed ? String(parsed.weekday) : null
    },
    Object.fromEntries(WEEKDAY_LABELS.map((label, index) => [String(index), label]))
  )
  const sessions = groupBy(
    rows,
    (row) => {
      const parsed = parseEntryTime(row.entry_time)
      if (!parsed) return null
      const bucket = SESSION_BUCKETS.find((item) => parsed.hour >= item.from && parsed.hour < item.to)
      return bucket?.key || null
    },
    Object.fromEntries(SESSION_BUCKETS.map((bucket) => [bucket.key, bucket.label]))
  )

  const tags: Record<string, GroupStat[]> = {}
  for (const field of TAG_FIELDS) {
    const groups = new Map<string, Array<InsightTrade & { amount: number }>>()
    for (const row of rows) {
      for (const value of splitTags(row[field.key])) {
        const bucket = groups.get(value) || []
        bucket.push(row)
        groups.set(value, bucket)
      }
    }
    tags[field.key] = [...groups.entries()]
      .map(([value, bucket]) => summarize(value, value, bucket))
      .sort((left, right) => right.trades - left.trades || right.total_return - left.total_return)
  }

  return {
    directions,
    weekdays,
    sessions,
    tags,
    histogram: buildHistogram(rows),
    streaks: buildStreaks(rows),
    monthly: buildMonthly(rows)
  }
}
