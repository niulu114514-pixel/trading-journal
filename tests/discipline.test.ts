import { describe, expect, it } from 'vitest'
import {
  buildFallbackReview,
  buildMarkdown,
  buildSummary,
  buildTradeMarketContext,
  extractJsonObject,
  formatBeijingTimestamp,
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
    exit_time: null,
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
    mistake_tags: null,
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
      trade({
        id: 1,
        entry_time: '2026-12-24 09:02:00',
        exit_time: '2026-12-24 09:04:30',
        entry_price: 105,
        return_amount: 10
      }),
      bars
    )
    expect(context.range_position_pct).toBeGreaterThan(0)
    expect(context.mfe_pct_60m).toBeGreaterThan(0)
    expect(context.mae_pct_60m).toBeGreaterThanOrEqual(0)
    expect(context.hold_seconds).toBe(150)
    expect(context.mfe_pct_hold).not.toBeNull()
    expect(context.mae_pct_hold).not.toBeNull()
    expect(context.trend_at_entry).toContain('EMA')
  })

  it('tracks second-level holding duration, quick exits and rapid reentry', () => {
    const trades = [
      trade({
        id: 1,
        entry_time: '2026-12-24 09:00:00',
        exit_time: '2026-12-24 09:00:45',
        return_amount: -5,
        lots: 0.1
      }),
      trade({
        id: 2,
        entry_time: '2026-12-24 09:01:20',
        exit_time: '2026-12-24 09:03:20',
        return_amount: -5,
        lots: 0.1
      }),
      trade({
        id: 3,
        entry_time: '2026-12-24 09:03:30',
        exit_time: '2026-12-24 09:04:30',
        return_amount: 10,
        lots: 0.1
      })
    ]
    const summary = buildSummary(trades)
    expect(summary.avg_hold_seconds).toBe(75)
    expect(summary.min_hold_seconds).toBe(45)
    expect(summary.quick_exits).toBe(2)
    expect(summary.rapid_reentries).toBe(2)
    const fallback = buildFallbackReview('2026-12-24', trades, summary, 'AI 不可用')
    expect(fallback.problems.some((problem) => problem.title.includes('60 秒内再次入场'))).toBe(true)
    expect(fallback.problems.some((problem) => problem.title.includes('极短持仓'))).toBe(true)
    const markdown = buildMarkdown('2026-12-24', fallback, summary, {
      model: '规则降级',
      dataSource: '无行情数据（仅交易记录）',
      trades
    })
    expect(markdown).toContain('09:00:00–09:00:45')
    expect(markdown).toContain('持仓 45秒')
    expect(markdown).toContain('最短持仓 45秒，平均持仓 1分钟15秒')
    expect(fallback.verdict).toBe('无法判断')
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
    expect(markdown).toContain('# 2026-12-24 交易纪律统计（规则兜底，非 AI 评级）')
    const aiMarkdown = buildMarkdown('2026-12-24', { ...fallback, verdict: '合规' }, summary, {
      model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      dataSource: '行情 MCP（1 分钟）',
      trades
    })
    expect(aiMarkdown).toContain('# 2026-12-24 交易纪律复盘（AI）')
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
    const flags = buildKlineFlags(trade({ id: 1, entry_time: '2026-12-24 09:00', return_amount: -5 }), {
      entry_vs_bar_pct: 0.1,
      range_position_pct: 88,
      mfe_pct_60m: 0.1,
      mae_pct_60m: 0.4,
      ema20_m15: 1,
      ema60_m15: 2,
      hold_seconds: 45,
      mfe_pct_hold: 0.4,
      mae_pct_hold: 0.1,
      trend_at_entry: '价格在 M15 EMA20/60 下方（偏空排列）',
      prior_day_change_pct: -1.2,
      direction_alignment: '与前一交易日涨跌反向'
    })
    expect(flags).toContain('在高位区间（85%以上）追多')
    expect(flags).toContain('入场后短期逆向波动明显大于顺势空间')
    expect(flags).toContain('逆 M15 均线空头排列做多')
    expect(flags).toContain('持仓期间最大浮盈 0.4% 但最终亏损')
    // 中性状态（与昨日反向）与 45 秒普通离场不再直接当成问题标签
    expect(flags).not.toContain('与前一交易日涨跌方向相反')

    // 多空位置方向修正：高位做空、低位做多是好位置，绝不标成问题；低位追空才是风险
    const baseCtx = {
      entry_vs_bar_pct: 0.1,
      mfe_pct_60m: 0.1,
      mae_pct_60m: 0.1,
      ema20_m15: 1,
      ema60_m15: 2,
      hold_seconds: 45,
      mfe_pct_hold: 0.1,
      mae_pct_hold: 0.1,
      trend_at_entry: '价格在 M15 EMA20/60 上方（偏多排列）',
      prior_day_change_pct: 0.2,
      direction_alignment: '与前一交易日涨跌同向'
    }
    const shortAtHigh = buildKlineFlags(trade({ direction: '空', return_amount: 10 }), {
      ...baseCtx,
      range_position_pct: 88
    })
    expect(shortAtHigh.some((f) => f.includes('区间') || f.includes('追') || f.includes('高位'))).toBe(false)
    const longAtLow = buildKlineFlags(trade({ direction: '多', return_amount: 10 }), {
      ...baseCtx,
      range_position_pct: 12
    })
    expect(longAtLow).toEqual([]) // 低位顺势做多 + 止盈，0 问题标签
    const shortAtLow = buildKlineFlags(trade({ direction: '空', return_amount: -5 }), {
      ...baseCtx,
      range_position_pct: 10
    })
    expect(shortAtLow).toContain('在低位区间（15%以下）追空')
    // 30 秒内亏损秒平才标冲动秒平，且时长用统一可读格式
    const impulse = buildKlineFlags(trade({ return_amount: -8 }), { ...baseCtx, hold_seconds: 18 })
    expect(impulse.some((f) => f.includes('18秒'))).toBe(true)
  })
})

describe('proxy symbol price scaling', () => {
  it('uses bar price for percentage space when platform CFD entry price has a different scale', () => {
    const bars: KlineBarLike[] = []
    for (let m = 0; m < 20; m += 1) {
      bars.push({
        time: `2026-12-24 21:${String(m).padStart(2, '0')}`,
        open: 100 + m,
        high: 101 + m,
        low: 99 + m,
        close: 100.5 + m
      })
    }
    // 平台 NAS100 点位约 21000，代理 QQQ 点位约 100；MFE/MAE 仍应按百分比计算且不会爆炸。
    const context = buildTradeMarketContext(
      trade({
        id: 9,
        entry_time: '2026-12-24 21:05:00',
        exit_time: '2026-12-24 21:15:00',
        entry_price: 21000,
        return_amount: 10
      }),
      bars
    )
    expect(context.entry_vs_bar_pct).toBeNull()
    expect(context.range_position_pct).not.toBeNull()
    expect(context.range_position_pct!).toBeLessThanOrEqual(100)
    expect(context.mfe_pct_60m).toBeLessThan(20)
  })
})

describe('formatBeijingTimestamp', () => {
  it('converts SQLite UTC datetime text and ISO strings to Beijing time', () => {
    expect(formatBeijingTimestamp('2026-12-25 16:41:34')).toBe('2026-12-26 00:41:34')
    expect(formatBeijingTimestamp('2026-12-25T16:41:34.000Z')).toBe('2026-12-26 00:41:34')
    expect(formatBeijingTimestamp('2026-12-25T16:41:34+08:00')).toBe('2026-12-25 16:41:34')
    expect(formatBeijingTimestamp(null)).toBe('')
    expect(formatBeijingTimestamp('not-a-date')).toBe('not-a-date')
  })
})
