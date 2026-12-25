import { describe, expect, it } from 'vitest'
import {
  aggregateMistakeErrors,
  buildMistakeSuggestions,
  buildRecentMistake,
  type OverviewTrade
} from '../src/lib/discipline-insights'
import { parseFxKlines } from '../src/services/market'

function trade(overrides: Partial<OverviewTrade> & { id: number; entry_time: string }): OverviewTrade {
  return {
    symbol: 'XAUUSD',
    direction: '多',
    lots: 0.1,
    exit_time: null,
    return_amount: null,
    trade_logic: '回踩确认',
    review: null,
    mistake_tags: null,
    ...overrides
  }
}

describe('discipline overview helpers', () => {
  it('aggregates mistake tag counts, losses and related trades', () => {
    const rows = [
      trade({ id: 3, entry_time: '2026-12-25 10:00:00', return_amount: -30, mistake_tags: '追单,重仓' }),
      trade({ id: 2, entry_time: '2026-12-24 11:00:00', return_amount: -100, mistake_tags: '追单' }),
      trade({ id: 1, entry_time: '2026-12-20 11:00:00', return_amount: 50, mistake_tags: '重仓' })
    ]
    const errors = aggregateMistakeErrors(rows)
    expect(errors[0]).toMatchObject({
      tag: '追单',
      count: 2,
      total_loss: -130,
      max_loss: -100,
      total_return: -130
    })
    expect(errors[0].trade_ids).toEqual([3, 2])
    expect(errors[0].sample_trades[0].id).toBe(2)
    expect(errors.find((item) => item.tag === '重仓')).toMatchObject({ count: 2, total_loss: -30, total_return: 20 })
  })

  it('suggests only for untagged trades based on rule features', () => {
    const rows = [
      trade({ id: 1, entry_time: '2026-12-25 09:00:00', exit_time: '2026-12-25 09:01:00', return_amount: -10 }),
      trade({
        id: 2,
        entry_time: '2026-12-25 09:01:30',
        lots: 0.4,
        return_amount: -5,
        trade_logic: '',
        mistake_tags: ''
      }),
      trade({ id: 3, entry_time: '2026-12-25 12:00:00', mistake_tags: '重仓' })
    ]
    const suggestions = buildMistakeSuggestions(rows)
    expect(suggestions[1]).toBeUndefined()
    expect(suggestions[2]).toEqual(expect.arrayContaining(['无计划', '追单', '情绪化补仓']))
    expect(suggestions[3]).toBeUndefined()
  })

  it('extracts recent severe mistake from latest AI review JSON', () => {
    const rows = [
      trade({ id: 11, entry_time: '2026-12-25 10:00:00', return_amount: -60 }),
      trade({ id: 12, entry_time: '2026-12-25 10:05:00', return_amount: -40 })
    ]
    const recent = buildRecentMistake(
      {
        trade_date: '2026-12-25',
        updated_at: '2026-12-25 22:00:00',
        review_json: JSON.stringify({
          problems: [
            { title: '轻微追高', severity: 'low', trade_ids: [11], detail: '低', fix: '慢一点' },
            { title: '亏损后追单', severity: 'high', trade_ids: [11, 12], detail: '连亏后快速入场', fix: '停止交易' }
          ]
        })
      },
      rows
    )
    expect(recent).toMatchObject({
      title: '亏损后追单',
      tag: '追单',
      severity: 'high',
      confidence: '高',
      trade_ids: [11, 12]
    })
    expect(recent!.trades).toHaveLength(2)
  })
})

describe('FX MCP K-line parser', () => {
  it('filters date range, parses numbers and sorts ascending', () => {
    const bars = parseFxKlines(
      {
        values: [
          { datetime: '2026-12-25 09:02:00', open: '10', high: '12', low: '9', close: '11' },
          { datetime: '2026-12-24 23:59:00', open: '9', high: '10', low: '8', close: '9.5' },
          { datetime: '2026-12-25 09:00:00', open: '11', high: '13', low: '10', close: '12' },
          { datetime: '2026-12-22 09:00:00', open: '1', high: '2', low: '1', close: '1.5' }
        ]
      },
      '2026-12-24',
      '2026-12-25'
    )
    expect(bars.map((bar) => bar.time)).toEqual(['2026-12-24 23:59', '2026-12-25 09:00', '2026-12-25 09:02'])
    expect(bars[0]).toMatchObject({ open: 9, high: 10, low: 8, close: 9.5, volume: null })
  })
})
