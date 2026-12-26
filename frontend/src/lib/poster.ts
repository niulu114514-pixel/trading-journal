import {
  buildEquityPoints,
  computeDrawdownStats,
  computeLosingStreak,
  filterTradesInRange,
  type EquityGranularity,
  type EquityPoint,
  type EquityRange,
  type EquityTrade
} from './equity'
import { monthLabel } from './dashboard-export'
import type { DashboardExportBlock, DashboardImageKind, DashboardImageOptions } from './dashboard-export'

export type PosterThemeName = 'light' | 'dark'

export interface PosterExportOptions extends DashboardImageOptions {
  kind: DashboardImageKind
  theme: PosterThemeName
  title: string
  hideAmounts: boolean
  capital: number | null
  markToday: boolean
  /** 盈亏日历多选月份（YYYY-MM 数组）；为空时回退使用 month 字段。 */
  calendarMonths?: string[]
  /** 报告币种：USD 用原始美元金额，CNY 用汇率折算后的人民币金额；缺省为 USD。 */
  currency?: 'USD' | 'CNY'
  /** 金额前缀货币符号（人民币传 ¥）；USD 为空时保持 USD 报告原样式不变。 */
  currencySymbol?: string
}

export function nextMonthKeyOf(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

/** 解析多选日历月份：去重、升序（时间先后）、过滤非法格式；未传时回退单月 month。 */
export function resolveCalendarMonths(input: { month?: string; calendarMonths?: string[] }): string[] {
  const raw =
    input.calendarMonths && input.calendarMonths.length ? input.calendarMonths : input.month ? [input.month] : []
  const valid = raw.filter((m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m))
  return [...new Set(valid)].sort()
}

/**
 * 把选中的月份按「连续月份段」分组，供一次 API 拉取一段的日序列，避免多月重复请求或 limit 超限。
 * 返回 from（含，YYYY-MM-01）与 to（不含，下月初）以及精确天数 limit（≤366）。
 */
export function monthSpanBounds(months: string[]): Array<{ from: string; to: string; limit: number }> {
  const sorted = [...new Set(months.filter((m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m)))].sort()
  if (!sorted.length) return []
  const monthIndex = (key: string) => {
    const [y, m] = key.split('-').map(Number)
    return y * 12 + (m - 1)
  }
  const runs: string[][] = [[sorted[0]]]
  for (let i = 1; i < sorted.length; i++) {
    if (monthIndex(sorted[i]) === monthIndex(sorted[i - 1]) + 1) runs[runs.length - 1].push(sorted[i])
    else runs.push([sorted[i]])
  }
  return runs.map((run) => {
    const from = `${run[0]}-01`
    const to = `${nextMonthKeyOf(run[run.length - 1])}-01`
    const [y1, m1] = from.split('-').map(Number)
    const [y2, m2] = to.split('-').map(Number)
    const limit = Math.round((Date.UTC(y2, m2 - 1, 1) - Date.UTC(y1, m1 - 1, 1)) / 86400000)
    return { from, to, limit: Math.min(366, Math.max(31, limit)) }
  })
}

/** 多月展示短标签：同一年 6 个内显示「2026年10、11、12月」，更多显示「2026年1–12月（共N个月）」。 */
export function calendarMonthsLabel(monthsInput: string[]): string {
  const list = resolveCalendarMonths({ calendarMonths: monthsInput })
  if (!list.length) return '—'
  if (list.length === 1) return monthLabel(list[0])
  const y0 = list[0].split('-')[0]
  const sameYear = list.every((m) => m.startsWith(`${y0}-`))
  if (sameYear) {
    if (list.length <= 6) return `${y0}年${list.map((m) => Number(m.split('-')[1])).join('、')}月`
    return `${y0}年${Number(list[0].split('-')[1])}–${Number(list[list.length - 1].split('-')[1])}月（共${list.length}个月）`
  }
  if (list.length <= 3) return list.map((m) => monthLabel(m)).join('、')
  return `${monthLabel(list[0])} 至 ${monthLabel(list[list.length - 1])}（共${list.length}个月）`
}

export interface PosterSeriesItem {
  period: string
  trades: number
  wins: number
  losses: number
  total_return: number
}

export interface PosterSymbolStat {
  symbol: string
  trades: number
  wins: number
  total_return: number
}

export interface PosterData {
  trades: EquityTrade[]
  series: PosterSeriesItem[]
  /** 人民币报告右上角展示的汇率口径说明；USD 报告不传。 */
  rateLabel?: string
}

export interface ThemePalette {
  pageBg: string
  cardBg: string
  softBg: string
  border: string
  borderSoft: string
  text: string
  text2: string
  muted: string
  accent: string
  accentSoft: string
  profit: string
  loss: string
  profitText: string
  lossText: string
  profitSoft: string
  lossSoft: string
  grid: string
  zeroLine: string
  emptyCellBg: string
  outCellText: string
  shadow: string
}

export const POSTER_THEMES: Record<PosterThemeName, ThemePalette> = {
  light: {
    pageBg: '#f3f2ed',
    cardBg: '#ffffff',
    softBg: '#f8f7f3',
    border: '#e6e3d9',
    borderSoft: '#efece4',
    text: '#1a241f',
    text2: '#4f5e56',
    muted: '#87928b',
    accent: '#2f5d8a',
    accentSoft: '#eaf1f8',
    profit: '#139864',
    loss: '#d64545',
    profitText: '#0f8054',
    lossText: '#c23838',
    profitSoft: '#e7f5ef',
    lossSoft: '#fcecec',
    grid: '#eef0eb',
    zeroLine: '#b7c2ba',
    emptyCellBg: '#f6f6f2',
    outCellText: '#bfc5c0',
    shadow: 'rgba(26, 36, 31, 0.06)'
  },
  dark: {
    pageBg: '#0c1118',
    cardBg: '#141b25',
    softBg: '#192230',
    border: '#253142',
    borderSoft: '#1f2938',
    text: '#edf3fa',
    text2: '#aab8c7',
    muted: '#738397',
    accent: '#5ea3f7',
    accentSoft: '#1b2d45',
    profit: '#26c984',
    loss: '#f46262',
    profitText: '#3ddc97',
    lossText: '#ff7878',
    profitSoft: '#123529',
    lossSoft: '#3a1c22',
    grid: '#202b3a',
    zeroLine: '#3b4b60',
    emptyCellBg: '#171f2a',
    outCellText: '#3d4a5a',
    shadow: 'rgba(0, 0, 0, 0.25)'
  }
}

export const RANGE_LABELS: Record<EquityRange, string> = {
  all: '全部时间',
  ytd: '今年以来',
  '90d': '近 90 天',
  '30d': '近 30 天'
}

export const GRANULARITY_LABELS: Record<EquityGranularity, string> = {
  day: '按日累计',
  trade: '按笔累计'
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '')
  const num = parseInt(clean, 16)
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255]
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0')
  return `#${c(r)}${c(g)}${c(b)}`
}

/** 两个 hex 颜色按 t∈[0,1] 线性混合，返回明确 hex（避免 html-to-image 解析 color-mix 失败导致发灰）。 */
export function mixHex(from: string, to: string, t: number): string {
  const clamped = Math.max(0, Math.min(1, t))
  const [r1, g1, b1] = hexToRgb(from)
  const [r2, g2, b2] = hexToRgb(to)
  return rgbToHex(r1 + (r2 - r1) * clamped, g1 + (g2 - g1) * clamped, b1 + (b2 - b1) * clamped)
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((value) => {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  const [light, dark] = l1 >= l2 ? [l1, l2] : [l2, l1]
  return (light + 0.05) / (dark + 0.05)
}

export interface CalendarCellColors {
  bg: string
  border: string
  day: string
  value: string
  sub: string
}

/**
 * 计算日历格子配色：按盈亏强度从浅到深混合，并自动在「白字」与「深色字」之间选择高对比度组合，
 * 保证深绿格白字清晰、浅绿格深绿字清晰，所有格子互不串色。
 */
export function calendarCellPalette(
  amount: number | null | undefined,
  maxAbs: number,
  themeName: PosterThemeName
): CalendarCellColors {
  const theme = POSTER_THEMES[themeName]
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) {
    return {
      bg: theme.emptyCellBg,
      border: theme.emptyCellBg,
      day: theme.text2,
      value: theme.text2,
      sub: theme.text2
    }
  }
  const num = Number(amount)
  if (num === 0 || !maxAbs || maxAbs <= 0) {
    return {
      bg: theme.emptyCellBg,
      border: theme.borderSoft,
      day: theme.text2,
      value: theme.text2,
      sub: theme.muted
    }
  }
  const ratio = Math.max(0, Math.min(1, Math.abs(num) / maxAbs))
  // 最小强度也保留 0.14，最大到 0.96 深色。
  const strength = 0.14 + Math.pow(ratio, 0.85) * 0.82
  const base = num > 0 ? theme.profit : theme.loss
  const bg = mixHex(theme.cardBg, base, strength)
  // 不论深/浅主题：背景偏深用白字，背景偏浅（亮色最高档）一律用深墨色字，比较两者对比度取更优解。
  const darkInk = num > 0 ? '#030d08' : '#120404'
  const whiteContrast = contrastRatio(bg, '#ffffff')
  const darkContrast = contrastRatio(bg, darkInk)
  const useWhite = whiteContrast >= darkContrast
  const textColor = useWhite ? '#ffffff' : darkInk
  return {
    bg,
    border: mixHex(theme.cardBg, base, Math.min(0.98, strength + 0.1)),
    day: textColor,
    value: textColor,
    sub: textColor
  }
}

/** 图例色阶（5 档，固定强度比例，供头部与底部色带复用）。 */
export function legendSwatches(themeName: PosterThemeName): string[] {
  const theme = POSTER_THEMES[themeName]
  return [
    mixHex(theme.cardBg, theme.loss, 0.9),
    mixHex(theme.cardBg, theme.loss, 0.25),
    theme.emptyCellBg,
    mixHex(theme.cardBg, theme.profit, 0.25),
    mixHex(theme.cardBg, theme.profit, 0.9)
  ]
}

export interface EquitySummary {
  scopedTrades: EquityTrade[]
  points: EquityPoint[]
  count: number
  net: number
  wins: number
  losses: number
  winRate: number
  grossProfit: number
  grossLoss: number
  profitFactor: number | null
  payoff: number | null
  expectancy: number
  avgWin: number
  avgLoss: number
  bestTrade: number
  worstTrade: number
  totalLots: number
  drawdown: ReturnType<typeof computeDrawdownStats>
  streak: ReturnType<typeof computeLosingStreak>
  underwaterText: string
  firstDate: string
  lastDate: string
}

export function computeEquitySummary(
  trades: EquityTrade[],
  range: EquityRange,
  granularity: EquityGranularity,
  now = new Date()
): EquitySummary {
  const scoped = filterTradesInRange(trades, range, now).filter(
    (trade) => trade.return_amount !== null && trade.return_amount !== undefined
  )
  const points = buildEquityPoints(scoped, granularity)
  const net = points.length ? points[points.length - 1].value : 0
  let wins = 0
  let losses = 0
  let grossProfit = 0
  let grossLoss = 0
  let bestTrade = 0
  let worstTrade = 0
  let totalLots = 0
  for (const trade of scoped) {
    const amount = Number(trade.return_amount || 0)
    if (amount > 0) {
      wins += 1
      grossProfit += amount
    } else if (amount < 0) {
      losses += 1
      grossLoss += Math.abs(amount)
    }
    if (amount > bestTrade) bestTrade = amount
    if (amount < worstTrade) worstTrade = amount
    totalLots += Number(trade.lots || 0)
  }
  const count = scoped.length
  const avgWin = wins ? grossProfit / wins : 0
  const avgLoss = losses ? grossLoss / losses : 0
  const drawdown = computeDrawdownStats(points)
  const streak = computeLosingStreak(points)
  const underwaterText =
    granularity === 'trade'
      ? drawdown.longestPoints
        ? `${drawdown.longestPoints} 笔`
        : '—'
      : drawdown.longestDays
        ? `${drawdown.longestDays} 天`
        : drawdown.longestPoints
          ? '不到 1 天'
          : '—'
  return {
    scopedTrades: scoped,
    points,
    count,
    net,
    wins,
    losses,
    winRate: count ? (wins / count) * 100 : 0,
    grossProfit,
    grossLoss,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : null,
    payoff: avgLoss > 0 ? avgWin / avgLoss : null,
    expectancy: count ? net / count : 0,
    avgWin,
    avgLoss,
    bestTrade,
    worstTrade,
    totalLots,
    drawdown,
    streak,
    underwaterText,
    firstDate: points[0]?.date || scoped[0]?.entry_time?.slice(0, 10) || '—',
    lastDate: points[points.length - 1]?.date || scoped[scoped.length - 1]?.entry_time?.slice(0, 10) || '—'
  }
}

export interface CalendarSummary {
  net: number
  tradedDays: number
  totalTrades: number
  wins: number
  losses: number
  winDays: number
  lossDays: number
  dayWinRate: number
  avgDaily: number
  bestDay: { date: string; value: number } | null
  worstDay: { date: string; value: number } | null
  maxAbs: number
}

export function computeCalendarSummary(series: PosterSeriesItem[]): CalendarSummary {
  let net = 0
  let totalTrades = 0
  let wins = 0
  let losses = 0
  let winDays = 0
  let lossDays = 0
  let maxAbs = 1
  let bestDay: { date: string; value: number } | null = null
  let worstDay: { date: string; value: number } | null = null
  for (const item of series) {
    const value = Number(item.total_return || 0)
    net += value
    totalTrades += Number(item.trades || 0)
    wins += Number(item.wins || 0)
    losses += Number(item.losses || 0)
    if (value > 0) winDays += 1
    else if (value < 0) lossDays += 1
    if (Math.abs(value) > maxAbs) maxAbs = Math.abs(value)
    if (!bestDay || value > bestDay.value) bestDay = { date: item.period, value }
    if (!worstDay || value < worstDay.value) worstDay = { date: item.period, value }
  }
  const tradedDays = series.length
  return {
    net,
    tradedDays,
    totalTrades,
    wins,
    losses,
    winDays,
    lossDays,
    dayWinRate: tradedDays ? (winDays / tradedDays) * 100 : 0,
    avgDaily: tradedDays ? net / tradedDays : 0,
    bestDay,
    worstDay,
    maxAbs
  }
}

export function computeSymbolRows(trades: EquityTrade[], limit = 8): PosterSymbolStat[] {
  const map = new Map<string, PosterSymbolStat>()
  for (const trade of trades) {
    const symbol = String(trade.symbol || '—')
    const row = map.get(symbol) || { symbol, trades: 0, wins: 0, total_return: 0 }
    row.trades += 1
    const amount = Number(trade.return_amount || 0)
    if (amount > 0) row.wins += 1
    row.total_return += amount
    map.set(symbol, row)
  }
  return [...map.values()]
    .sort((a, b) => Math.abs(b.total_return) - Math.abs(a.total_return) || b.trades - a.trades)
    .slice(0, limit)
}

/**
 * 单调三次 Hermite 样条路径（Fritsch–Carlson 限制切线，保证曲线平滑但绝不产生过冲假高点/假低点）。
 * 返回 SVG path d 字符串（C 三次贝塞尔段）。
 */
export function buildSmoothPath(coords: Array<[number, number]>): string {
  const pts: Array<[number, number]> = []
  for (const pt of coords) {
    if (!pts.length || Math.abs(pt[0] - pts[pts.length - 1][0]) > 0.01) pts.push(pt)
  }
  const n = pts.length
  const f = (v: number) => Math.round(v * 100) / 100
  if (!n) return ''
  if (n === 1) return `M${f(pts[0][0])},${f(pts[0][1])}`
  if (n === 2) return `M${f(pts[0][0])},${f(pts[0][1])}L${f(pts[1][0])},${f(pts[1][1])}`

  const dx: number[] = []
  const slopes: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const h = pts[i + 1][0] - pts[i][0]
    dx.push(h)
    slopes.push((pts[i + 1][1] - pts[i][1]) / (h || 1))
  }
  const tangents: number[] = [slopes[0]]
  for (let i = 1; i < n - 1; i++) {
    const prev = slopes[i - 1]
    const next = slopes[i]
    tangents.push(prev * next <= 0 ? 0 : (prev + next) / 2)
  }
  tangents.push(slopes[n - 2])

  for (let i = 0; i < n - 1; i++) {
    const s = slopes[i]
    if (Math.abs(s) < 1e-9) {
      tangents[i] = 0
      tangents[i + 1] = 0
      continue
    }
    const a = tangents[i] / s
    const b = tangents[i + 1] / s
    const norm = a * a + b * b
    if (norm > 9) {
      const tau = 3 / Math.sqrt(norm)
      tangents[i] = tau * a * s
      tangents[i + 1] = tau * b * s
    }
  }

  let path = `M${f(pts[0][0])},${f(pts[0][1])}`
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i]
    const x1 = pts[i][0] + h / 3
    const y1 = pts[i][1] + (tangents[i] * h) / 3
    const x2 = pts[i + 1][0] - h / 3
    const y2 = pts[i + 1][1] - (tangents[i + 1] * h) / 3
    path += `C${f(x1)},${f(y1)} ${f(x2)},${f(y2)} ${f(pts[i + 1][0])},${f(pts[i + 1][1])}`
  }
  return path
}

/**
 * 海报收益曲线纵轴刻度：全部为正时不向负半轴扩展（避免 0 下方多出 -1k 空白），
 * 刻度步长取 1/1.5/2/2.5/3/4/5/6/8 × 10^n 的整齐数字，轴标签用千分位逗号显示精确值。
 */
export function posterYScale(values: number[], intervals = 5): { min: number; max: number; ticks: number[] } {
  const finite = values.filter((v) => Number.isFinite(v))
  const lo = finite.length ? Math.min(0, ...finite) : 0
  let hi = finite.length ? Math.max(0, ...finite) : 1
  if (hi - lo < 0.01) hi = lo + 1
  const rawMin = lo < 0 ? lo - (hi - lo) * 0.06 : 0
  const rawMax = hi > 0 ? hi + (hi - Math.min(0, lo)) * 0.06 : 1
  const rough = (rawMax - rawMin) / intervals
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(rough, 1e-6))))
  const candidates = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]
  let step = 10 * mag
  for (const c of candidates) {
    if (c * mag >= rough - 1e-9) {
      step = Number((c * mag).toFixed(8))
      break
    }
  }
  const minTick = rawMin < 0 ? Math.floor(rawMin / step) * step : 0
  const maxTick = Math.ceil(rawMax / step) * step
  const ticks: number[] = []
  const decimals = Math.max(0, -Math.floor(Math.log10(step)) + 1)
  for (let i = 0; i < 30; i++) {
    const v = Number((minTick + i * step).toFixed(decimals))
    if (v > maxTick + step / 100) break
    ticks.push(v)
  }
  return { min: minTick, max: maxTick, ticks }
}

export function formatYTick(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

export function defaultPosterTitle(
  kind: string,
  blocks: DashboardExportBlock[],
  monthText: string,
  monthsCount = 1
): string {
  const selected =
    kind === 'all' ? (['overview', 'equity', 'calendar', 'symbols', 'insights'] as DashboardExportBlock[]) : blocks
  if (selected.length === 1) {
    if (selected[0] === 'equity') return '收益曲线复盘'
    if (selected[0] === 'calendar') return monthsCount > 6 ? `${monthsCount} 个月盈亏日历` : `${monthText} 盈亏日历`
    if (selected[0] === 'overview') return '绩效指标概览'
    if (selected[0] === 'symbols') return '品种表现分析'
    return '交易复盘洞察'
  }
  return '交易绩效报告'
}
