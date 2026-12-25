export interface McpInsightTrade {
  id?: number
  direction?: string | null
  entry_time?: string | null
  return_amount?: number | string | null
  timeframe?: string | null
  trade_type?: string | null
  market_cycle?: string | null
  patterns?: string | null
  exit_type?: string | null
}

interface GroupStat {
  label: string
  trades: number
  wins: number
  win_rate: number
  total_return: number
}

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const SESSIONS = [
  { label: '凌晨 00–06', from: 0, to: 6 },
  { label: '上午 06–12', from: 6, to: 12 },
  { label: '下午 12–18', from: 12, to: 18 },
  { label: '晚间 18–24', from: 18, to: 24 }
]
const TAG_FIELDS = [
  ['timeframe', '时间级别'],
  ['patterns', '交易形态'],
  ['trade_type', '交易类型'],
  ['market_cycle', '市场周期'],
  ['exit_type', '出场方式']
] as const

const round2 = (value: number) => Math.round(value * 100) / 100
const TIME_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/

function parseEntryTime(text: string): { weekday: number; hour: number } | null {
  const match = TIME_TEXT.exec(text)
  if (!match) return null
  const [, year, month, day, hour = '0'] = match
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
  return { weekday: (date.getUTCDay() + 6) % 7, hour: Number(hour) }
}

function summarize(label: string, rows: Array<{ amount: number }>): GroupStat {
  let wins = 0
  let total = 0
  for (const row of rows) {
    if (row.amount > 0) wins += 1
    total += row.amount
  }
  return {
    label,
    trades: rows.length,
    wins,
    win_rate: rows.length ? Math.round((wins / rows.length) * 10000) / 100 : 0,
    total_return: round2(total)
  }
}

function splitTags(value: string | null | undefined): string[] {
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

/**
 * 与网页看板「复盘洞察」同口径的统计：方向、星期、时段、连续战绩、盈亏比与标签表现。
 * 仅统计已有 return_amount 的交易；未填结果的不计入。
 */
export function computeMcpInsights(trades: McpInsightTrade[], top = 10) {
  const rows = trades
    .filter(
      (trade) =>
        trade.return_amount !== null &&
        trade.return_amount !== undefined &&
        Number.isFinite(Number(trade.return_amount))
    )
    .map((trade) => ({
      id: Number(trade.id || 0),
      direction: String(trade.direction || '').trim() || '未知',
      entry_time: String(trade.entry_time || ''),
      amount: Number(trade.return_amount),
      timeframe: trade.timeframe,
      patterns: trade.patterns,
      trade_type: trade.trade_type,
      market_cycle: trade.market_cycle,
      exit_type: trade.exit_type
    }))
    .sort((left, right) => left.entry_time.localeCompare(right.entry_time) || left.id - right.id)

  const directionGroups = new Map<string, Array<{ amount: number }>>()
  const weekdayGroups = new Map<string, Array<{ amount: number }>>()
  const sessionGroups = new Map<string, Array<{ amount: number }>>()
  for (const row of rows) {
    const directionGroup = directionGroups.get(row.direction) || []
    directionGroup.push(row)
    directionGroups.set(row.direction, directionGroup)

    const parsed = parseEntryTime(row.entry_time)
    if (parsed) {
      const weekday = WEEKDAYS[parsed.weekday] || '未知'
      const weekdayGroup = weekdayGroups.get(weekday) || []
      weekdayGroup.push(row)
      weekdayGroups.set(weekday, weekdayGroup)

      const session = SESSIONS.find((item) => parsed.hour >= item.from && parsed.hour < item.to)
      if (session) {
        const sessionGroup = sessionGroups.get(session.label) || []
        sessionGroup.push(row)
        sessionGroups.set(session.label, sessionGroup)
      }
    }
  }

  let grossWin = 0
  let grossLoss = 0
  let winCount = 0
  let lossCount = 0
  let maxWin = 0
  let maxLoss = 0
  let winRun = 0
  let lossRun = 0
  let currentType: 'win' | 'loss' | null = null
  let currentCount = 0
  for (const row of rows) {
    if (row.amount > 0) {
      grossWin += row.amount
      winCount += 1
      winRun += 1
      lossRun = 0
      maxWin = Math.max(maxWin, winRun)
      currentType = 'win'
      currentCount = winRun
    } else if (row.amount < 0) {
      grossLoss += Math.abs(row.amount)
      lossCount += 1
      lossRun += 1
      winRun = 0
      maxLoss = Math.max(maxLoss, lossRun)
      currentType = 'loss'
      currentCount = lossRun
    } else {
      winRun = 0
      lossRun = 0
      currentType = null
      currentCount = 0
    }
  }

  const avgWin = winCount ? grossWin / winCount : 0
  const avgLoss = lossCount ? grossLoss / lossCount : 0
  const tags: Record<string, GroupStat[]> = {}
  for (const [key, label] of TAG_FIELDS) {
    const groups = new Map<string, Array<{ amount: number }>>()
    for (const row of rows) {
      for (const value of splitTags(row[key])) {
        const bucket = groups.get(value) || []
        bucket.push(row)
        groups.set(value, bucket)
      }
    }
    tags[label] = [...groups.entries()]
      .map(([value, bucket]) => ({ ...summarize(value, bucket), label: value }))
      .sort((left, right) => right.trades - left.trades || right.total_return - left.total_return)
      .slice(0, Math.max(1, top))
  }

  return {
    total: rows.length,
    directions: [...directionGroups.entries()].map(([label, bucket]) => summarize(label, bucket)),
    weekdays: WEEKDAYS.map((label) => summarize(label, weekdayGroups.get(label) || [])),
    sessions: SESSIONS.map((session) => summarize(session.label, sessionGroups.get(session.label) || [])),
    streaks: { max_win: maxWin, max_loss: maxLoss, current_type: currentType, current_count: currentCount },
    payoff: {
      avg_win: round2(avgWin),
      avg_loss: round2(avgLoss),
      payoff_ratio: lossCount && avgLoss > 0 ? Math.round((avgWin / avgLoss) * 100) / 100 : null
    },
    tags
  }
}
