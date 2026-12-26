/** 当日 K 线自动绘图：纯数据几何计算（可单测）+ Canvas 全天大图 + 图下交易明细表。 */
import {
  locateBarForBeijingTime,
  resolveBeijingTimes,
  wallClockToEpochSeconds,
  type TimeAlignMode
} from '../../../src/lib/market-time'

export interface ChartBar {
  time: string
  open: number
  high: number
  low: number
  close: number
  volume?: number | null
}

export interface ChartTradePoint {
  id: number
  direction: string
  entry_time: string
  exit_time?: string | null
  entry_price?: number | null
  exit_price?: number | null
  return_amount?: number | null
  lots?: number | null
  result?: string | null
  review?: string | null
}

export interface KlineChartDrawInput {
  date: string
  symbol: string
  interval: string
  sourceSymbol?: string
  isProxy?: boolean
  bars: ChartBar[]
  warmupBars?: ChartBar[]
  trades?: ChartTradePoint[]
  /** 是否放大交易时段（默认 false 画全天完整走势）。 */
  focusTrades?: boolean
  /** 时区对齐模式：默认 mt5_auto 将 MT5 墙钟按冬令时+6h/夏令时+5h 换算为北京时间。 */
  timeAlignMode?: TimeAlignMode
}

const UP_COLOR = '#e5484d' // 阳线红（国内习惯）
const DOWN_COLOR = '#16a34a' // 阴线绿
const MA5_COLOR = '#f59e0b'
const MA20_COLOR = '#2563eb'

export function intervalLabel(interval: string): string {
  const map: Record<string, string> = {
    '1min': '1分钟',
    '5min': '5分钟',
    '15min': '15分钟',
    '30min': '30分钟',
    '1h': '1小时'
  }
  return map[interval] || interval
}

/** 简单移动平均序列；不足周期的位置返回 null。 */
export function computeSma(values: number[], period: number): Array<number | null> {
  const result: Array<number | null> = []
  let sum = 0
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i]
    if (i >= period) sum -= values[i - period]
    result.push(i >= period - 1 ? Number((sum / period).toFixed(6)) : null)
  }
  return result
}

/** 美观的价格刻度步长（1 / 2 / 2.5 / 5 × 10^n）。 */
export function nicePriceStep(range: number, targetCount = 6): number {
  if (!Number.isFinite(range) || range <= 0) return 1
  const raw = range / Math.max(1, targetCount)
  const mag = 10 ** Math.floor(Math.log10(raw))
  const norm = raw / mag
  let factor = 1
  if (norm > 5) factor = 10
  else if (norm > 2.5) factor = 5
  else if (norm > 2) factor = 2.5
  else if (norm > 1) factor = 2
  return factor * mag
}

/** 均匀挑选时间轴刻度索引，保证包含首尾。 */
export function pickTickIndices(count: number, maxTicks = 9): number[] {
  if (count <= 0) return []
  if (count <= maxTicks) return Array.from({ length: count }, (_, i) => i)
  const step = (count - 1) / (maxTicks - 1)
  const indices = new Set<number>()
  for (let k = 0; k < maxTicks; k += 1) indices.add(Math.round(k * step))
  indices.add(0)
  indices.add(count - 1)
  return [...indices].sort((a, b) => a - b)
}

/** 找到不晚于指定时间（精确到分）的最后一根 K 线下标；必须同交易日，找不到返回 null。 */
export function findBarIndexForTime(barTimes: string[], timeText: string | null | undefined): number | null {
  const text = String(timeText || '').trim()
  if (!text) return null
  const targetDay = text.slice(0, 10)
  const targetMinute = text.slice(0, 16).replace('T', ' ')
  let lo = 0,
    hi = barTimes.length - 1,
    ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const key = barTimes[mid].slice(0, 16)
    if (key <= targetMinute) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  if (ans < 0 || barTimes[ans].slice(0, 10) !== targetDay) return null
  return ans
}

export function intervalMinutes(interval: string): number {
  const map: Record<string, number> = { '1min': 1, '5min': 5, '15min': 15, '30min': 30, '1h': 60 }
  return map[interval] || 5
}

/** 计算聚焦交易时段后的可视窗口（startIndex 为相对于 dayBars 的下标，含左右背景 K 线）。 */
export function selectFocusWindow(
  dayBars: ChartBar[],
  trades: ChartTradePoint[],
  focusTrades: boolean,
  interval: string
): { start: number; count: number } {
  const total = dayBars.length
  if (!total || !focusTrades || !trades.length) return { start: 0, count: total }
  const barTimes = dayBars.map((b) => b.time)
  const indices: number[] = []
  for (const t of trades) {
    const ei = findBarIndexForTime(barTimes, t.entry_time)
    if (ei !== null) indices.push(ei)
    const xi = findBarIndexForTime(barTimes, t.exit_time)
    if (xi !== null) indices.push(xi)
  }
  if (!indices.length) return { start: 0, count: total }
  const minIdx = Math.min(...indices),
    maxIdx = Math.max(...indices)
  const stepMin = intervalMinutes(interval)
  const padBars = Math.max(4, Math.round(50 / Math.max(1, stepMin)))
  let start = Math.max(0, minIdx - padBars),
    end = Math.min(total - 1, maxIdx + padBars)
  // 窗口至少展示约 50 根 K 线（若全天不足 50 根则全展示），保证单时段放大后仍然自然。
  const minWindow = Math.min(total, Math.max(30, Math.min(60, Math.round(240 / Math.max(1, stepMin)))))
  if (end - start + 1 < minWindow) {
    const mid = Math.floor((start + end) / 2)
    start = Math.max(0, mid - Math.floor(minWindow / 2))
    end = Math.min(total - 1, start + minWindow - 1)
    start = Math.max(0, end - minWindow + 1)
  }
  return { start, count: end - start + 1 }
}

export interface LabelBoxInput {
  x: number
  y: number
  w: number
  h: number
  /** 候选垂直偏移（相对于 x, y），按优先顺序排列。 */
  dy: number[]
  minY: number
  maxY: number
}

function boxesOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
  gap: number
): boolean {
  return !(a.x + a.w + gap < b.x || b.x + b.w + gap < a.x || a.y + a.h + gap < b.y || b.y + b.h + gap < a.y)
}

/** 贪心避免标签矩形互相重叠：按优先级尝试垂直偏移，返回每个标签最终左上角 y 坐标。 */
export function resolveLabelYPositions(items: LabelBoxInput[], gap = 3): number[] {
  const placed: Array<{ x: number; y: number; w: number; h: number }> = []
  const order = items.map((item, index) => ({ item, index })).sort((a, b) => a.item.x - b.item.x || a.index - b.index)
  const result = new Array<number>(items.length)
  for (const { item, index } of order) {
    const clampY = (y: number) => Math.max(item.minY, Math.min(item.maxY - item.h, y))
    const candidates = item.dy.map((dy) => clampY(item.y + dy))
    // 固定偏移都被占满时，从标记点附近按行距向上下逐行搜索空位，覆盖整个绘图区高度。
    const span = Math.max(1, item.maxY - item.minY - item.h)
    const stepY = item.h + gap
    for (let offset = stepY; offset <= span; offset += stepY) {
      candidates.push(clampY(item.y - offset), clampY(item.y + offset))
    }
    let chosenY = candidates[0]
    let found = false
    for (const candidateY of candidates) {
      const rect = { x: item.x, y: candidateY, w: item.w, h: item.h }
      if (!placed.some((p) => boxesOverlap(p, rect, gap))) {
        chosenY = candidateY
        found = true
        break
      }
    }
    if (!found) {
      // 极端密集超出可容纳行数时，放到最下方空位（仍尽量不越界）。
      const bottoms = placed.map((p) => p.y + p.h + gap)
      chosenY = clampY(bottoms.length ? Math.max(...bottoms) : item.minY)
    }
    placed.push({ x: item.x, y: chosenY, w: item.w, h: item.h })
    result[index] = chosenY
  }
  return result
}

function formatAxisPrice(value: number, step: number): string {
  const decimals = step >= 100 ? 0 : step >= 10 ? 1 : step >= 1 ? 2 : step >= 0.1 ? 3 : 5
  return value.toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

export interface ResolvedTradeMarker {
  seq: number
  trade: ChartTradePoint
  isLong: boolean
  entryBeijing: string
  exitBeijing: string | null
  entryIndex: number
  entryFraction: number
  exitIndex: number | null
  exitFraction: number | null
  entryYPrice: number
  exitYPrice: number | null
  approxEntry: boolean
  approxExit: boolean
  holdSeconds: number | null
}

export interface UnlocatedChartTrade {
  trade: ChartTradePoint
  reason: string
}

export interface MarkerResolution {
  markers: ResolvedTradeMarker[]
  unlocated: UnlocatedChartTrade[]
  offsetHours: number
  totalCount: number
}

/**
 * 将交易点位解析到 K 线坐标：
 * - 先按 MT5 墙钟换算成北京时间（含 review 秒级时间补全），再精确定位到对应 bar 及柱内秒级比例；
 * - 超出 K 线范围或落在缺柱休市区间的交易记入 unlocated，绝不硬贴到相邻 bar；
 * - 成交价落在 K 线高低价附近容差内时按精确价位定位，否则贴该根 K 线上下沿（approx=true 空心序号圆区分）。
 */
export function resolveChartMarkers(
  bars: ChartBar[],
  trades: ChartTradePoint[],
  options: { interval: string; timeAlignMode?: TimeAlignMode; isProxy?: boolean }
): MarkerResolution {
  const intervalMin = intervalMinutes(options.interval)
  const mode: TimeAlignMode = options.timeAlignMode || 'mt5_auto'
  const sorted = [...(trades || [])]
    .map((t) => ({ trade: t, aligned: resolveBeijingTimes(t, mode) }))
    .sort((a, b) => {
      const ta = a.aligned.entryBeijing || '9999'
      const tb = b.aligned.entryBeijing || '9999'
      return ta.localeCompare(tb) || a.trade.id - b.trade.id
    })

  const markers: ResolvedTradeMarker[] = []
  const unlocated: UnlocatedChartTrade[] = []
  let offsetHours = mode === 'mt5_auto' ? 0 : 0

  for (const { trade, aligned } of sorted) {
    if (mode === 'mt5_auto' && aligned.offsetHours) offsetHours = aligned.offsetHours
    if (!aligned.entryBeijing) {
      unlocated.push({ trade, reason: '缺少可解析的开仓时间' })
      continue
    }
    const entryLoc = locateBarForBeijingTime(bars, aligned.entryBeijing, intervalMin)
    if (!entryLoc) {
      unlocated.push({ trade, reason: '不在当前 K 线时间范围内（可能超出保留期或处于休市）' })
      continue
    }
    const isLong = trade.direction !== '空'
    const eb = bars[entryLoc.index]
    const tol = Math.max(eb.high - eb.low, Math.abs(eb.close) * 0.0004) * 0.8
    const ep = Number(trade.entry_price)
    const hasEp = Number.isFinite(ep) && ep > 0
    const approxEntry = Boolean(options.isProxy) || !hasEp || ep < eb.low - tol || ep > eb.high + tol
    const entryYPrice = approxEntry ? (isLong ? eb.low : eb.high) : ep

    const exitLoc = aligned.exitBeijing ? locateBarForBeijingTime(bars, aligned.exitBeijing, intervalMin) : null
    let exitYPrice: number | null = null
    let approxExit = false
    if (exitLoc) {
      const xb = bars[exitLoc.index]
      const xtol = Math.max(xb.high - xb.low, Math.abs(xb.close) * 0.0004) * 0.8
      const xp = Number(trade.exit_price)
      const hasXp = Number.isFinite(xp) && xp > 0
      approxExit = Boolean(options.isProxy) || !hasXp || xp < xb.low - xtol || xp > xb.high + xtol
      exitYPrice = approxExit ? (isLong ? xb.high : xb.low) : xp
    }

    const eSec = wallClockToEpochSeconds(aligned.entryBeijing)
    const xSec = aligned.exitBeijing ? wallClockToEpochSeconds(aligned.exitBeijing) : null
    const holdSeconds = eSec !== null && xSec !== null && xSec >= eSec ? Math.round(xSec - eSec) : null

    markers.push({
      seq: markers.length + 1,
      trade,
      isLong,
      entryBeijing: aligned.entryBeijing,
      exitBeijing: aligned.exitBeijing,
      entryIndex: entryLoc.index,
      entryFraction: entryLoc.fraction,
      exitIndex: exitLoc ? exitLoc.index : null,
      exitFraction: exitLoc ? exitLoc.fraction : null,
      entryYPrice,
      exitYPrice,
      approxEntry,
      approxExit,
      holdSeconds
    })
  }
  return { markers, unlocated, offsetHours, totalCount: trades?.length || 0 }
}

/** 计算可视窗口：默认当天 00:00–23:59 全天；若交易跨到次日则自动延展覆盖；focusTrades=true 时放大交易时段。 */
export function computeChartWindow(
  bars: ChartBar[],
  markers: ResolvedTradeMarker[],
  date: string,
  focusTrades: boolean,
  interval: string
): { start: number; count: number } {
  const total = bars.length
  if (!total) return { start: 0, count: 0 }
  const dayIndices = bars.map((b, i) => (b.time.slice(0, 10) === date ? i : -1)).filter((i) => i >= 0)
  const dayFirst = dayIndices.length ? dayIndices[0] : 0
  const dayLast = dayIndices.length ? dayIndices[dayIndices.length - 1] : total - 1

  if (!focusTrades || !markers.length) {
    let end = dayLast
    for (const m of markers) {
      const lastIdx = Math.max(m.entryIndex, m.exitIndex ?? m.entryIndex)
      if (lastIdx > end) end = Math.min(total - 1, lastIdx + Math.max(3, Math.round(30 / intervalMinutes(interval))))
    }
    return { start: dayFirst, count: end - dayFirst + 1 }
  }

  const minIdx = Math.min(...markers.map((m) => Math.min(m.entryIndex, m.exitIndex ?? m.entryIndex)))
  const maxIdx = Math.max(...markers.map((m) => Math.max(m.entryIndex, m.exitIndex ?? m.entryIndex)))
  const stepMin = intervalMinutes(interval)
  const pad = Math.max(4, Math.round(45 / Math.max(1, stepMin)))
  let start = Math.max(0, minIdx - pad)
  let end = Math.min(total - 1, maxIdx + pad)
  const minWindow = Math.min(total, Math.max(24, Math.min(90, Math.round(180 / Math.max(1, stepMin)))))
  if (end - start + 1 < minWindow) {
    const mid = Math.floor((start + end) / 2)
    start = Math.max(0, mid - Math.floor(minWindow / 2))
    end = Math.min(total - 1, start + minWindow - 1)
    start = Math.max(0, end - minWindow + 1)
  }
  return { start, count: end - start + 1 }
}

/**
 * 序号圆徽标防重叠排版：以各开仓点外侧为起点上下交替寻找不碰撞位置，返回圆心坐标。
 * 圆心距保证 >= 2r + gap，同时限制在 [minY, maxY] 与 [minX, maxX] 内。
 */
export function planBadgeCenters(
  items: Array<{ x: number; anchorY: number; above: boolean }>,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  radius = 13,
  gap = 5
): Array<{ x: number; y: number }> {
  const placed: Array<{ x: number; y: number }> = []
  const minDist = radius * 2 + gap
  const clampX = (v: number) => Math.max(minX + radius, Math.min(maxX - radius, v))
  const clampY = (v: number) => Math.max(minY + radius, Math.min(maxY - radius, v))
  const step = minDist

  // 预生成由近及远的二维网格候选偏移（dx, dy），保证多点位重叠时自动排成紧凑网格
  const offsets: Array<{ dx: number; dy: number; d: number }> = []
  for (let gx = -14; gx <= 14; gx += 1) {
    for (let gy = -14; gy <= 14; gy += 1) {
      if (gx === 0 && gy === 0) continue
      offsets.push({ dx: gx * step, dy: gy * step, d: Math.hypot(gx, gy) })
    }
  }

  for (const item of items) {
    const baseX = clampX(item.x)
    // 首选位置：沿主方向（多单下/空单上）略微偏外一点点
    const firstY = clampY(item.anchorY + (item.above ? -step * 1.05 : step * 1.05))
    const preferred = { x: baseX, y: firstY }
    if (!placed.some((p) => Math.hypot(p.x - preferred.x, p.y - preferred.y) < minDist)) {
      placed.push(preferred)
      continue
    }

    const candidates: Array<{ x: number; y: number; d: number }> = [{ x: baseX, y: clampY(item.anchorY), d: 0 }]
    for (const o of offsets) {
      const rawY = item.anchorY + o.dy * (item.above ? 1 : 1)
      candidates.push({ x: baseX + o.dx, y: rawY, d: Math.hypot(baseX + o.dx - baseX, rawY - item.anchorY) })
    }
    candidates.sort((a, b) => a.d - b.d)
    let chosen: { x: number; y: number } | null = null
    for (const cand of candidates) {
      const x = clampX(cand.x),
        y = clampY(cand.y)
      if (placed.some((p) => Math.hypot(p.x - x, p.y - y) < minDist - 1e-6)) continue
      chosen = { x, y }
      break
    }
    if (!chosen) {
      // 极端兜底：在底部逐行顺延放置空位
      let yy = minY + radius
      outer: while (yy <= maxY - radius) {
        for (let xx = minX + radius; xx <= maxX - radius; xx += step) {
          if (!placed.some((p) => Math.hypot(p.x - xx, p.y - yy) < minDist - 1e-6)) {
            chosen = { x: xx, y: yy }
            break outer
          }
        }
        yy += step
      }
    }
    placed.push(chosen || { x: baseX, y: clampY(item.anchorY) })
  }
  return placed
}

export interface TableLayoutInfo {
  twoColumns: boolean
  headerH: number
  rowH: number
  rows: number
  bodyH: number
}

export function computeTableLayout(markerCount: number): TableLayoutInfo {
  const twoColumns = markerCount > 14
  const rows = twoColumns ? Math.ceil(Math.max(1, markerCount) / 2) : Math.max(1, markerCount)
  const headerH = 46
  const rowH = twoColumns ? 40 : 42
  return { twoColumns, headerH, rowH, rows, bodyH: headerH + rows * rowH }
}

function fmtTradePrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—'
  const n = Number(v)
  const abs = Math.abs(n)
  const dec = abs >= 10000 ? 1 : abs >= 100 ? 2 : abs >= 10 ? 3 : 5
  return n.toFixed(dec)
}

function fmtDurationShort(sec: number | null): string {
  if (sec === null || sec < 0) return '—'
  if (sec < 60) return `${sec}秒`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  if (m < 60) return s ? `${m}分${s}秒` : `${m}分`
  const h = Math.floor(m / 60)
  return `${h}时${m % 60}分`
}

export interface DrawKlineResult {
  logicalWidth: number
  logicalHeight: number
  locatedCount: number
  unlocatedCount: number
  totalTrades: number
  offsetHours: number
}

const DRAW_SCALE = 1.5

/** 绘制 1920 逻辑宽（导出 2880px 宽超清）全天 K 线 + 开平仓标记 + 图下明细表。 */
export function drawKlineChart(canvas: HTMLCanvasElement, input: KlineChartDrawInput): DrawKlineResult {
  const logicalW = 1920
  const resolution = resolveChartMarkers(input.bars || [], input.trades || [], {
    interval: input.interval,
    timeAlignMode: input.timeAlignMode || 'mt5_auto',
    isProxy: input.isProxy
  })
  const { markers, unlocated, offsetHours, totalCount } = resolution
  const win = computeChartWindow(input.bars || [], markers, input.date, Boolean(input.focusTrades), input.interval)
  const allBars = input.bars || []
  const bars = allBars.slice(win.start, win.start + win.count)
  const barStartOffset = win.start

  const left = 48,
    right = logicalW - 128,
    plotW = right - left,
    priceTop = 132
  let maxVol = 0
  for (const b of bars) maxVol = Math.max(maxVol, Number(b.volume || 0))
  const hasVolume = maxVol > 0
  const priceBottom = hasVolume ? 872 : 956
  const volTop = 900,
    volBottom = 1008
  const timeAxisY = (hasVolume ? volBottom : priceBottom) + 34
  const tableTitleY = timeAxisY + 54
  const tableHeadY = tableTitleY + 16
  const tLayout = computeTableLayout(markers.length)
  const tableBottomY = tableHeadY + tLayout.bodyH
  const noteH = unlocated.length ? 36 : 0
  const logicalH = tableBottomY + noteH + 82

  canvas.width = Math.round(logicalW * DRAW_SCALE)
  canvas.height = Math.round(logicalH * DRAW_SCALE)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('当前环境不支持 Canvas 2D')
  ctx.setTransform(DRAW_SCALE, 0, 0, DRAW_SCALE, 0, 0)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, logicalW, logicalH)

  // ===== 1. 顶部标题与图例 =====
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#0f172a'
  ctx.font = '700 30px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
  const modeTitle = input.focusTrades ? '交易时段放大图' : '全天 K 线复盘图'
  ctx.fillText(`${input.date}  ${input.symbol}  ·  ${intervalLabel(input.interval)}  ·  ${modeTitle}`, 48, 48)

  ctx.fillStyle = '#475569'
  ctx.font = '15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
  const alignDesc =
    input.timeAlignMode === 'none'
      ? 'K 线时间：北京时间（未做时区偏移）'
      : `K 线时间：北京时间（MT5 墙钟已按冬+6h/夏+5h 对齐，本图偏移 +${offsetHours || 6}h）`
  const sourceDesc = input.isProxy
    ? `行情源 ${input.sourceSymbol || ''}（ETF 代理仅看方向，买卖标记按时间贴 K 线边缘）`
    : `行情源 ${input.sourceSymbol || input.symbol}（FX 行情 MCP，K 线不落库）`
  ctx.fillText(`${alignDesc} · ${sourceDesc} · 已定位 ${markers.length}/${totalCount} 笔`, 48, 82)

  // 右上双行图例
  const legendX = logicalW - 590
  const drawLegendItem = (lx: number, ly: number, kind: string, text: string, color: string) => {
    ctx.save()
    ctx.fillStyle = color
    ctx.strokeStyle = color
    ctx.lineWidth = 2.5
    if (kind === 'line') {
      ctx.beginPath()
      ctx.moveTo(lx, ly - 5)
      ctx.lineTo(lx + 28, ly - 5)
      ctx.stroke()
    } else if (kind === 'up') {
      ctx.beginPath()
      ctx.moveTo(lx + 8, ly - 15)
      ctx.lineTo(lx + 16, ly)
      ctx.lineTo(lx, ly)
      ctx.closePath()
      ctx.fill()
    } else if (kind === 'down') {
      ctx.beginPath()
      ctx.moveTo(lx + 8, ly)
      ctx.lineTo(lx + 16, ly - 15)
      ctx.lineTo(lx, ly - 15)
      ctx.closePath()
      ctx.fill()
    } else if (kind === 'circle') {
      ctx.beginPath()
      ctx.arc(lx + 8, ly - 7, 6, 0, Math.PI * 2)
      ctx.fillStyle = '#ffffff'
      ctx.fill()
      ctx.strokeStyle = '#334155'
      ctx.lineWidth = 2
      ctx.stroke()
    } else if (kind === 'badgeSolid' || kind === 'badgeHollow') {
      ctx.beginPath()
      ctx.arc(lx + 9, ly - 7, 9, 0, Math.PI * 2)
      ctx.fillStyle = kind === 'badgeSolid' ? '#e5484d' : '#ffffff'
      ctx.fill()
      ctx.strokeStyle = '#e5484d'
      ctx.lineWidth = 2
      ctx.stroke()
    }
    ctx.fillStyle = '#334155'
    ctx.font = '14px -apple-system, "PingFang SC", sans-serif'
    ctx.fillText(text, lx + 26, ly - 2)
    ctx.restore()
  }
  drawLegendItem(legendX, 46, 'line', 'MA5', MA5_COLOR)
  drawLegendItem(legendX + 95, 46, 'line', 'MA20', MA20_COLOR)
  drawLegendItem(legendX + 200, 46, 'up', '多开', UP_COLOR)
  drawLegendItem(legendX + 285, 46, 'down', '空开', DOWN_COLOR)
  drawLegendItem(legendX + 370, 46, 'circle', '平仓', '#334155')
  drawLegendItem(legendX, 86, 'badgeSolid', '实心序号=精确价位', '#e5484d')
  drawLegendItem(legendX + 235, 86, 'badgeHollow', '空心序号=贴边对时', '#e5484d')

  ctx.strokeStyle = '#e2e8f0'
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(48, 108)
  ctx.lineTo(logicalW - 48, 108)
  ctx.stroke()

  // ===== 2. 主图准备 =====
  if (!bars.length) {
    ctx.strokeStyle = '#e2e8f0'
    ctx.strokeRect(left, priceTop, plotW, priceBottom - priceTop)
    ctx.fillStyle = '#64748b'
    ctx.font = '22px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('当前日期没有可绘制的 K 线数据', logicalW / 2, (priceTop + priceBottom) / 2)
    ctx.textAlign = 'left'
    return {
      logicalWidth: logicalW,
      logicalHeight: logicalH,
      locatedCount: 0,
      unlocatedCount: unlocated.length,
      totalTrades: totalCount,
      offsetHours
    }
  }

  const warmup = input.warmupBars || []
  const combinedCloses = [...warmup, ...allBars].map((b) => Number(b.close))
  const ma5All = computeSma(combinedCloses, 5).slice(warmup.length)
  const ma20All = computeSma(combinedCloses, 20).slice(warmup.length)
  const ma5 = ma5All.slice(barStartOffset, barStartOffset + bars.length)
  const ma20 = ma20All.slice(barStartOffset, barStartOffset + bars.length)

  // 仅统计落在可视窗口内的标记
  const barEndExcl = win.start + bars.length
  const visibleMarkers = markers.filter(
    (m) => m.entryIndex + m.entryFraction >= barStartOffset && m.entryIndex + m.entryFraction <= barEndExcl
  )

  // 计算价格上下限（含落在精确价位模式的成交价格）
  let minPrice = Infinity,
    maxPrice = -Infinity
  for (const b of bars) {
    minPrice = Math.min(minPrice, b.low)
    maxPrice = Math.max(maxPrice, b.high)
  }
  for (const arr of [ma5, ma20]) {
    for (const v of arr) {
      if (v === null) continue
      minPrice = Math.min(minPrice, v)
      maxPrice = Math.max(maxPrice, v)
    }
  }
  if (!input.isProxy) {
    for (const m of visibleMarkers) {
      if (!m.approxEntry) {
        minPrice = Math.min(minPrice, m.entryYPrice)
        maxPrice = Math.max(maxPrice, m.entryYPrice)
      }
      if (m.exitYPrice !== null && !m.approxExit) {
        minPrice = Math.min(minPrice, m.exitYPrice)
        maxPrice = Math.max(maxPrice, m.exitYPrice)
      }
    }
  }
  if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice)) {
    minPrice = 0
    maxPrice = 1
  }
  const rawRange = maxPrice - minPrice || Math.max(1e-6, maxPrice * 0.001)
  minPrice -= rawRange * 0.1 // 上方留 10% 给空单标签，下方留 10% 给多单标签，标记不挤在边界
  maxPrice += rawRange * 0.1
  const step = nicePriceStep(maxPrice - minPrice, 8)
  const priceToY = (p: number) => priceBottom - ((p - minPrice) / (maxPrice - minPrice)) * (priceBottom - priceTop)
  const slotW = plotW / bars.length
  const xAtBarPos = (barPos: number) => left + (barPos - barStartOffset) * slotW

  // 网格与价格轴
  ctx.strokeStyle = '#e2e8f0'
  ctx.lineWidth = 1.2
  ctx.strokeRect(left, priceTop, plotW, priceBottom - priceTop)
  if (hasVolume) ctx.strokeRect(left, volTop, plotW, volBottom - volTop)
  ctx.font = '13px ui-monospace, SFMono-Regular, Menlo, monospace'
  const firstGrid = Math.ceil(minPrice / step) * step
  for (let p = firstGrid; p <= maxPrice + 1e-9; p += step) {
    const y = priceToY(p)
    ctx.strokeStyle = '#eef2f7'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(right, y)
    ctx.stroke()
    ctx.fillStyle = '#64748b'
    ctx.fillText(formatAxisPrice(p, step), right + 10, y + 4)
  }

  // 交易时段浅色背景带（直观看到当天主要做单区间）
  if (visibleMarkers.length) {
    const firstPos = Math.min(...visibleMarkers.map((m) => m.entryIndex + m.entryFraction))
    const lastPos = Math.max(
      ...visibleMarkers.map((m) =>
        m.exitIndex !== null && m.exitFraction !== null
          ? m.exitIndex + m.exitFraction
          : m.entryIndex + m.entryFraction + 1
      )
    )
    const bx1 = Math.max(left, xAtBarPos(firstPos) - 8)
    const bx2 = Math.min(right, xAtBarPos(lastPos) + 8)
    ctx.fillStyle = 'rgba(47, 93, 138, 0.055)'
    ctx.fillRect(bx1, priceTop + 1, Math.max(2, bx2 - bx1), priceBottom - priceTop - 1)
    if (bx2 - bx1 >= 130) {
      ctx.fillStyle = 'rgba(47, 93, 138, 0.8)'
      ctx.font = '13px -apple-system, "PingFang SC", sans-serif'
      ctx.fillText('当日交易时段（淡蓝背景）', (bx1 + bx2) / 2 - 76, priceTop + 22)
    }
  }

  // 竖向网格：按自然小时对齐（每 1–2 小时一条，最多约 16 条）
  const hourStep = bars.length > 180 ? 2 : 1
  ctx.textAlign = 'center'
  for (let i = 0; i < bars.length; i += 1) {
    const hh = Number(bars[i].time.slice(11, 13))
    const mm = bars[i].time.slice(14, 16)
    if (mm !== '00' && bars[i].time.slice(11, 16) !== '00:00') continue
    if (hourStep === 2 && hh % 2 !== 0) continue
    const x = left + i * slotW
    ctx.strokeStyle = '#f1f5f9'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(x, priceTop)
    ctx.lineTo(x, hasVolume ? volBottom : priceBottom)
    ctx.stroke()
    ctx.fillStyle = '#475569'
    ctx.font = '13px ui-monospace, monospace'
    const label = bars[i].time.slice(11, 16)
    const textX = Math.min(right - 18, Math.max(left + 18, x))
    ctx.fillText(label, textX, (hasVolume ? volBottom : priceBottom) + 24)
  }
  ctx.textAlign = 'left'

  // 蜡烛与成交量
  const bodyW = Math.max(1.6, Math.min(14, slotW * 0.7))
  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i]
    const up = b.close >= b.open
    const color = up ? UP_COLOR : DOWN_COLOR
    const x = left + (i + 0.5) * slotW
    ctx.strokeStyle = color
    ctx.lineWidth = Math.min(1.6, Math.max(1, bodyW * 0.25))
    ctx.beginPath()
    ctx.moveTo(x, priceToY(b.high))
    ctx.lineTo(x, priceToY(b.low))
    ctx.stroke()
    const yO = priceToY(b.open),
      yC = priceToY(b.close)
    const topY = Math.min(yO, yC),
      h = Math.max(1.2, Math.abs(yC - yO))
    ctx.fillStyle = color
    ctx.fillRect(x - bodyW / 2, topY, bodyW, h)
    if (hasVolume) {
      ctx.globalAlpha = 0.28
      const volH = volBottom - volTop - 8
      const vh = (Number(b.volume || 0) / maxVol) * volH
      ctx.fillRect(x - bodyW / 2, volBottom - vh, bodyW, Math.max(1, vh))
      ctx.globalAlpha = 1
    }
  }

  const drawMa = (arr: Array<number | null>, color: string) => {
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    ctx.beginPath()
    let started = false
    for (let i = 0; i < arr.length; i += 1) {
      const v = arr[i]
      if (v === null) continue
      const x = left + (i + 0.5) * slotW,
        y = priceToY(v)
      if (!started) {
        ctx.moveTo(x, y)
        started = true
      } else ctx.lineTo(x, y)
    }
    ctx.stroke()
  }
  drawMa(ma5, MA5_COLOR)
  drawMa(ma20, MA20_COLOR)

  // ===== 3. 买卖点与序号圆徽标 =====
  const itemCoords = visibleMarkers.map((m) => {
    const eBar = bars[Math.min(bars.length - 1, Math.max(0, m.entryIndex - barStartOffset))]
    const ex = xAtBarPos(m.entryIndex + m.entryFraction)
    const ey = m.approxEntry ? (m.isLong ? priceToY(eBar.low) + 14 : priceToY(eBar.high) - 14) : priceToY(m.entryYPrice)
    let xx: number | null = null,
      xy: number | null = null
    if (m.exitIndex !== null && m.exitYPrice !== null) {
      const xBar = bars[Math.min(bars.length - 1, Math.max(0, m.exitIndex - barStartOffset))]
      xx = xAtBarPos(m.exitIndex + (m.exitFraction ?? 0))
      xy = m.approxExit ? (m.isLong ? priceToY(xBar.high) - 10 : priceToY(xBar.low) + 10) : priceToY(m.exitYPrice)
    }
    return { m, ex, ey, xx, xy, eBar }
  })

  // 持仓连线：先画柔和色带底线，再画虚线
  for (const it of itemCoords) {
    if (it.xx === null || it.xy === null) continue
    ctx.strokeStyle = 'rgba(71, 85, 105, 0.16)'
    ctx.lineWidth = 4
    ctx.beginPath()
    ctx.moveTo(it.ex, it.ey)
    ctx.lineTo(it.xx, it.xy)
    ctx.stroke()

    ctx.strokeStyle = 'rgba(51, 65, 85, 0.7)'
    ctx.lineWidth = 1.4
    ctx.setLineDash([4, 3])
    ctx.beginPath()
    ctx.moveTo(it.ex, it.ey)
    ctx.lineTo(it.xx, it.xy)
    ctx.stroke()
    ctx.setLineDash([])
  }

  // 计算序号圆位置
  const badgeCenters = planBadgeCenters(
    itemCoords.map((it) => ({ x: it.ex, anchorY: it.ey, above: !it.m.isLong })),
    left,
    right,
    priceTop + 26,
    priceBottom - 26,
    13,
    5
  )

  // 先画序号圆引线（压在底部）
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.5)'
  ctx.lineWidth = 1
  itemCoords.forEach((it, idx) => {
    const bc = badgeCenters[idx]
    ctx.beginPath()
    ctx.moveTo(bc.x, bc.y)
    ctx.lineTo(it.ex, it.ey)
    ctx.stroke()
  })

  // 平仓圆点 ○
  for (const it of itemCoords) {
    if (it.xx === null || it.xy === null) continue
    ctx.beginPath()
    ctx.arc(it.xx, it.xy, 5, 0, Math.PI * 2)
    ctx.fillStyle = '#ffffff'
    ctx.fill()
    ctx.strokeStyle = '#1e293b'
    ctx.lineWidth = 2
    ctx.stroke()
  }

  // 开仓三角 ▲/▼（带白描边）
  for (const it of itemCoords) {
    const color = it.m.isLong ? UP_COLOR : DOWN_COLOR
    ctx.beginPath()
    if (it.m.isLong) {
      ctx.moveTo(it.ex, it.ey - 8)
      ctx.lineTo(it.ex + 7, it.ey + 5)
      ctx.lineTo(it.ex - 7, it.ey + 5)
    } else {
      ctx.moveTo(it.ex, it.ey + 8)
      ctx.lineTo(it.ex + 7, it.ey - 5)
      ctx.lineTo(it.ex - 7, it.ey - 5)
    }
    ctx.closePath()
    ctx.fillStyle = color
    ctx.fill()
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 1.2
    ctx.stroke()
  }

  // 序号圆徽标（最后画保证最上层清晰）
  itemCoords.forEach((it, idx) => {
    const bc = badgeCenters[idx]
    const color = it.m.isLong ? UP_COLOR : DOWN_COLOR
    ctx.beginPath()
    ctx.arc(bc.x, bc.y, 13, 0, Math.PI * 2)
    ctx.fillStyle = it.m.approxEntry ? '#ffffff' : color
    ctx.fill()
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    ctx.stroke()

    ctx.fillStyle = it.m.approxEntry ? color : '#ffffff'
    ctx.font = '700 12.5px -apple-system, "Segoe UI", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(it.m.seq), bc.x, bc.y + 0.5)
  })
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'

  if (hasVolume) {
    ctx.fillStyle = '#64748b'
    ctx.font = '12px sans-serif'
    ctx.fillText('成交量', left + 8, volTop + 18)
  }

  // ===== 4. 图下明细表 =====
  const wins = markers.filter((m) => Number(m.trade.return_amount || 0) > 0).length
  const losses = markers.filter((m) => Number(m.trade.return_amount || 0) < 0).length
  const decided = wins + losses
  const winRate = decided ? ((wins / decided) * 100).toFixed(1) : '—'
  const sumRet = markers.reduce((acc, m) => acc + (Number(m.trade.return_amount) || 0), 0)

  ctx.fillStyle = '#0f172a'
  ctx.font = '700 19px -apple-system, "PingFang SC", sans-serif'
  ctx.fillText(
    markers.length
      ? `当日交易明细（共 ${markers.length} 笔 · 序号 1–${markers.length} 与上图圆标一一对应）`
      : '当日交易明细',
    48,
    tableTitleY
  )
  const sumColor = sumRet > 0 ? UP_COLOR : sumRet < 0 ? DOWN_COLOR : '#334155'
  const sumValText = `${sumRet >= 0 ? '+' : ''}${sumRet.toFixed(2)}`
  ctx.font = '700 18px -apple-system, "PingFang SC", sans-serif'
  const valW = ctx.measureText(sumValText).width
  ctx.font = '600 16px -apple-system, "PingFang SC", sans-serif'
  const labelText = `盈利 ${wins} 笔 / 亏损 ${losses} 笔 · 胜率 ${winRate}%   |   合计净盈亏：`
  const labelW = ctx.measureText(labelText).width
  ctx.fillStyle = '#334155'
  ctx.fillText(labelText, logicalW - 48 - valW - labelW, tableTitleY)
  ctx.fillStyle = sumColor
  ctx.font = '700 18px -apple-system, "PingFang SC", sans-serif'
  ctx.fillText(sumValText, logicalW - 48 - valW, tableTitleY)

  const drawCellText = (
    text: string,
    x0: number,
    x1: number,
    y: number,
    opts: { align?: 'left' | 'center' | 'right'; color?: string; font?: string } = {}
  ) => {
    ctx.font = opts.font || '14px ui-monospace, SFMono-Regular, Menlo, "PingFang SC", monospace'
    ctx.fillStyle = opts.color || '#1e293b'
    const align = opts.align || 'center'
    const tx = align === 'left' ? x0 + 8 : align === 'right' ? x1 - 10 : (x0 + x1) / 2
    ctx.textAlign = align
    ctx.textBaseline = 'middle'
    ctx.fillText(text, tx, y)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
  }

  if (!tLayout.twoColumns) {
    // 单栏表格
    const cols = [48, 132, 242, 442, 642, 882, 1122, 1332, 1612, 1872]
    const headers = ['序号', '方向', '开仓时间(北京)', '平仓时间(北京)', '开仓价', '平仓价', '手数', '盈亏', '持仓时长']
    ctx.fillStyle = '#1e293b'
    ctx.fillRect(cols[0], tableHeadY, cols[cols.length - 1] - cols[0], tLayout.headerH)
    headers.forEach((h, i) => {
      drawCellText(h, cols[i], cols[i + 1], tableHeadY + tLayout.headerH / 2, {
        color: '#ffffff',
        font: '600 14.5px -apple-system, "PingFang SC", sans-serif'
      })
    })

    markers.forEach((m, r) => {
      const y0 = tableHeadY + tLayout.headerH + r * tLayout.rowH
      const yc = y0 + tLayout.rowH / 2
      ctx.fillStyle = r % 2 === 0 ? '#f8fafc' : '#ffffff'
      ctx.fillRect(cols[0], y0, cols[cols.length - 1] - cols[0], tLayout.rowH)
      ctx.strokeStyle = '#e2e8f0'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(cols[0], y0 + tLayout.rowH)
      ctx.lineTo(cols[cols.length - 1], y0 + tLayout.rowH)
      ctx.stroke()

      // 序号圆
      const color = m.isLong ? UP_COLOR : DOWN_COLOR
      ctx.beginPath()
      ctx.arc((cols[0] + cols[1]) / 2, yc, 12, 0, Math.PI * 2)
      ctx.fillStyle = m.approxEntry ? '#ffffff' : color
      ctx.fill()
      ctx.strokeStyle = color
      ctx.lineWidth = 1.8
      ctx.stroke()
      ctx.fillStyle = m.approxEntry ? color : '#ffffff'
      ctx.font = '700 12px sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(String(m.seq), (cols[0] + cols[1]) / 2, yc + 0.5)
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'

      drawCellText(m.isLong ? '多' : '空', cols[1], cols[2], yc, {
        color: color,
        font: '700 15px "PingFang SC", sans-serif'
      })
      drawCellText(m.entryBeijing.slice(11), cols[2], cols[3], yc)
      drawCellText(m.exitBeijing ? m.exitBeijing.slice(11) : '未记录', cols[3], cols[4], yc, {
        color: m.exitBeijing ? '#1e293b' : '#94a3b8'
      })
      drawCellText(fmtTradePrice(m.trade.entry_price), cols[4], cols[5], yc)
      drawCellText(m.trade.exit_price ? fmtTradePrice(m.trade.exit_price) : '—', cols[5], cols[6], yc)
      drawCellText(
        m.trade.lots !== null && m.trade.lots !== undefined ? String(m.trade.lots) : '—',
        cols[6],
        cols[7],
        yc
      )
      const ret = m.trade.return_amount
      drawCellText(
        ret === null || ret === undefined ? '—' : `${ret >= 0 ? '+' : ''}${ret.toFixed(2)}`,
        cols[7],
        cols[8],
        yc,
        {
          color: Number(ret) > 0 ? UP_COLOR : Number(ret) < 0 ? DOWN_COLOR : '#64748b',
          font: '700 14.5px ui-monospace, monospace'
        }
      )
      drawCellText(fmtDurationShort(m.holdSeconds), cols[8], cols[9], yc)
    })

    if (!markers.length) {
      ctx.fillStyle = '#f8fafc'
      ctx.fillRect(cols[0], tableHeadY + tLayout.headerH, cols[cols.length - 1] - cols[0], tLayout.rowH)
      drawCellText(
        '当日该品种没有可上图的交易记录',
        cols[0],
        cols[9],
        tableHeadY + tLayout.headerH + tLayout.rowH / 2,
        { color: '#64748b' }
      )
    }
    ctx.strokeStyle = '#cbd5e1'
    ctx.strokeRect(cols[0], tableHeadY, cols[cols.length - 1] - cols[0], tLayout.bodyH)
  } else {
    // 双栏表格：两栏各 885px，左栏 48..933，右栏 987..1872
    const colStarts = [48, 987]
    const localCols = [0, 56, 118, 424, 642, 738, 885]
    const headers = ['序号', '方向', '北京时间 开→平', '入价→出价', '手数', '盈亏']
    const half = Math.ceil(markers.length / 2)
    const groups = [markers.slice(0, half), markers.slice(half)]

    colStarts.forEach((cx, side) => {
      const cols = localCols.map((v) => cx + v)
      ctx.fillStyle = '#1e293b'
      ctx.fillRect(cols[0], tableHeadY, cols[cols.length - 1] - cols[0], tLayout.headerH)
      headers.forEach((h, i) => {
        drawCellText(h, cols[i], cols[i + 1], tableHeadY + tLayout.headerH / 2, {
          color: '#ffffff',
          font: '600 14px -apple-system, "PingFang SC", sans-serif'
        })
      })
      groups[side].forEach((m, r) => {
        const y0 = tableHeadY + tLayout.headerH + r * tLayout.rowH
        const yc = y0 + tLayout.rowH / 2
        ctx.fillStyle = r % 2 === 0 ? '#f8fafc' : '#ffffff'
        ctx.fillRect(cols[0], y0, cols[cols.length - 1] - cols[0], tLayout.rowH)
        ctx.strokeStyle = '#e2e8f0'
        ctx.beginPath()
        ctx.moveTo(cols[0], y0 + tLayout.rowH)
        ctx.lineTo(cols[cols.length - 1], y0 + tLayout.rowH)
        ctx.stroke()

        const color = m.isLong ? UP_COLOR : DOWN_COLOR
        ctx.beginPath()
        ctx.arc((cols[0] + cols[1]) / 2, yc, 11.5, 0, Math.PI * 2)
        ctx.fillStyle = m.approxEntry ? '#ffffff' : color
        ctx.fill()
        ctx.strokeStyle = color
        ctx.lineWidth = 1.8
        ctx.stroke()
        ctx.fillStyle = m.approxEntry ? color : '#ffffff'
        ctx.font = '700 11.5px sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(String(m.seq), (cols[0] + cols[1]) / 2, yc + 0.5)
        ctx.textAlign = 'left'
        ctx.textBaseline = 'alphabetic'

        drawCellText(m.isLong ? '多' : '空', cols[1], cols[2], yc, {
          color,
          font: '700 14.5px "PingFang SC", sans-serif'
        })
        const et = m.entryBeijing.slice(11)
        const xt = m.exitBeijing ? m.exitBeijing.slice(11) : '--:--:--'
        drawCellText(`${et}→${xt}`, cols[2], cols[3], yc, { font: '13.5px ui-monospace, monospace' })
        drawCellText(
          `${fmtTradePrice(m.trade.entry_price)}→${m.trade.exit_price ? fmtTradePrice(m.trade.exit_price) : '—'}`,
          cols[3],
          cols[4],
          yc,
          {
            font: '13.5px ui-monospace, monospace'
          }
        )
        drawCellText(
          m.trade.lots !== null && m.trade.lots !== undefined ? String(m.trade.lots) : '—',
          cols[4],
          cols[5],
          yc,
          {
            font: '13.5px ui-monospace, monospace'
          }
        )
        const ret = m.trade.return_amount
        drawCellText(
          ret === null || ret === undefined ? '—' : `${ret >= 0 ? '+' : ''}${ret.toFixed(2)}`,
          cols[5],
          cols[6],
          yc,
          {
            color: Number(ret) > 0 ? UP_COLOR : Number(ret) < 0 ? DOWN_COLOR : '#64748b',
            font: '700 14px ui-monospace, monospace'
          }
        )
      })
      ctx.strokeStyle = '#cbd5e1'
      ctx.strokeRect(cols[0], tableHeadY, cols[cols.length - 1] - cols[0], tLayout.bodyH)
    })
  }

  let footY = tableBottomY + 34
  if (unlocated.length) {
    const ids = unlocated
      .slice(0, 10)
      .map((u) => u.trade.id)
      .join(', ')
    ctx.fillStyle = '#b45309'
    ctx.font = '14px -apple-system, "PingFang SC", sans-serif'
    ctx.fillText(
      `注：另有 ${unlocated.length} 笔交易未上图（原始 ID：${ids}${unlocated.length > 10 ? ' 等' : ''}）——开仓时间超出当前 K 线范围或处于休市，可切换时区对齐模式或更大周期核对。`,
      48,
      footY
    )
    footY += 30
  }

  ctx.fillStyle = '#64748b'
  ctx.font = '13px -apple-system, "PingFang SC", sans-serif'
  const timeFoot =
    input.timeAlignMode === 'none'
      ? '表内时刻与 K 线时间轴一致（未偏移）'
      : `表内时刻为北京时间（已将 MT5 墙钟 +${offsetHours || 6}h 换算；原始 MT5 时间见交易详情）`
  ctx.fillText(`说明：表内序号圆颜色对应多空方向（红多 / 绿空），空心圆表示报价基差贴边；${timeFoot}。`, 48, footY)

  return {
    logicalWidth: logicalW,
    logicalHeight: logicalH,
    locatedCount: markers.length,
    unlocatedCount: unlocated.length,
    totalTrades: totalCount,
    offsetHours: offsetHours || (input.timeAlignMode === 'none' ? 0 : 6)
  }
}
