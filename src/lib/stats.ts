export const JOURNAL_TIME_ZONE = 'Asia/Shanghai'

export function monthBounds(month: string): { start: string; end: string } {
  const [year, monthNumber] = month.split('-').map(Number)
  const nextMonth = monthNumber === 12 ? 1 : monthNumber + 1
  const nextYear = monthNumber === 12 ? year + 1 : year
  return { start: `${month}-01`, end: `${nextYear}-${String(nextMonth).padStart(2, '0')}-01` }
}

function zonedParts(date: Date, timeZone: string) {
  // hourCycle 强制 0–23，避免部分 locale 把午夜输出成 "24"。
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date)
  const pick = (type: string) => parts.find((part) => part.type === type)?.value || ''
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
    second: pick('second')
  }
}

/** 交易日志里的日期一律按北京时间理解（entry_time 是不带时区的本地时间文本）。 */
export function journalDateKey(date: Date = new Date(), timeZone = JOURNAL_TIME_ZONE): string {
  const parts = zonedParts(date, timeZone)
  return `${parts.year}-${parts.month}-${parts.day}`
}

export function journalDateTimeKey(date: Date, timeZone = JOURNAL_TIME_ZONE): string {
  const parts = zonedParts(date, timeZone)
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

/** 与 journalDateTimeKey 相同，但保留秒，用于需要精确到秒的开/平仓时间。 */
export function journalDateTimeSecondKey(date: Date, timeZone = JOURNAL_TIME_ZONE): string {
  const parts = zonedParts(date, timeZone)
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`
}

export function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export function shiftDateKey(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

/**
 * “包含 anchor 日期的那一个周期”的闭开区间 [start, end)，按北京时间自然日划分，周从周一起。
 * 服务器本身跑在 UTC：直接用 UTC 的“今天/本周”会偏差 8 小时，凌晨的交易会落进错误的周期。
 */
export function statsPeriodBounds(
  period: string,
  anchorDate: string = journalDateKey()
): { start: string; end: string } | null {
  if (!isValidDateKey(anchorDate)) return null
  if (period === 'day') return { start: anchorDate, end: shiftDateKey(anchorDate, 1) }
  if (period === 'week') {
    const weekday = new Date(`${anchorDate}T00:00:00Z`).getUTCDay()
    const start = shiftDateKey(anchorDate, -((weekday + 6) % 7))
    return { start, end: shiftDateKey(start, 7) }
  }
  if (period === 'month') return monthBounds(anchorDate.slice(0, 7))
  if (period === 'year')
    return { start: `${anchorDate.slice(0, 4)}-01-01`, end: `${Number(anchorDate.slice(0, 4)) + 1}-01-01` }
  return null
}

/**
 * 单笔风险/回报比的口径：
 * 1. 手动填写过的值优先；
 * 2. 未填写但开仓价、平仓价齐全时，按方向自动计算价格变动百分比（空单反号，盈利为正、亏损为负）；
 * 3. 缺少价格时保持 NULL，统计时自动忽略。
 */
export function priceMoveSql(alias = '', decimals = 2): string {
  const p = alias ? `${alias}.` : ''
  return `CASE WHEN ${p}entry_price > 0 AND ${p}exit_price IS NOT NULL THEN ROUND((${p}exit_price - ${p}entry_price) * (CASE WHEN ${p}direction = '空' THEN -1 ELSE 1 END) / ${p}entry_price * 100, ${decimals}) END`
}

export function effectiveRiskRewardSql(alias = ''): string {
  const p = alias ? `${alias}.` : ''
  return `COALESCE(${p}risk_reward_ratio, ${priceMoveSql(alias)})`
}

/**
 * 平均风险/回报比 = 盈利单的平均价格变动幅度 ÷ 亏损单的平均价格变动幅度。
 * 全部单的带符号平均值会正负抵消、没有信息量，所以不采用。
 * 没有盈利单或没有亏损单时结果为 NULL（前端显示「—」）。
 */
export function avgRiskRewardSql(alias = ''): string {
  const move = priceMoveSql(alias, 4)
  const average = (condition: string) =>
    `(SUM(CASE WHEN ${condition} THEN ${move} ELSE 0 END) * 1.0 / NULLIF(SUM(CASE WHEN ${condition} THEN 1 ELSE 0 END), 0))`
  const win = average(`${move} > 0`)
  const loss = average(`${move} < 0`)
  return `ROUND((${win}) / NULLIF(-(${loss}), 0), 2)`
}

/** 网页看板与 MCP get_stats 共用的汇总字段，保证两边口径完全一致。 */
export function tradeSummarySql(alias = ''): string {
  const p = alias ? `${alias}.` : ''
  return `COUNT(*) as total,
    SUM(CASE WHEN ${p}result = '胜' THEN 1 ELSE 0 END) as wins,
    SUM(CASE WHEN ${p}result = '败' THEN 1 ELSE 0 END) as losses,
    SUM(CASE WHEN ${p}result = '平' THEN 1 ELSE 0 END) as breakevens,
    COALESCE(SUM(${p}return_amount), 0) as total_return,
    COALESCE(SUM(${p}lots), 0) as total_lots,
    COALESCE(AVG(${p}return_amount), 0) as expectancy,
    COALESCE(SUM(CASE WHEN ${p}return_amount > 0 THEN ${p}return_amount ELSE 0 END), 0) as gross_profit,
    COALESCE(ABS(SUM(CASE WHEN ${p}return_amount < 0 THEN ${p}return_amount ELSE 0 END)), 0) as gross_loss,
    COALESCE(MAX(${p}return_amount), 0) as best_trade,
    COALESCE(MIN(${p}return_amount), 0) as worst_trade,
    (${avgRiskRewardSql(alias)}) as avg_rr,
    SUM(CASE WHEN ${effectiveRiskRewardSql(alias)} IS NOT NULL THEN 1 ELSE 0 END) as rr_count`
}

/** 由汇总行补出派生指标：胜率、利润因子；空结果（没有任何交易）时各字段归零。金额与手数保留 2 位小数，避免把 20.159999999999997 这种浮点噪音喂给模型。 */
export function finalizeTradeSummary(row: Record<string, any> | null | undefined): Record<string, any> {
  const round2 = (value: number) => Math.round(value * 100) / 100
  const value = (key: string) => round2(Number(row?.[key] ?? 0))
  const total = value('total')
  const grossProfit = value('gross_profit')
  const grossLoss = value('gross_loss')
  const avgRr = row?.avg_rr === null || row?.avg_rr === undefined ? null : Number(row.avg_rr)
  const avgWin = value('wins') ? grossProfit / value('wins') : 0
  const avgLoss = value('losses') ? grossLoss / value('losses') : 0
  return {
    total,
    wins: value('wins'),
    losses: value('losses'),
    breakevens: value('breakevens'),
    total_return: value('total_return'),
    total_lots: value('total_lots'),
    win_rate: total ? Math.round((value('wins') / total) * 10000) / 100 : 0,
    expectancy: value('expectancy'),
    profit_factor: grossLoss > 0 ? Math.round((grossProfit / grossLoss) * 100) / 100 : grossProfit > 0 ? null : 0,
    avg_win: Math.round(avgWin * 100) / 100,
    avg_loss: Math.round(avgLoss * 100) / 100,
    best_trade: value('best_trade'),
    worst_trade: value('worst_trade'),
    avg_rr: avgRr === null ? null : Math.round(avgRr * 100) / 100,
    rr_count: value('rr_count')
  }
}

export function statsPeriodSql(granularity: string): { expression: string; format?: string } | null {
  const formats: Record<string, string> = { day: '%Y-%m-%d', month: '%Y-%m', year: '%Y' }
  if (granularity === 'week') {
    return {
      expression: `strftime('%Y', date(entry_time, '-3 days', 'weekday 4')) || '-W' ||
        printf('%02d', CAST((CAST(strftime('%j', date(entry_time, '-3 days', 'weekday 4')) AS INTEGER) - 1) / 7 + 1 AS INTEGER))`
    }
  }
  return formats[granularity] ? { expression: 'strftime(?, entry_time)', format: formats[granularity] } : null
}
