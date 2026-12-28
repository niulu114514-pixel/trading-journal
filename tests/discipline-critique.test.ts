import { describe, expect, it } from 'vitest'
import type { ReviewTrade } from '../src/lib/discipline'
import {
  beautifyHoldDurationInText,
  computeHoldSeconds,
  formatHoldDuration as backendFormat
} from '../src/lib/hold-duration'
import { formatHoldDuration as frontendFormat, resolveHoldSeconds } from '../frontend/src/lib/hold-duration'
import {
  buildTradeMarketContext,
  extractJsonObject,
  type KlineBarLike,
  type ReviewTradeItem
} from '../src/lib/discipline'
import {
  buildTradeRuleCritique,
  buildTradeSequenceFacts,
  calibrateDayVerdict,
  scoreTradeByRules
} from '../src/lib/discipline-critique'
import { serializeReview } from '../src/services/discipline-jobs'

function trade(overrides: Partial<ReviewTrade> & { id: number; entry_time: string }): ReviewTrade {
  return {
    symbol: 'XAUUSD',
    direction: '多',
    exit_time: null,
    entry_price: 3600,
    exit_price: 3601,
    lots: 0.1,
    return_amount: 10,
    risk_reward_ratio: null,
    result: '胜',
    timeframe: null,
    trade_type: null,
    patterns: null,
    exit_type: null,
    review: null,
    ...overrides
  }
}

describe('持仓时长统一格式（天/小时/分钟/秒，精确到秒）', () => {
  it('formats the user example and all unit boundaries identically on backend and frontend', () => {
    expect(backendFormat(8 * 3600 + 36 * 60 + 5)).toBe('8小时36分钟05秒')
    expect(backendFormat(3 * 60 + 5)).toBe('3分钟05秒')
    expect(backendFormat(45)).toBe('45秒')
    expect(backendFormat(1 * 86400 + 1 * 3600 + 1)).toBe('1天1小时00分钟01秒')
    expect(backendFormat(null)).toBe('—')
    expect(backendFormat(-1)).toBe('—')

    for (const s of [0, 5, 59, 60, 65, 599, 3600, 3665, 30965, 86400, 93745]) {
      expect(frontendFormat(s)).toBe(backendFormat(s))
    }
  })

  it('computes second-accurate hold seconds from review wall clock when exit_time is NULL and resolves on frontend too', () => {
    const t = trade({
      id: 1,
      entry_time: '2026-12-24 02:08',
      exit_time: null,
      review: 'MT5；原始墙钟 2026-12-24T02:08:45→2026-12-24T02:09:15'
    })
    expect(computeHoldSeconds(t)).toBe(30)
    expect(resolveHoldSeconds(t)).toBe(30)
    expect(resolveHoldSeconds({ hold_seconds: 30965, entry_time: t.entry_time })).toBe(30965)
  })

  it('beautifies legacy raw-second holding strings idempotently without touching thresholds', () => {
    const raw = '本笔交易持仓 789 秒，区间位置在 11.8%；最短持仓 45 秒，平均持仓约 610秒。单笔止损后至少等 180 秒。'
    const pretty = beautifyHoldDurationInText(raw)
    expect(pretty).toContain('持仓13分钟09秒')
    expect(pretty).toContain('最短持仓45秒')
    expect(pretty).toContain('平均持仓约10分钟10秒')
    expect(pretty).toContain('等 180 秒') // 非“持仓”语境的阈值不改动
    expect(beautifyHoldDurationInText(pretty)).toBe(pretty)
  })
})

describe('行情上下文口径：无未来函数与多空方向正确', () => {
  it('computes range_position_pct and 60m MFE/MAE only from pre-entry and in-hold bars (ignores later spikes)', () => {
    // 09:00-09:12 在 3590~3600 窄幅波动；10:30（平仓后一个多小时）出现极端高低点
    const earlyBars: KlineBarLike[] = []
    for (let m = 0; m <= 12; m += 1) {
      earlyBars.push({
        time: `2026-12-24 09:${String(m).padStart(2, '0')}`,
        open: 3595,
        high: 3600,
        low: 3590,
        close: 3598
      })
    }
    const futureSpike: KlineBarLike[] = [{ time: '2026-12-24 10:30', open: 3700, high: 4000, low: 3000, close: 3100 }]
    const t = trade({ id: 5, entry_time: '2026-12-24 09:10:00', exit_time: '2026-12-24 09:12:00', return_amount: -3 })
    const withFuture = buildTradeMarketContext(t, [...earlyBars, ...futureSpike])
    const withoutFuture = buildTradeMarketContext(t, earlyBars)
    expect(withFuture.range_position_pct).toBe(withoutFuture.range_position_pct)
    expect(withFuture.mfe_pct_60m).toBe(withoutFuture.mfe_pct_60m)
    expect(withFuture.mae_pct_60m).toBe(withoutFuture.mae_pct_60m)
    expect(withFuture.mfe_pct_60m).toBe(withFuture.mfe_pct_hold) // 持仓不足 60 分钟时窗口不超平仓时刻
  })
})

describe('逐笔序列事实、规则评分与日评级校准', () => {
  it('recognizes normal stop loss as good while flagging loss-chase + lot-increase chains as mistake', () => {
    const rows = [
      trade({
        id: 1,
        entry_time: '2026-12-28 09:00:00',
        exit_time: '2026-12-28 09:05:00',
        return_amount: -12,
        lots: 0.1,
        exit_type: '止损（SL）'
      }),
      trade({
        id: 2,
        entry_time: '2026-12-28 09:05:20',
        exit_time: '2026-12-28 09:05:40',
        return_amount: -8,
        lots: 0.2,
        exit_type: '止损'
      }),
      trade({
        id: 3,
        entry_time: '2026-12-28 11:00:00',
        exit_time: '2026-12-28 11:04:00',
        return_amount: -6,
        lots: 0.1
      })
    ]
    const facts = buildTradeSequenceFacts(rows)
    // t1 是正常止损亏损：无 K 线也必须判 good，不能给 unclear
    expect(scoreTradeByRules(rows[0], undefined, facts.get(1))).toBe('good')
    // t2 平仓后 20 秒重开 + 亏后手数翻倍 + 20 秒亏损秒平 → mistake
    expect(scoreTradeByRules(rows[1], undefined, facts.get(2))).toBe('mistake')
    const item = buildTradeRuleCritique(rows[1], undefined, facts.get(2))
    expect(item.verdict).toBe('mistake')
    expect(item.comment).toContain('持仓 20秒')
    expect(item.issues.length).toBeGreaterThan(0)
    // t3 正常止损且手数未放大 → good
    expect(scoreTradeByRules(rows[2], undefined, facts.get(3))).toBe('good')
  })

  it('calibrates day verdict from trade distribution and hard red lines (no all-一般)', () => {
    const baseSummary = {
      total: 10,
      closed: 10,
      pending: 0,
      wins: 6,
      losses: 4,
      flats: 0,
      net: 20,
      gross_profit: 100,
      gross_loss: 80,
      win_rate: 60,
      avg_win: 16,
      avg_loss: 20,
      payoff: 1.25,
      total_lots: 1,
      max_win_streak: 3,
      max_loss_streak: 2,
      max_trades_10m: 2,
      max_trades_60m: 4,
      same_direction_cluster: 2,
      after_loss_lot_increase: 0,
      avg_hold_seconds: 300,
      min_hold_seconds: 45,
      quick_exits: 0,
      rapid_reentries: 0,
      impulsive_exits: 0
    }
    const items = (g: number, m: number, b: number): ReviewTradeItem[] => [
      ...Array.from({ length: g }, (_, i) => ({ trade_id: i + 1, verdict: 'good' as const, issues: [], comment: '' })),
      ...Array.from({ length: m }, (_, i) => ({
        trade_id: g + i + 1,
        verdict: 'mixed' as const,
        issues: [],
        comment: ''
      })),
      ...Array.from({ length: b }, (_, i) => ({
        trade_id: g + m + i + 1,
        verdict: 'mistake' as const,
        issues: [],
        comment: ''
      }))
    ]
    expect(calibrateDayVerdict(items(9, 1, 0), baseSummary, []).verdict).toBe('合规')
    expect(calibrateDayVerdict(items(6, 3, 1), baseSummary, []).verdict).toBe('一般')
    expect(calibrateDayVerdict(items(4, 2, 6), baseSummary, []).verdict).toBe('较差')
    // 即使逐笔看起来尚可，亏后加码 >=2 或连亏 5 笔且净亏（如 12-28 真实画像）也判较差
    expect(
      calibrateDayVerdict(
        items(12, 10, 2),
        { ...baseSummary, after_loss_lot_increase: 2, max_loss_streak: 5, net: -103.68 },
        []
      ).verdict
    ).toBe('较差')
  })
})

describe('截断 JSON 修复与历史记录展示兼容', () => {
  it('repairs truncated LLM JSON so already-completed trade items survive max_tokens cut', () => {
    const truncated = `{"summary":"今日整体尚可","verdict":"一般","trades":[{"trade_id":1,"verdict":"good","issues":[],"comment":"本笔执行合规，保持即可。"},{"trade_id":2,"verdict":"mistake","issues":["追单"],"comment":"这一笔后半句写到一半被截`
    const parsed = extractJsonObject(truncated) as any
    expect(parsed).toBeTruthy()
    expect(parsed.summary).toBe('今日整体尚可')
    expect(Array.isArray(parsed.trades)).toBe(true)
    expect(parsed.trades.length).toBe(1)
    expect(parsed.trades[0].trade_id).toBe(1)
  })

  it('serializes legacy partial placeholders and rule fallback rows with honest labels and pretty durations', () => {
    const baseRow = {
      trade_date: '2026-12-26',
      status: 'completed',
      summary: '2026-12-26 单笔 AI 分析（尚未生成整日总结）',
      verdict: '一般',
      review_json: JSON.stringify({
        summary: '2026-12-26 单笔 AI 分析（尚未生成整日总结）',
        verdict: '一般',
        problems: [],
        trades: [{ trade_id: 324, verdict: 'unclear', issues: [], comment: '本笔持仓 789 秒，开仓在 12% 位置。' }],
        tomorrow_rules: [],
        cooling_line: ''
      }),
      markdown: '',
      model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      data_source: null,
      kline_meta: '{"single_trade_id":324}',
      input_fingerprint: null,
      note_memo_id: null,
      note_uploaded_at: null,
      note_error: null,
      created_at: '2026-12-26 06:00:00',
      updated_at: '2026-12-26 06:00:00'
    }
    const partial = serializeReview(baseRow)
    expect(partial.is_partial).toBe(true)
    expect(partial.verdict).toBe('部分指正')
    expect(partial.review!.trades[0].comment).toContain('持仓13分钟09秒')

    const fallback = serializeReview({
      ...baseRow,
      trade_date: '2026-12-28',
      summary: '2026-12-28 共 39 笔交易，AI 调用超时，以下为规则统计结果。',
      kline_meta: '{}',
      model: '规则降级'
    })
    expect(fallback.is_fallback).toBe(true)
    expect(fallback.verdict).toBe('无法判断')
    expect(fallback.ai_error).toContain('AI')
  })
})
