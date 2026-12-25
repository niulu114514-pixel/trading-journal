import { describe, expect, it } from 'vitest'
import { computeMcpInsights, type McpInsightTrade } from '../src/mcp/insights'

const trades: McpInsightTrade[] = [
  {
    id: 1,
    direction: '多',
    entry_time: '2026-12-08 09:15',
    return_amount: 20,
    timeframe: '5M,15M',
    patterns: '突破, 回踩'
  },
  {
    id: 2,
    direction: '空',
    entry_time: '2026-12-08 13:30',
    return_amount: -10,
    timeframe: '15M',
    trade_type: '反转',
    exit_type: '止损'
  },
  {
    id: 3,
    direction: '多',
    entry_time: '2026-12-09 19:05',
    return_amount: 35,
    timeframe: '5M',
    patterns: '突破，回踩'
  },
  { id: 4, direction: '空', entry_time: '2026-12-09 21:40', return_amount: -15, timeframe: '15M', exit_type: '止损' },
  { id: 5, direction: '多', entry_time: '2026-12-10 02:10', return_amount: 15, timeframe: '5M', trade_type: '反转' },
  { id: 6, direction: '多', entry_time: '2026-12-10 03:00', return_amount: null }
]

describe('MCP insights helper', () => {
  it('computes direction, weekday, session, streaks, payoff and tags', () => {
    const result = computeMcpInsights(trades)
    expect(result.total).toBe(5)
    expect(result.directions).toEqual([
      { label: '多', trades: 3, wins: 3, win_rate: 100, total_return: 70 },
      { label: '空', trades: 2, wins: 0, win_rate: 0, total_return: -25 }
    ])
    expect(result.weekdays.find((item) => item.label === '周二')).toMatchObject({
      trades: 2,
      wins: 1,
      total_return: 10
    })
    expect(result.sessions.map((item) => [item.label, item.trades])).toEqual([
      ['凌晨 00–06', 1],
      ['上午 06–12', 1],
      ['下午 12–18', 1],
      ['晚间 18–24', 2]
    ])
    expect(result.streaks).toEqual({ max_win: 1, max_loss: 1, current_type: 'win', current_count: 1 })
    expect(result.payoff).toEqual({ avg_win: 23.33, avg_loss: 12.5, payoff_ratio: 1.87 })
    expect(result.tags['交易形态']).toEqual([
      { label: '突破', trades: 2, wins: 2, win_rate: 100, total_return: 55 },
      { label: '回踩', trades: 2, wins: 2, win_rate: 100, total_return: 55 }
    ])
    expect(result.tags['时间级别'].map((item) => [item.label, item.trades])).toEqual([
      ['5M', 3],
      ['15M', 3]
    ])
  })

  it('limits tag rows and handles empty input', () => {
    expect(computeMcpInsights(trades, 1).tags['出场方式']).toHaveLength(1)
    const empty = computeMcpInsights([])
    expect(empty.total).toBe(0)
    expect(empty.directions).toEqual([])
    expect(empty.payoff).toEqual({ avg_win: 0, avg_loss: 0, payoff_ratio: null })
  })
})
