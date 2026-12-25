import { describe, expect, it } from 'vitest'
import { computeTradeInsights, parseEntryTime, type InsightTrade } from '../frontend/src/lib/insights'

function trade(
  overrides: Partial<InsightTrade> & { id: number; entry_time: string; return_amount: number }
): InsightTrade {
  return {
    symbol: 'XAUUSD',
    direction: '多',
    lots: 0.1,
    result: null,
    timeframe: '5M',
    trade_type: null,
    market_cycle: null,
    patterns: null,
    exit_type: null,
    ...overrides
  }
}

describe('trade insights', () => {
  const trades: InsightTrade[] = [
    trade({
      id: 1,
      entry_time: '2026-12-08 09:15:00',
      return_amount: 20,
      direction: '多',
      timeframe: '5M,15M',
      patterns: '突破, 回踩'
    }),
    trade({
      id: 2,
      entry_time: '2026-12-08 13:30:00',
      return_amount: -10,
      direction: '空',
      timeframe: '15M',
      trade_type: '反转',
      exit_type: '止损'
    }),
    trade({
      id: 3,
      entry_time: '2026-12-09 19:05:00',
      return_amount: 35,
      direction: '多',
      timeframe: '5M',
      patterns: '突破，回踩'
    }),
    trade({
      id: 4,
      entry_time: '2026-12-09 21:40:00',
      return_amount: -15,
      direction: '空',
      timeframe: '15M',
      exit_type: '止损'
    }),
    trade({
      id: 5,
      entry_time: '2026-12-10 02:10:00',
      return_amount: 15,
      direction: '多',
      timeframe: '5M',
      trade_type: '反转'
    }),
    { ...trade({ id: 6, entry_time: '2026-12-10 03:00:00', return_amount: 0 }), return_amount: null }
  ]

  it('parses Beijing text without timezone drift', () => {
    expect(parseEntryTime('2026-12-08 09:15:00')).toEqual({ year: 2026, month: 12, day: 8, hour: 9, weekday: 1 })
    expect(parseEntryTime('bad')).toBeNull()
  })

  it('summarizes direction, weekday and session buckets', () => {
    const result = computeTradeInsights(trades)
    expect(result.directions.map((item) => [item.key, item.trades, item.total_return])).toEqual([
      ['多', 3, 70],
      ['空', 2, -25]
    ])
    // 2026-12-08 是周二
    expect(result.weekdays.find((item) => item.key === '1')).toMatchObject({
      label: '周二',
      trades: 2,
      wins: 1,
      total_return: 10
    })
    expect(result.sessions.map((item) => [item.key, item.trades])).toEqual([
      ['00-06', 1],
      ['06-12', 1],
      ['12-18', 1],
      ['18-24', 2]
    ])
  })

  it('splits comma separated tags and counts each trade once per value', () => {
    const result = computeTradeInsights(trades)
    expect(result.tags.patterns.map((item) => [item.label, item.trades, item.total_return])).toEqual([
      ['突破', 2, 55],
      ['回踩', 2, 55]
    ])
    expect(result.tags.timeframe.map((item) => [item.label, item.trades])).toEqual([
      ['5M', 3],
      ['15M', 3]
    ])
    expect(result.tags.exit_type.map((item) => [item.label, item.trades, item.total_return])).toEqual([
      ['止损', 2, -25]
    ])
  })

  it('computes streaks, histogram and monthly totals', () => {
    const result = computeTradeInsights(trades)
    expect(result.streaks).toEqual({ maxWin: 1, maxLoss: 1, currentType: 'win', currentCount: 1 })
    expect(result.histogram.reduce((sum, bin) => sum + bin.count, 0)).toBe(5)
    expect(result.monthly).toEqual([
      { key: '2026-12', label: '12月', fullLabel: '2026年12月', trades: 5, total_return: 45 }
    ])
  })

  it('handles an empty trade list', () => {
    const result = computeTradeInsights([])
    expect(result.histogram).toEqual([])
    expect(result.monthly).toEqual([])
    expect(result.directions.every((item) => item.trades === 0)).toBe(true)
    expect(result.streaks).toEqual({ maxWin: 0, maxLoss: 0, currentType: null, currentCount: 0 })
  })
})
