import { describe, expect, it } from 'vitest'
import {
  beijingShiftHoursFromMt5,
  locateBarForBeijingTime,
  mt5ServerUtcOffsetHours,
  parseMt5ReviewTimes,
  resolveBeijingTimes,
  resolveWallClockTimes,
  shiftWallClock
} from '../src/lib/market-time'
import { buildTradeMarketContext, type ReviewTrade } from '../src/lib/discipline'

describe('MT5 timezone alignment', () => {
  it('computes winter +6h and summer +5h shifts and DST boundaries', () => {
    expect(mt5ServerUtcOffsetHours('2026-12-24')).toBe(2)
    expect(beijingShiftHoursFromMt5('2026-12-24')).toBe(6)
    expect(mt5ServerUtcOffsetHours('2026-07-15')).toBe(3)
    expect(beijingShiftHoursFromMt5('2026-07-15')).toBe(5)
    // 2026 年 3 月第二个周日为 3-08，11 月第一个周日为 11-01
    expect(beijingShiftHoursFromMt5('2026-03-07')).toBe(6)
    expect(beijingShiftHoursFromMt5('2026-03-08')).toBe(5)
    expect(beijingShiftHoursFromMt5('2026-10-31')).toBe(5)
    expect(beijingShiftHoursFromMt5('2026-11-01')).toBe(6)
  })

  it('handles cross-day shift', () => {
    expect(shiftWallClock('2026-12-24 20:00:00', 6)).toBe('2026-12-25 02:00:00')
    expect(shiftWallClock('2026-12-24 20:15', 6)).toBe('2026-12-25 02:15:00')
    expect(shiftWallClock('invalid', 6)).toBeNull()
  })

  it('parses second-level open/close times from MT5 review notes', () => {
    const review =
      'MT5 position_id=203854322；经纪商原始墙钟 2026-12-24T02:08:45→2026-12-24T02:10:02，时区未核实，日志时间仅作占位；佣金=0.0。'
    expect(parseMt5ReviewTimes(review)).toEqual({
      entryWallClock: '2026-12-24 02:08:45',
      exitWallClock: '2026-12-24 02:10:02'
    })
    const wall = resolveWallClockTimes({ entry_time: '2026-12-24 02:08', exit_time: null, review })
    expect(wall).toEqual({ entryWallClock: '2026-12-24 02:08:45', exitWallClock: '2026-12-24 02:10:02' })
    const bj = resolveBeijingTimes({ entry_time: '2026-12-24 02:08', exit_time: null, review }, 'mt5_auto')
    expect(bj).toEqual({ entryBeijing: '2026-12-24 08:08:45', exitBeijing: '2026-12-24 08:10:02', offsetHours: 6 })
    // mode='none' 保持不偏移
    expect(resolveBeijingTimes({ entry_time: '2026-12-24 02:08' }, 'none').entryBeijing).toBe('2026-12-24 02:08:00')
  })
})

describe('locateBarForBeijingTime', () => {
  const bars = [
    { time: '2026-12-24 08:00' },
    { time: '2026-12-24 08:05' },
    { time: '2026-12-24 08:15' } // 故意缺 08:10 这根（模拟缺口）
  ]
  it('locates exact bar and fraction inside bar, never squeezes out-of-gap or out-of-range times', () => {
    // 08:08:45 在 08:05 根内：3 分 45 秒 / 5 分钟 = 225/300 = 0.75
    expect(locateBarForBeijingTime(bars, '2026-12-24 08:08:45', 5)).toEqual({ index: 1, fraction: 0.75 })
    // 整点 08:05:00 落在下一根（index 1）起点，fraction = 0
    expect(locateBarForBeijingTime(bars, '2026-12-24 08:05:00', 5)).toEqual({ index: 1, fraction: 0 })
    // 08:12 在缺失的 08:10 柱区间里 -> null（不硬塞到 08:05 柱）
    expect(locateBarForBeijingTime(bars, '2026-12-24 08:12:00', 5)).toBeNull()
    // 超出最后一根结束时间（08:15 + 5min = 08:20）-> null
    expect(locateBarForBeijingTime(bars, '2026-12-24 08:25:00', 5)).toBeNull()
    // 第一根之前 -> null
    expect(locateBarForBeijingTime(bars, '2026-12-24 07:55:00', 5)).toBeNull()
  })
})

describe('buildTradeMarketContext with alignMt5=true', () => {
  it('matches K-line by aligned Beijing time (+6h) instead of raw MT5 wall clock and derives hold seconds from review', () => {
    // 模拟真实 12-24 场景：02:05 附近价格只有 3603（6 小时前的行情），08:08 附近价格才是真实的 3620。
    const bars: Array<{ time: string; open: number; high: number; low: number; close: number }> = []
    for (let m = 120; m <= 600; m += 1) {
      // 02:00..10:00 每分钟
      const hh = String(Math.floor(m / 60)).padStart(2, '0')
      const mm = String(m % 60).padStart(2, '0')
      const base = m < 480 ? 3603 + Math.sin(m / 10) * 2 : 3620 + Math.sin(m / 5) * 5
      bars.push({ time: `2026-12-24 ${hh}:${mm}`, open: base, high: base + 1, low: base - 1, close: base })
    }
    const trade: ReviewTrade = {
      id: 295,
      symbol: 'XAUUSD',
      direction: '多',
      entry_time: '2026-12-24 02:08',
      exit_time: null,
      entry_price: 3620.73,
      exit_price: 3618.87,
      lots: 0.05,
      return_amount: -9.3,
      risk_reward_ratio: null,
      result: '亏损',
      timeframe: null,
      trade_type: null,
      patterns: null,
      exit_type: null,
      review: '经纪商原始墙钟 2026-12-24T02:08:45→2026-12-24T02:10:02，时区未核实。'
    }

    const misaligned = buildTradeMarketContext(trade, bars, { alignMt5: false })
    const aligned = buildTradeMarketContext(trade, bars, { alignMt5: true })

    // 未对齐时拿 02:08（3603 附近）对比 3620 的 entry_price，偏差约 +0.5%
    expect(misaligned.entry_vs_bar_pct).not.toBeNull()
    expect(misaligned.entry_vs_bar_pct!).toBeGreaterThan(0.3)
    // 对齐后拿 08:08（3620 附近）对比 3620.73，偏差接近 0，落在容差内
    expect(aligned.entry_vs_bar_pct).not.toBeNull()
    expect(Math.abs(aligned.entry_vs_bar_pct!)).toBeLessThan(0.2)
    // review 秒级时间算出的持仓时长 77 秒（02:08:45 -> 02:10:02）
    expect(aligned.hold_seconds).toBe(77)
    // 持仓区间 MFE/MAE 来自 08:08–08:10 这一段而不是 02:08–02:10
    expect(aligned.mfe_pct_hold).not.toBeNull()
  })
})
