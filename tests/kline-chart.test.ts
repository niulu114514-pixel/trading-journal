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
