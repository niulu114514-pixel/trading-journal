/** 当日 K 线自动绘图：纯数据几何计算（可单测）+ Canvas 蜡烛图渲染（含买卖点开平仓标记）。 */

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
  /** 是否聚焦到当天交易发生的时段（前后留约 1 小时背景），避免 2 小时交易被挤在 24 小时宽度里。 */
  focusTrades?: boolean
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

/** 把 K 线与交易点位画到 canvas 上（输出 1.5 倍像素密度的高清 PNG 画布）。 */
export function drawKlineChart(canvas: HTMLCanvasElement, input: KlineChartDrawInput): void {
  const logicalW = 1280,
    logicalH = 880,
    scale = 1.5
  canvas.width = Math.round(logicalW * scale)
  canvas.height = Math.round(logicalH * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.save()
  ctx.scale(scale, scale)

  // 背景
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, logicalW, logicalH)

  const rawBars = input.bars || []
  const rawTrades = [...(input.trades || [])].sort((a, b) => a.entry_time.localeCompare(b.entry_time) || a.id - b.id)
  const win = selectFocusWindow(rawBars, rawTrades, Boolean(input.focusTrades), input.interval)
  const bars = rawBars.slice(win.start, win.start + win.count)
  const barStartOffset = win.start

  // 标题区
  ctx.fillStyle = '#0f172a'
  ctx.font = '700 23px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif'
  ctx.fillText(`${input.date}  ${input.symbol}  ·  ${intervalLabel(input.interval)} K线`, 32, 46)

  ctx.fillStyle = '#64748b'
  ctx.font = '13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
  const scopeText = input.focusTrades ? '已聚焦交易时段' : '全天走势'
  const subtitle = input.isProxy
    ? `${scopeText} · 展示 ${bars.length} 根 · FX 行情 MCP（${input.sourceSymbol || input.symbol} ETF 替代走势）· 红涨绿跌`
    : `${scopeText} · 展示 ${bars.length} 根 · FX 行情 MCP（K线不落库）· 红涨绿跌 · 虚线为持仓过程`
  ctx.fillText(subtitle, 32, 70)

  // 图例（右上）
  const legendY = 42
  let lx = logicalW - 380
  const drawLegendLine = (color: string, label: string) => {
    ctx.strokeStyle = color
    ctx.lineWidth = 2.5
    ctx.beginPath()
    ctx.moveTo(lx, legendY)
    ctx.lineTo(lx + 22, legendY)
    ctx.stroke()
    ctx.fillStyle = '#334155'
    ctx.font = '12px sans-serif'
    ctx.fillText(label, lx + 28, legendY + 4)
    lx += 78
  }
  drawLegendLine(MA5_COLOR, 'MA5')
  drawLegendLine(MA20_COLOR, 'MA20')
  ctx.fillStyle = '#334155'
  ctx.font = '12px sans-serif'
  ctx.fillText('● 开仓  ○ 平仓', lx - 6, legendY + 4)

  const left = 36,
    right = logicalW - 104,
    plotW = right - left,
    priceTop = 96

  if (!bars.length) {
    ctx.strokeStyle = '#e2e8f0'
    ctx.lineWidth = 1
    ctx.strokeRect(left, priceTop, plotW, 700 - priceTop)
    ctx.fillStyle = '#64748b'
    ctx.font = '18px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('当前窗口没有可绘制的 K 线数据', logicalW / 2, (priceTop + 700) / 2)
    ctx.textAlign = 'left'
    ctx.restore()
    return
  }

  // 判断是否有有效成交量：外汇现货常返回 0 成交量，无成交量时不留空白副图，把高度让给主图。
  let maxVol = 0
  for (const b of bars) maxVol = Math.max(maxVol, Number(b.volume || 0))
  const hasVolume = maxVol > 0
  const priceBottom = hasVolume ? 684 : 802,
    priceH = priceBottom - priceTop,
    volTop = 708,
    volBottom = 814

  ctx.strokeStyle = '#e2e8f0'
  ctx.lineWidth = 1
  ctx.strokeRect(left, priceTop, plotW, priceH)
  if (hasVolume) ctx.strokeRect(left, volTop, plotW, volBottom - volTop)

  // MA 在全量日数据（含预热）上计算后按窗口截取，保证均线连续准确。
  const warmup = input.warmupBars || []
  const combinedCloses = [...warmup, ...rawBars].map((b) => Number(b.close))
  const ma5Full = computeSma(combinedCloses, 5).slice(warmup.length),
    ma20Full = computeSma(combinedCloses, 20).slice(warmup.length)
  const ma5 = ma5Full.slice(barStartOffset, barStartOffset + bars.length),
    ma20 = ma20Full.slice(barStartOffset, barStartOffset + bars.length)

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
  const barLowBound = Math.min(...bars.map((b) => b.low)),
    barHighBound = Math.max(...bars.map((b) => b.high))
  // 交易价格落在可视价格附近（±1%）时才按价格精确定位，否则按时间贴到 K 线高低点旁，避免报价口径差异产生漂浮点。
  const canUsePriceY = !input.isProxy
  const priceNearChart = (p: number | null | undefined) =>
    Boolean(p && p > 0 && p >= barLowBound * 0.99 && p <= barHighBound * 1.01)
  if (canUsePriceY) {
    for (const t of rawTrades) {
      const ei = findBarIndexForTime(
        bars.map((b) => b.time),
        t.entry_time
      )
      if (ei === null) continue
      if (priceNearChart(t.entry_price)) {
        minPrice = Math.min(minPrice, Number(t.entry_price))
        maxPrice = Math.max(maxPrice, Number(t.entry_price))
      }
      if (priceNearChart(t.exit_price)) {
        minPrice = Math.min(minPrice, Number(t.exit_price))
        maxPrice = Math.max(maxPrice, Number(t.exit_price))
      }
    }
  }
  if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice)) {
    minPrice = 0
    maxPrice = 1
  }
  const rawRange = maxPrice - minPrice || Math.max(1e-6, maxPrice * 0.001)
  minPrice -= rawRange * 0.07
  maxPrice += rawRange * 0.07
  const step = nicePriceStep(maxPrice - minPrice, 7)
  const priceToY = (p: number) => priceBottom - ((p - minPrice) / (maxPrice - minPrice)) * priceH
  const slotW = plotW / bars.length
  const barTimes = bars.map((b) => b.time)
  const cx = (i: number) => left + slotW * (i + 0.5)

  // 横向网格与右侧价格标签
  ctx.font = '11px ui-monospace, SFMono-Regular, monospace'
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
    ctx.fillText(formatAxisPrice(p, step), right + 8, y + 4)
  }

  // 背景竖向淡网格（先画网格再画蜡烛，保持干净）
  for (const i of pickTickIndices(bars.length, 9)) {
    const x = cx(i)
    ctx.strokeStyle = '#f1f5f9'
    ctx.beginPath()
    ctx.moveTo(x, priceTop)
    ctx.lineTo(x, hasVolume ? volBottom : priceBottom)
    ctx.stroke()
  }

  const bodyW = Math.max(2, Math.min(18, slotW * 0.68))
  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i]
    const up = b.close >= b.open
    const color = up ? UP_COLOR : DOWN_COLOR
    const x = cx(i)
    ctx.strokeStyle = color
    ctx.lineWidth = Math.min(1.8, Math.max(1.1, bodyW * 0.16))
    ctx.beginPath()
    ctx.moveTo(x, priceToY(b.high))
    ctx.lineTo(x, priceToY(b.low))
    ctx.stroke()

    const yOpen = priceToY(b.open),
      yClose = priceToY(b.close)
    const topY = Math.min(yOpen, yClose),
      h = Math.max(1.4, Math.abs(yClose - yOpen))
    ctx.fillStyle = color
    ctx.fillRect(x - bodyW / 2, topY, bodyW, h)

    if (hasVolume) {
      ctx.globalAlpha = 0.3
      const volH = volBottom - volTop
      const vh = (Number(b.volume || 0) / maxVol) * (volH - 10)
      ctx.fillRect(x - bodyW / 2, volBottom - vh, bodyW, Math.max(1, vh))
      ctx.globalAlpha = 1
    }
  }

  const drawMa = (arr: Array<number | null>, color: string) => {
    ctx.strokeStyle = color
    ctx.lineWidth = 1.8
    ctx.beginPath()
    let started = false
    for (let i = 0; i < arr.length; i += 1) {
      const v = arr[i]
      if (v === null) continue
      const x = cx(i),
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

  // 计算每个可见交易的位置，并统一做标签防重叠排版。
  interface MarkerItem {
    t: ChartTradePoint
    isLong: boolean
    dirColor: string
    x1: number
    y1: number
    exit?: { x2: number; y2: number } | null
    label: string
  }
  const markers: MarkerItem[] = []
  for (const t of rawTrades) {
    const ei = findBarIndexForTime(barTimes, t.entry_time)
    if (ei === null) continue
    const isLong = t.direction !== '空'
    const dirColor = isLong ? UP_COLOR : DOWN_COLOR
    const bar = bars[ei]
    const x1 = cx(ei)
    const y1 =
      canUsePriceY && priceNearChart(t.entry_price)
        ? priceToY(Number(t.entry_price))
        : isLong
          ? priceToY(bar.low)
          : priceToY(bar.high)
    let exit: { x2: number; y2: number } | null = null
    const xi = findBarIndexForTime(barTimes, t.exit_time)
    if (xi !== null) {
      const eBar = bars[xi]
      const y2 =
        canUsePriceY && priceNearChart(t.exit_price)
          ? priceToY(Number(t.exit_price))
          : isLong
            ? priceToY(eBar.high)
            : priceToY(eBar.low)
      exit = { x2: cx(xi), y2 }
    }
    markers.push({ t, isLong, dirColor, x1, y1, exit, label: `${isLong ? '多' : '空'}#${t.id}` })
  }

  // 先画持仓虚线与点，再画文字标签（避免线盖住字）。
  ctx.font = '600 11px ui-monospace, monospace'
  const labelItems: LabelBoxInput[] = []
  markers.forEach((m, idx) => {
    if (m.exit) {
      ctx.strokeStyle = 'rgba(51, 65, 85, 0.6)'
      ctx.lineWidth = 1.4
      ctx.setLineDash([4, 4])
      ctx.beginPath()
      ctx.moveTo(m.x1, m.y1)
      ctx.lineTo(m.exit.x2, m.exit.y2)
      ctx.stroke()
      ctx.setLineDash([])

      ctx.fillStyle = '#ffffff'
      ctx.strokeStyle = '#1e293b'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.arc(m.exit.x2, m.exit.y2, 4.5, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
    }

    ctx.fillStyle = m.dirColor
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 1.6
    ctx.beginPath()
    ctx.arc(m.x1, m.y1, 5, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()

    const tw = ctx.measureText(m.label).width + 10
    const labelX = Math.min(right - tw, Math.max(left, m.x1 - tw / 2))
    // 多单标签默认放在点下方，空单放在点上方；拥挤时向上下交替寻找空位。
    const dy = m.isLong ? [12, 28, -24, 44, -40, 60, -56] : [-26, -42, 12, -58, 28, 44, 60]
    labelItems.push({
      x: labelX,
      y: m.y1,
      w: tw,
      h: 16,
      dy: dy.map((v) => v + (idx % 2 === 0 ? 0 : 3)),
      minY: priceTop + 2,
      maxY: priceBottom - 2
    })
  })

  const labelYs = resolveLabelYPositions(labelItems, 3)
  markers.forEach((m, idx) => {
    const tw = labelItems[idx].w
    const labelX = labelItems[idx].x
    const ly = labelYs[idx]
    // 标签与标记点之间画一条极短的细引线，密集时也能看清归属。
    ctx.strokeStyle = 'rgba(100, 116, 139, 0.4)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(m.x1, m.y1)
    ctx.lineTo(Math.min(labelX + tw, Math.max(labelX, m.x1)), m.y1 < ly ? ly : ly + 16)
    ctx.stroke()

    ctx.fillStyle = m.isLong ? 'rgba(229, 72, 77, 0.94)' : 'rgba(22, 163, 74, 0.94)'
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') ctx.roundRect(labelX, ly, tw, 16, 4)
    else ctx.rect(labelX, ly, tw, 16)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.font = '600 11px ui-monospace, monospace'
    ctx.fillText(m.label, labelX + 5, ly + 12)
  })

  if (hasVolume) {
    ctx.fillStyle = '#64748b'
    ctx.font = '11px sans-serif'
    ctx.fillText('成交量', left + 6, volTop + 16)
  }

  // 时间刻度
  ctx.textAlign = 'center'
  for (const i of pickTickIndices(bars.length, 9)) {
    const x = cx(i)
    ctx.fillStyle = '#475569'
    ctx.font = '12px ui-monospace, monospace'
    ctx.fillText(bars[i].time.slice(11, 16), x, (hasVolume ? volBottom : priceBottom) + 22)
  }
  ctx.textAlign = 'left'
  ctx.restore()
}
