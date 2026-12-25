import { describe, expect, it } from 'vitest'
import {
  buildFallbackReview,
  buildMarkdown,
  buildSummary,
  buildTradeMarketContext,
  extractJsonObject,
  normalizeReview,
  type KlineBarLike,
  type ReviewTrade
} from '../src/lib/discipline'
import { beijingDateKey, normalizeSymbol, shiftDateKey } from '../src/services/market'

function trade(
  overrides: Partial<ReviewTrade> & { id: number; entry_time: string; return_amount: number }
): ReviewTrade {
  return {
    symbol: 'XAUUSD',
    direction: '多',
    entry_price: 2400,
    exit_price: null,
    lots: 0.1,
    risk_reward_ratio: null,
    result: null,
    timeframe: '5M',
    trade_type: null,
    patterns: null,
    exit_type: null,
    review: null,
    ...overrides
  }
}

describe('discipline review helpers', () => {
  it('summarizes daily stats, streaks and overtrading flags', () => {
    const trades = [
      trade({ id: 1, entry_time: '2026-12-24 09:00', return_amount: 30, lots: 0.1 }),
      trade({ id: 2, entry_time: '2026-12-24 09:05', return_amount: -20, lots: 0.1 }),
      trade({ id: 3, entry_time: '2026-12-24 09:06', return_amount: -15, lots: 0.2 }),
      trade({ id: 4, entry_time: '2026-12-24 09:20', return_amount: -10, lots: 0.2 }),
      trade({ id: 5, entry_time: '2026-12-24 13:00', return_amount: 50, lots: 0.1 }),
      { ...trade({ id: 6, entry_time: '2026-12-24 14:00', return_amount: 0 }), return_amount: null, lots: 0.1 }
    ]
    const summary = buildSummary(trades)
    expect(summary).toMatchObject({
      total: 6,
      closed: 5,
      pending: 1,
      wins: 2,
      losses: 3,
      flats: 0,
      net: 35,
      win_rate: 40,
      total_lots: 0.8,
      max_win_streak: 1,
      max_loss_streak: 3,
      max_trades_10m: 3,
      max_trades_60m: 4,
      same_direction_cluster: 3,
      after_loss_lot_increase: 1
    })
    expect(summary.payoff).toBe(1.78)
  })

  it('derives entry range position, MFE/MAE and trend from 1-minute bars', () => {
    const bars: KlineBarLike[] = []
    const push = (time: string, open: number, high: number, low: number, close: number) =>
      bars.push({ time, open, high, low, close })
    push('2026-12-23 09:00', 100, 102, 99, 101)
    push('2026-12-23 09:01', 101, 103, 100, 102)
    push('2026-12-23 09:02', 102, 104, 101, 103)
    push('2026-12-24 09:00', 103, 105, 102, 104)
    push('2026-12-24 09:01', 104, 106, 103, 105)
    push('2026-12-24 09:02', 105, 108, 104, 107)
    push('2026-12-24 09:03', 107, 110, 106, 109)
    push('2026-12-24 09:04', 109, 111, 108, 110)
    for (let index = 5; index < 80; index += 1) {
      push(`2026-12-24 09:${String(index).padStart(2, '0')}`.slice(0, 16), 110, 112, 109, 111)
    }
    const context = buildTradeMarketContext(
      trade({ id: 1, entry_time: '2026-12-24 09:02', entry_price: 105, return_amount: 10 }),
      bars
    )
    expect(context.range_position_pct).toBeGreaterThan(0)
    expect(context.mfe_pct_60m).toBeGreaterThan(0)
    expect(context.mae_pct_60m).toBeGreaterThanOrEqual(0)
    expect(context.trend_at_entry).toContain('EMA')
  })

  it('validates AI output, filters unknown trade ids and fills missing trades', () => {
    const trades = [
      trade({ id: 1, entry_time: '2026-12-24 09:00', return_amount: 30 }),
      trade({ id: 2, entry_time: '2026-12-24 10:00', return_amount: -20 })
    ]
    const raw = extractJsonObject(`\`\`\`json
    {"summary":"整体尚可","verdict":"一般","problems":[{"title":"追单","severity":"high","trade_ids":[2,999],"detail":"第二笔亏损后追单","fix":"等待确认"},{"title":"无证据","severity":"low","trade_ids":[],"detail":"","fix":""}],"trades":[{"trade_id":2,"verdict":"mistake","issues":["追单"],"comment":"缺少确认"}],"tomorrow_rules":["只做计划内"],"cooling_line":"慢一点"}
    \`\`\``)
    const review = normalizeReview(raw, trades)
    expect(review).not.toBeNull()
    expect(review!.problems).toHaveLength(1)
    expect(review!.problems[0].trade_ids).toEqual([2])
    expect(review!.trades.map((item) => [item.trade_id, item.verdict])).toEqual([
      [1, 'unclear'],
      [2, 'mistake']
    ])
    expect(review!.cooling_line).toBe('慢一点')
    expect(normalizeReview({ summary: '' }, trades)).toBeNull()
    expect(normalizeReview({ summary: 'ok', verdict: '乱写' }, trades)?.verdict).toBe('一般')
  })

  it('builds a rule-based fallback and markdown note with isolated tag', () => {
    const trades = [
      trade({ id: 1, entry_time: '2026-12-24 09:00', return_amount: -20, lots: 0.1 }),
      trade({ id: 2, entry_time: '2026-12-24 09:10', return_amount: -10, lots: 0.3 })
    ]
    const summary = buildSummary(trades)
    const fallback = buildFallbackReview('2026-12-24', trades, summary, 'AI 不可用')
    expect(fallback.problems.some((problem) => problem.title.includes('亏损后加大手数'))).toBe(true)
    expect(fallback.summary).toContain('2026-12-24')
    const markdown = buildMarkdown('2026-12-24', fallback, summary, {
      model: '规则降级',
      dataSource: '无行情数据（仅交易记录）',
      trades
    })
    expect(markdown).toContain('# 2026-12-24 交易纪律复盘（AI）')
    expect(markdown).toContain('## 降温提醒')
    expect(markdown.trim().endsWith('#交易日志/纪律复盘')).toBe(true)
    // 不包含原始 K 线数组或其他旧标签
    expect(markdown).not.toContain('kline_bars')
    expect(markdown).not.toContain('#mcp')
    // 交易编号不能以 #数字 出现在笔记正文，否则 YAF 会把它们识别成标签
    expect(markdown).not.toMatch(/#\d+/)
    expect(markdown).toContain('交易 1')
  })

  it('formats Beijing dates, day shifts and symbol names', () => {
    expect(beijingDateKey(new Date('2026-12-24T16:30:00Z'))).toBe('2026-12-25')
    expect(beijingDateKey(new Date('2026-12-24T15:59:59Z'))).toBe('2026-12-24')
    expect(shiftDateKey('2026-12-01', -2)).toBe('2026-11-29')
    expect(shiftDateKey('2026-12-31', 1)).toBe('2027-01-01')
    expect(normalizeSymbol('xau/usd')).toBe('XAUUSD')
  })
})

describe('K-line flags', () => {
  it('turns range and trend features into deterministic flags for AI grounding', async () => {
    const { buildKlineFlags } = await import('../src/lib/discipline')
    const flags = buildKlineFlags(trade({ id: 1, entry_time: '2026-12-24 09:00', return_amount: 10 }), {
      entry_vs_bar_pct: 0.1,
      range_position_pct: 88,
      mfe_pct_60m: 0.1,
      mae_pct_60m: 0.4,
      ema20_m15: 1,
      ema60_m15: 2,
      trend_at_entry: '价格在 M15 EMA20/60 下方（偏空排列）',
      prior_day_change_pct: -1.2,
      direction_alignment: '与前一交易日涨跌反向'
    })
    expect(flags).toContain('在当日高位区间追多')
    expect(flags).toContain('入场后60分钟逆向波动大于顺势空间')
    expect(flags).toContain('逆 M15 均线空头排列做多')
    expect(flags).toContain('与前一交易日涨跌方向相反')
  })
})
