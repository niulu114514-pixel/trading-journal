import { describe, expect, it } from 'vitest'
import {
  computeSma,
  findBarIndexForTime,
  intervalLabel,
  nicePriceStep,
  pickTickIndices
} from '../frontend/src/lib/kline-chart'

describe('kline-chart geometry helpers', () => {
  it('computes simple moving averages with null warmup', () => {
    expect(computeSma([2, 4, 6, 8], 3)).toEqual([null, null, 4, 6])
    expect(computeSma([1, 2], 5)).toEqual([null, null])
  })

  it('computes nice price steps and tick indices', () => {
    expect(nicePriceStep(10, 5)).toBe(2)
    expect(nicePriceStep(1000, 5)).toBe(200)
    expect(pickTickIndices(5, 9)).toEqual([0, 1, 2, 3, 4])
    const idx = pickTickIndices(100, 6)
    expect(idx[0]).toBe(0)
    expect(idx[idx.length - 1]).toBe(99)
    expect(new Set(idx).size).toBe(idx.length)
  })

  it('maps trade entry/exit times to the containing bar index without mixing days', () => {
    const barTimes = ['2026-12-24 08:55', '2026-12-24 09:00', '2026-12-24 09:05', '2026-12-24 09:10']
    expect(findBarIndexForTime(barTimes, '2026-12-24 09:05:00')).toBe(2)
    // 09:03 的 5 分钟周期成交属于 09:00 那根 K 线
    expect(findBarIndexForTime(barTimes, '2026-12-24 09:03:22')).toBe(1)
    expect(findBarIndexForTime(barTimes, '2026-12-24 08:59:59')).toBe(0)
    // 当天第一根 K 线之前的交易不硬贴到昨天的 bar 上
    expect(findBarIndexForTime(barTimes, '2026-12-24 08:50:00')).toBeNull()
    expect(findBarIndexForTime(barTimes, null)).toBeNull()
    expect(intervalLabel('5min')).toBe('5分钟')
  })
})

describe('focus window and label collision avoidance', () => {
  it('focuses on trading hours instead of squeezing 2 hours into 24 hours', async () => {
    const { selectFocusWindow } = await import('../frontend/src/lib/kline-chart')
    // 全天 288 根 5min，交易集中在 02:00–04:00（index 24–48）
    const bars = Array.from({ length: 288 }, (_, i) => {
      const hh = String(Math.floor(i / 12)).padStart(2, '0')
      const mm = String((i % 12) * 5).padStart(2, '0')
      return { time: `2026-12-24 ${hh}:${mm}`, open: 1, high: 2, low: 0.5, close: 1.5 }
    })
    const trades = [{ id: 1, direction: '多', entry_time: '2026-12-24 02:05:00', exit_time: '2026-12-24 04:00:00' }]
    const win = selectFocusWindow(bars, trades, true, '5min')
    expect(win.count).toBeLessThan(80)
    expect(win.start).toBeLessThan(24)
    expect(win.start + win.count - 1).toBeGreaterThan(48)

    const full = selectFocusWindow(bars, trades, false, '5min')
    expect(full).toEqual({ start: 0, count: 288 })
    // 无交易时保持全天
    expect(selectFocusWindow(bars, [], true, '5min').count).toBe(288)
  })

  it('places dense labels without overlapping rectangles', async () => {
    const { resolveLabelYPositions } = await import('../frontend/src/lib/kline-chart')
    const items = Array.from({ length: 20 }, (_, i) => ({
      x: 100 + (i % 5) * 6,
      y: 200 + (i % 3) * 2,
      w: 62,
      h: 16,
      dy: [12, 28, -24, 44, -40, 60, -56, 76, -72],
      minY: 96,
      maxY: 800
    }))
    const ys = resolveLabelYPositions(items, 3)
    const boxes = items.map((it, idx) => ({ x: it.x, y: ys[idx], w: it.w, h: it.h }))
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i],
          b = boxes[j]
        const overlap = !(a.x + a.w + 3 < b.x || b.x + b.w + 3 < a.x || a.y + a.h + 3 < b.y || b.y + b.h + 3 < a.y)
        expect(overlap).toBe(false)
      }
    }
  })
})

describe('full-day marker resolution, window and badge layout (new renderer)', () => {
  it('resolves MT5 wall clock trades via review seconds and places them at +6h Beijing K-lines with seq numbers', async () => {
    const { resolveChartMarkers, computeChartWindow } = await import('../frontend/src/lib/kline-chart')
    // 全天 5min 288 根 + 次日 06:00 前 72 根
    const bars = []
    for (let i = 0; i < 288 + 72; i += 1) {
      const dayOffset = i >= 288 ? 25 : 24
      const minOfDay = (i % 288) * 5
      const hh = String(Math.floor(minOfDay / 60)).padStart(2, '0')
      const mm = String(minOfDay % 60).padStart(2, '0')
      const t = `2026-12-${dayOffset} ${hh}:${mm}`
      const price = i >= 97 && i <= 98 ? 3620 : 3600 + (i % 20) * 0.2 // 08:05 (index 97) 附近价格约 3620
      bars.push({ time: t, open: price, high: price + 1, low: price - 1, close: price, volume: 0 })
    }
    // 精确对齐到 08:05–08:10 柱（原 MT5 02:08:45 +6h = 08:08:45）
    bars[97] = { time: '2026-12-24 08:05', open: 3619.8, high: 3621.5, low: 3619.2, close: 3620.4, volume: 0 }
    bars[98] = { time: '2026-12-24 08:10', open: 3620.4, high: 3620.9, low: 3618.5, close: 3618.8, volume: 0 }

    const trades = [
      {
        id: 295,
        direction: '多',
        entry_time: '2026-12-24 02:08',
        exit_time: null,
        entry_price: 3620.73,
        exit_price: 3618.87,
        review: '经纪商原始墙钟 2026-12-24T02:08:45→2026-12-24T02:10:02，时区未核实'
      },
      {
        id: 9998,
        direction: '空',
        entry_time: '2026-12-24 12:00',
        exit_time: '2026-12-24 12:05',
        entry_price: 3000, // 报价偏差过大但时间有效 -> approx 贴边上图（序号 2）
        exit_price: 2990
      },
      {
        id: 9999,
        direction: '空',
        entry_time: '2026-12-20 12:00', // 日期不在 K 线范围内 -> 进 unlocated 绝不硬塞
        exit_time: '2026-12-20 12:05',
        entry_price: 3000,
        exit_price: 2990
      }
    ]
    const res = resolveChartMarkers(bars, trades, { interval: '5min', timeAlignMode: 'mt5_auto', isProxy: false })
    expect(res.markers).toHaveLength(2)
    expect(res.markers[1].approxEntry).toBe(true) // 贴边空心序号圆
    expect(res.unlocated).toHaveLength(1)
    expect(res.unlocated[0].trade.id).toBe(9999)
    const m = res.markers[0]
    expect(m.seq).toBe(1)
    expect(m.entryBeijing).toBe('2026-12-24 08:08:45')
    expect(m.exitBeijing).toBe('2026-12-24 08:10:02')
    expect(m.entryIndex).toBe(97)
    expect(m.entryFraction).toBeCloseTo(0.75, 4) // 3分45秒 / 5分 = 0.75
    expect(m.exitIndex).toBe(98)
    expect(m.holdSeconds).toBe(77)
    expect(m.approxEntry).toBe(false) // 3620.73 在 3619.2~3621.5 内 -> 精确价位！
    expect(m.entryYPrice).toBe(3620.73)

    // 默认全天窗口：start=0, count=288（纯当天，不含次日尾）
    const win = computeChartWindow(bars, res.markers, '2026-12-24', false, '5min')
    expect(win).toEqual({ start: 0, count: 288 })
  })

  it('extends full-day window for cross-day trades and never collides badge circles', async () => {
    const { computeChartWindow, planBadgeCenters } = await import('../frontend/src/lib/kline-chart')
    const bars = []
    for (let i = 0; i < 288 + 72; i += 1) {
      const dayOffset = i >= 288 ? 25 : 24
      const minOfDay = (i % 288) * 5
      const hh = String(Math.floor(minOfDay / 60)).padStart(2, '0')
      const mm = String(minOfDay % 60).padStart(2, '0')
      bars.push({ time: `2026-12-${dayOffset} ${hh}:${mm}`, open: 1, high: 2, low: 0.5, close: 1.5 })
    }
    const fakeMarkers = [{ entryIndex: 300, exitIndex: 302 } as any]
    const win = computeChartWindow(bars, fakeMarkers, '2026-12-24', false, '5min')
    expect(win.start).toBe(0)
    expect(win.start + win.count - 1).toBeGreaterThanOrEqual(302) // 延展到包含次日跨日交易

    // 24 个挤在同一位置的序号圆 -> 两两圆心距 >= 2r + gap (26+5=31)
    const items = Array.from({ length: 24 }, () => ({ x: 500, anchorY: 400, above: false }))
    const centers = planBadgeCenters(items, 48, 1792, 158, 930, 13, 5)
    expect(centers).toHaveLength(24)
    for (let i = 0; i < centers.length; i += 1) {
      for (let j = i + 1; j < centers.length; j += 1) {
        const d = Math.hypot(centers[i].x - centers[j].x, centers[i].y - centers[j].y)
        expect(d).toBeGreaterThanOrEqual(31 - 1e-6)
      }
    }
  })
})
