import { describe, expect, it } from 'vitest'
import {
  buildFallbackReview,
  buildKlineFlags,
  buildPrompt,
  buildSummary,
  buildTradeMarketContext,
  normalizeReview,
  type KlineBarLike,
  type ReviewTrade
} from '../src/lib/discipline'
import {
  ensureQuantifiedRules,
  enrichCritiqueComment,
  isQuantifiedRule,
  marketForAi,
  mustKeepRulesFromChecks,
  synthesizeRuleChecks,
  detectBehaviorTagsForTrades
} from '../src/lib/discipline-rules'
import { aggregateMistakeErrors, buildRecentMistake, type OverviewTrade } from '../src/lib/discipline-insights'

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
    timeframe: '5M',
    trade_type: null,
    patterns: null,
    exit_type: null,
    review: null,
    ...overrides
  }
}

function makeBars(startMinute: number, count: number, basePrice = 3600): KlineBarLike[] {
  const bars: KlineBarLike[] = []
  for (let i = 0; i < count; i += 1) {
    const totalMin = startMinute + i
    const hh = String(Math.floor(totalMin / 60) % 24).padStart(2, '0')
    const mm = String(totalMin % 60).padStart(2, '0')
    const p = basePrice + Math.sin(i / 15) * 3
    bars.push({ time: `2026-12-24 ${hh}:${mm}`, open: p, high: p + 1, low: p - 1, close: p + 0.5 })
  }
  return bars
}

describe('discipline quality upgrades', () => {
  it('buildSummary falls back to review second-level wall clocks for rapid reentries and quick exits when exit_time is NULL', () => {
    const rows = [
      trade({
        id: 1,
        entry_time: '2026-12-24 02:08',
        exit_time: null,
        return_amount: -10,
        review: '原始墙钟 2026-12-24T02:08:45→2026-12-24T02:09:15'
      }),
      trade({
        id: 2,
        entry_time: '2026-12-24 02:09',
        exit_time: null,
        return_amount: -8,
        lots: 0.2,
        review: '原始墙钟 2026-12-24T02:09:50→2026-12-24T02:11:50'
      })
    ]
    const summary = buildSummary(rows)
    // 旧逻辑只看 NULL 的 exit_time 与分钟级 entry_time：quick_exits 与 rapid_reentries 均为 0
    expect(summary.quick_exits).toBe(1) // 第一笔持仓 30 秒
    expect(summary.min_hold_seconds).toBe(30)
    expect(summary.rapid_reentries).toBe(1) // 02:09:15 平仓 → 02:09:50 开仓仅隔 35 秒
    expect(summary.after_loss_lot_increase).toBe(1)

    const fallback = buildFallbackReview('2026-12-24', rows, summary, '测试')
    expect(fallback.problems.some((p) => p.title.includes('60 秒内再次入场'))).toBe(true)
    expect(fallback.tomorrow_rules.every((r) => isQuantifiedRule(r))).toBe(true)
  })

  it('hides 60m window metrics for long holds and marks partial window coverage', () => {
    // 北京 16:08 到 19:55（约 3 小时 47 分 > 3600 秒）
    const longTrade = trade({
      id: 10,
      entry_time: '2026-12-24 10:08',
      review: '原始墙钟 2026-12-24T10:08:00→2026-12-24T13:55:00' // 北京 16:08 → 19:55
    })
    const fullBars = makeBars(9 * 60, 700) // 09:00 ~ 20:39 北京时间
    const ctx = buildTradeMarketContext(longTrade, fullBars, { alignMt5: true })
    expect(ctx.hold_seconds).toBeGreaterThan(3600)
    expect(ctx.hold_window_complete).toBe(true)

    const aiMarket = marketForAi(ctx)!
    expect(aiMarket.mfe_pct_60m).toBeNull()
    expect(aiMarket.mae_pct_60m).toBeNull()
    expect(aiMarket.mfe_pct_hold).not.toBeNull()
    expect(String(aiMarket.window_note)).toContain('60分钟')

    const flags = buildKlineFlags(longTrade, ctx)
    expect(flags.some((f) => f.includes('入场后60分钟'))).toBe(false)

    const prompt = buildPrompt('2026-12-24', [longTrade], buildSummary([longTrade]), [], { [longTrade.id]: ctx }, [])
    const payload = JSON.parse(prompt.user)
    expect(payload.trades[0].market.mfe_pct_60m).toBeNull()

    // K 线只到 18:00，持仓到 19:55：标记为部分区间并提示注明
    const partialBars = makeBars(9 * 60, 541)
    const partialCtx = buildTradeMarketContext(longTrade, partialBars, { alignMt5: true })
    expect(partialCtx.hold_window_complete).toBe(false)
    expect(String(marketForAi(partialCtx)?.window_note)).toContain('部分区间')
  })

  it('buildPrompt includes yesterday_rules and enforces quantified tomorrow rules + complete comments', () => {
    const rows = [trade({ id: 1, entry_time: '2026-12-24 09:00', exit_time: '2026-12-24 09:05' })]
    const summary = buildSummary(rows)
    const prompt = buildPrompt('2026-12-24', rows, summary, [], {}, [], [], {
      previousRules: { date: '2026-12-23', rules: ['每10分钟最多开2笔'] }
    })
    const payload = JSON.parse(prompt.user)
    expect(payload.yesterday_rules).toEqual({ date: '2026-12-23', rules: ['每10分钟最多开2笔'] })
    expect(prompt.system).toContain('rule_checks')
    expect(prompt.system).toContain('严禁只输出短语标签')

    const review = normalizeReview(
      {
        summary: '测试日评',
        verdict: '一般',
        problems: [],
        trades: [{ trade_id: 1, verdict: 'mistake', issues: ['追单'], comment: '入场偏急' }],
        tomorrow_rules: ['控制交易频率'],
        rule_checks: [{ rule: '每10分钟最多开2笔', status: '违反', trade_ids: [1, 999], note: '10分钟内连开4笔' }]
      },
      rows
    )!
    expect(review.rule_checks).toHaveLength(1)
    expect(review.rule_checks![0]).toMatchObject({ status: 'broken', trade_ids: [1] })
    expect(review.trades[0].comment.length).toBeGreaterThan(40)
    expect(review.trades[0].comment).toContain('。')
  })

  it('ensureQuantifiedRules rejects slogans, keeps unmet quantified rules first and caps at 3', () => {
    const rows = [
      trade({ id: 1, entry_time: '2026-12-24 09:00', return_amount: -20 }),
      trade({ id: 2, entry_time: '2026-12-24 09:01', return_amount: -15 })
    ]
    const summary = buildSummary(rows)
    const mustKeep = mustKeepRulesFromChecks([
      { rule: '连亏2笔后暂停30分钟不开仓', status: 'broken', trade_ids: [1], note: '未遵守' },
      { rule: '无数字口号规则', status: 'broken', trade_ids: [], note: '' }
    ])
    expect(mustKeep).toEqual(['连亏2笔后暂停30分钟不开仓'])
    const rules = ensureQuantifiedRules(['控制交易频率', '优化入场位置', '加强风险管理'], summary, {
      mustKeepRules: mustKeep
    })
    expect(rules[0]).toBe('连亏2笔后暂停30分钟不开仓')
    expect(rules.length).toBeGreaterThanOrEqual(2)
    expect(rules.length).toBeLessThanOrEqual(3)
    for (const r of rules) expect(isQuantifiedRule(r)).toBe(true)
  })

  it('synthesizeRuleChecks aligns every previous rule and fills missing AI judgments', () => {
    const prev = {
      date: '2026-12-23',
      rules: ['每10分钟最多开2笔', '连亏2笔暂停30分钟', '当日亏损达-50停止']
    }
    const result = synthesizeRuleChecks(
      prev,
      [{ rule: '连亏2笔暂停30分钟', status: 'broken', trade_ids: [5], note: '10:20连亏后继续开' }],
      true
    )
    expect(result).toHaveLength(3)
    expect(result.map((r) => r.rule)).toEqual(prev.rules)
    expect(result[1]).toMatchObject({ status: 'broken', trade_ids: [5] })
    expect(result[2].status).toBe('unknown')
    expect(synthesizeRuleChecks(prev, result, false)).toEqual([])
  })

  it('detects objective behavior tags without false positives on normal 60s stop losses and merges with dedupe', () => {
    const behaviorRows = [
      {
        id: 1,
        entry_time: '2026-12-24 09:00:00',
        exit_time: '2026-12-24 09:00:50',
        lots: 0.1,
        return_amount: -10,
        review: null
      },
      // 上面是 60 秒正常止损：不应打「提前入场」
      {
        id: 2,
        entry_time: '2026-12-24 09:02:00',
        exit_time: null,
        lots: 0.1,
        return_amount: -12,
        review: '原始墙钟 2026-12-24T09:02:00→2026-12-24T09:02:20'
      },
      // id2 持仓 20 秒亏损 → 提前入场
      {
        id: 3,
        entry_time: '2026-12-24 09:02:35',
        exit_time: '2026-12-24 09:05:00',
        lots: 0.2,
        return_amount: 5,
        review: null
      }
      // id3 距 id2 平仓(09:02:20)仅 15 秒 → 追单；且相对亏损前笔 0.1 手放大到 0.2 手 → 情绪化补仓
    ]
    const tagMap = detectBehaviorTagsForTrades(behaviorRows)
    expect(tagMap.get(1) || []).not.toContain('提前入场')
    expect(tagMap.get(2)).toContain('提前入场')
    expect(tagMap.get(3)).toEqual(expect.arrayContaining(['追单', '情绪化补仓']))

    const overviewRows: OverviewTrade[] = behaviorRows.map((r) => ({
      ...r,
      symbol: 'XAUUSD',
      direction: '多',
      trade_logic: '回踩',
      mistake_tags: r.id === 3 ? '追单' : null
    }))
    const merged = aggregateMistakeErrors(overviewRows, { includeAutoRules: true })
    const chase = merged.find((item) => item.tag === '追单')!
    expect(chase.count).toBe(1) // 手动与自动同时命中「追单」只计 1 次
    expect(chase.auto_count).toBe(1)

    const manualOnly = aggregateMistakeErrors(overviewRows, { includeAutoRules: false })
    expect(manualOnly.find((item) => item.tag === '提前入场')).toBeUndefined()
  })

  it('buildRecentMistake pairs preceding losing trade with lot-increased follow-up instead of isolated profit card', () => {
    const rows: OverviewTrade[] = [
      {
        id: 261,
        symbol: 'XAUUSD',
        direction: '多',
        lots: 0.1,
        entry_time: '2026-12-22 10:00:00',
        exit_time: '2026-12-22 10:05:00',
        return_amount: -25,
        trade_logic: '突破',
        review: null,
        mistake_tags: null
      },
      {
        id: 262,
        symbol: 'XAUUSD',
        direction: '多',
        lots: 0.3,
        entry_time: '2026-12-22 10:08:00',
        exit_time: '2026-12-22 10:20:00',
        return_amount: 30.3,
        trade_logic: '加仓追回',
        review: null,
        mistake_tags: null
      }
    ]
    const recent = buildRecentMistake(
      {
        trade_date: '2026-12-22',
        updated_at: '2026-12-22 20:00:00',
        review_json: JSON.stringify({
          problems: [
            {
              title: '亏损后加大手数',
              severity: 'high',
              trade_ids: [262],
              detail: '亏损后放大手数想快速回本',
              fix: '手数保持固定'
            }
          ]
        })
      },
      rows
    )!
    expect(recent.evidence_pairs).toBeDefined()
    expect(recent.evidence_pairs!.length).toBeGreaterThanOrEqual(1)
    expect(recent.evidence_pairs![0].from.id).toBe(261)
    expect(recent.evidence_pairs![0].to.id).toBe(262)
    expect(recent.evidence_pairs![0].label).toContain('倍')
  })
})
