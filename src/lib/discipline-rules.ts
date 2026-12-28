/**
 * 纪律复盘质量与客观规则引擎（纯函数，便于单元测试，运行时零 AI 消耗）：
 * - 明日规则量化校验与兜底替换（拒绝无数字口号）；
 * - 持仓窗口口径对齐（长持仓隐藏固定 60m 窗口指标，防止 AI 误评）；
 * - 逐笔点评过短时按真实指标补全为完整表述；
 * - 昨日规则今日验收对齐（一一对应、缺漏补齐）；
 * - 客观行为标签自动识别（映射到标准 MISTAKE_TAGS，不篡改用户原标签也可合并统计）。
 */

import type { DailySummary, ReviewTrade, RuleCheckItem, RuleCheckStatus, TradeMarketContext } from './discipline'
import { resolveWallClockTimes, wallClockToEpochSeconds } from './market-time'
import { computeHoldSeconds, formatHoldDuration } from './hold-duration'

export type { RuleCheckItem, RuleCheckStatus }

function toHalfWidthDigits(text: string): string {
  return String(text || '').replace(/[０-９]/g, (ch) => String(ch.charCodeAt(0) - 0xff10))
}

/** 判断规则是否包含可执行的数量阈值与约束动作，而非“加强风控”类口号。 */
export function isQuantifiedRule(text: string): boolean {
  const value = toHalfWidthDigits(String(text || '').trim())
  if (value.length < 8 || !/\d/.test(value)) return false
  return /分钟|秒|手|%|美元|美金|点|元|笔|次|停|不开|禁止|最多|不超|上限|暂停|休息|间隔|低于|高于|止损|收工/.test(value)
}

function avgLotsOf(summary: DailySummary): number {
  return summary.closed > 0
    ? summary.total_lots / summary.closed
    : summary.total > 0
      ? summary.total_lots / summary.total
      : 0.05
}

/** 按当天真实统计短板生成量化规则候选池（阈值贴合用户账户实际亏损与手数量级）。 */
export function buildQuantifiedRulePool(summary: DailySummary): string[] {
  const avgLoss = Number.isFinite(summary.avg_loss) && summary.avg_loss > 0 ? summary.avg_loss : 20
  const lossCap = Math.max(15, Math.round(avgLoss * 2.5))
  const avgLots = avgLotsOf(summary)
  const restartLots = Math.max(0.01, Math.floor(avgLots * 50) / 100) || 0.01
  const freqCap = summary.max_trades_10m >= 4 ? Math.max(2, summary.max_trades_10m - 2) : 3

  const pool = [
    {
      key: 'loss_pause',
      text: `当日累计净亏损达到 -${lossCap} 美元，或连续亏损 2 笔后，立即停止开仓至少 30 分钟`,
      relevant: summary.net < 0 || summary.max_loss_streak >= 2 || summary.after_loss_lot_increase > 0
    },
    {
      key: 'lot_growth',
      text: `上一笔亏损后下一单手数不得超过上一笔（手数放大 1.0 倍以上即禁开仓），单笔基础手数控制在 ${restartLots} 手以内`,
      relevant: summary.after_loss_lot_increase > 0
    },
    {
      key: 'reentry_gap',
      text: `上一笔平仓后至少间隔 3 分钟（180 秒）才允许开新仓，禁止平仓后 60 秒内反手或追单`,
      relevant: summary.rapid_reentries > 0
    },
    {
      key: 'frequency',
      text: `每 10 分钟最多开仓 ${freqCap} 笔，达到 ${freqCap} 笔后强制暂停 20 分钟复盘信号`,
      relevant: summary.max_trades_10m >= 4 || summary.max_trades_60m >= 6
    },
    {
      key: 'range_extreme',
      text: `不在当日价格区间的 85% 以上追多、15% 以下追空；接近区间边缘时至少等 5 分钟收线确认`,
      relevant: true
    },
    {
      key: 'hold_minimum',
      text: `杜绝30秒内冲动秒平：未确认信号不开仓，出现 2 笔持仓不足 30 秒的亏损单后，当日暂停开仓 30 分钟`,
      relevant: Number(summary.impulsive_exits || 0) > 0
    }
  ]
  pool.sort((a, b) => Number(b.relevant) - Number(a.relevant))
  return pool.map((item) => item.text)
}

function mapSloganToQuantified(rule: string, pool: string[]): string | null {
  const text = String(rule || '')
  if (/频率|频繁|节奏|手痒|密集/.test(text)) return pool.find((p) => p.includes('每 10 分钟')) || pool[0]
  if (/仓位|手数|重仓|风险|资金管理|止损金额/.test(text)) {
    return pool.find((p) => p.includes('手数不得超过')) || pool.find((p) => p.includes('净亏损')) || pool[0]
  }
  if (/入场|追单|追高|杀跌|位置|点位/.test(text)) return pool.find((p) => p.includes('85%')) || pool[0]
  if (/持仓|平仓|止盈|拿不住|过早|秒平/.test(text)) return pool.find((p) => p.includes('30 秒')) || pool[0]
  if (/亏损|连亏|加仓|报复|情绪/.test(text)) return pool.find((p) => p.includes('净亏损')) || pool[0]
  if (/间隔|休息|等待|确认/.test(text)) return pool.find((p) => p.includes('3 分钟')) || pool[0]
  return null
}

function dedupeKey(text: string): string {
  return toHalfWidthDigits(text)
    .replace(/[\s，。、：:（）()「」]/g, '')
    .slice(0, 10)
}

/**
 * 清洗并保证明日规则全部量化（含数字阈值）且不超过 3 条。
 * mustKeepRules：昨日验收为「违反 / 部分违反」且本身已量化的规则，优先保留继续执行，直到达标。
 */
export function ensureQuantifiedRules(
  inputRules: unknown,
  summary: DailySummary,
  options?: { mustKeepRules?: string[] }
): string[] {
  const pool = buildQuantifiedRulePool(summary)
  const result: string[] = []
  const seen = new Set<string>()
  const push = (text: string) => {
    const clean = String(text || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 72)
    // 拒绝一刀切“最低持仓时长”规则：短线止盈止损节奏因人而异，只约束冲动/频率/仓位行为，不强制拿满秒数。
    if (/持仓(?:时间)?\s*(?:至少|不少于|不低于|不得少于|满)\s*\d/.test(clean) || /拿满/.test(clean)) return false
    if (!isQuantifiedRule(clean)) return false
    const key = dedupeKey(clean)
    if (seen.has(key)) return false
    seen.add(key)
    result.push(clean)
    return true
  }

  for (const rule of (options?.mustKeepRules || []).slice(0, 2)) push(rule)

  const list = Array.isArray(inputRules) ? inputRules.map((v) => String(v || '')) : []
  for (const rule of list) {
    if (result.length >= 3) break
    if (push(rule)) continue
    const mapped = mapSloganToQuantified(rule, pool)
    if (mapped) push(mapped)
  }

  for (const candidate of pool) {
    if (result.length >= 3) break
    push(candidate)
  }
  return result.slice(0, 3)
}

/**
 * 传给 AI 的行情指标口径过滤：持仓 >60 分钟时隐藏固定 60m 窗口指标，避免模型拿前 1 小时套评数小时持仓。
 */
export function marketForAi(context: TradeMarketContext | undefined): Record<string, unknown> | null {
  if (!context) return null
  const isLongHold = context.hold_seconds !== null && context.hold_seconds > 3600
  const notes: string[] = []
  if (isLongHold) {
    notes.push(
      '本笔持仓超过60分钟，浮盈浮亏请只引用 mfe_pct_hold / mae_pct_hold（持仓全程口径）；mfe_pct_60m/mae_pct_60m 已置空，禁止提及60分钟窗口指标'
    )
  } else if (context.hold_seconds !== null && context.hold_seconds < 3600 && context.mfe_pct_60m !== null) {
    notes.push(
      '本笔持仓不足60分钟，mfe_pct_60m/mae_pct_60m 即为实际持仓期间浮盈浮亏（不含平仓后行情），请表述为“持仓期间”而非“60分钟内”'
    )
  }
  if (context.hold_window_complete === false) {
    notes.push('持仓区间 K 线未完整覆盖，mfe_pct_hold / mae_pct_hold 为部分区间近似值，点评引用时须注明“部分区间参考”')
  }
  const windowNote = notes.length ? notes.join('；') : null
  return {
    entry_vs_bar_pct: context.entry_vs_bar_pct,
    range_position_pct: context.range_position_pct,
    mfe_pct_60m: isLongHold ? null : context.mfe_pct_60m,
    mae_pct_60m: isLongHold ? null : context.mae_pct_60m,
    hold_seconds: context.hold_seconds,
    hold_duration: formatHoldDuration(context.hold_seconds),
    mfe_pct_hold: context.mfe_pct_hold,
    mae_pct_hold: context.mae_pct_hold,
    hold_window_complete: context.hold_window_complete ?? null,
    ema20_m15: context.ema20_m15,
    ema60_m15: context.ema60_m15,
    trend_at_entry: context.trend_at_entry,
    prior_day_change_pct: context.prior_day_change_pct,
    direction_alignment: context.direction_alignment,
    window_note: windowNote
  }
}

/** 当 AI 返回过短或半截短语的点评时，用真实数字与可执行建议补全为至少两句完整中文表述。 */
export function enrichCritiqueComment(
  rawComment: string,
  trade: ReviewTrade,
  market?: TradeMarketContext | null,
  verdict?: string
): string {
  let comment = String(rawComment || '')
    .trim()
    .replace(/\s+/g, ' ')
  if (!comment) comment = '本笔未返回详细文字说明'

  const hasNumber = /\d/.test(toHalfWidthDigits(comment))
  const hasSentenceEnd = comment.includes('。')
  if (comment.length >= 42 && hasNumber && hasSentenceEnd) return comment.slice(0, 300)

  const facts: string[] = []
  const ret = trade.return_amount === null || trade.return_amount === undefined ? null : Number(trade.return_amount)
  const holdSec = market?.hold_seconds ?? computeHoldSeconds(trade)
  if (ret !== null && Number.isFinite(ret)) facts.push(`本笔结果 ${ret >= 0 ? '+' : ''}${ret.toFixed(2)}`)
  if (holdSec !== null && holdSec !== undefined) {
    facts.push(`持仓 ${formatHoldDuration(holdSec)}`)
  }
  if (market?.range_position_pct !== null && market?.range_position_pct !== undefined) {
    facts.push(`开仓处于当日区间 ${market.range_position_pct}% 位置`)
  }
  const isLongHold = market?.hold_seconds !== null && market?.hold_seconds !== undefined && market.hold_seconds > 3600
  if (!isLongHold && market?.mfe_pct_60m !== null && market?.mfe_pct_60m !== undefined && market?.mae_pct_60m != null) {
    facts.push(`入场后 60 分钟最大浮盈/浮亏约 ${market.mfe_pct_60m}% / ${market.mae_pct_60m}%`)
  } else if (market?.mfe_pct_hold != null && market?.mae_pct_hold != null) {
    facts.push(`持仓期间最大浮盈/浮亏约 ${market.mfe_pct_hold}% / ${market.mae_pct_hold}%`)
  }
  const factSentence = facts.length
    ? `从数据看，${facts.slice(0, 3).join('，')}`
    : `从成交数据看，本笔手数为 ${trade.lots ?? '—'} 手，需结合开仓依据复核执行质量`

  const stripped = comment.replace(/[。；;，,\s]+$/, '')
  const isPlaceholder = /模型未返回|未返回详细|暂无可点评/.test(stripped)
  const detailSentence = isPlaceholder
    ? '当前缺少更细的执行说明'
    : stripped.includes('。') || stripped.length >= 25
      ? stripped.replace(/[。]+$/, '')
      : `表现为「${stripped}」`

  // 同档建议按品种/方向与结果给 3 种贴合场景的表述，避免补全时整屏几十句一模一样的套话。
  const variant = trade.id % 3
  const adviceSets: Record<string, string[]> = {
    good: [
      '执行到位：本次进出场按计划完成，下次继续先确认止损位与失效条件再下单',
      '保持即可：仓位与离场节奏平稳，下次仍按同一信号标准筛选开仓机会',
      '属于规范执行：入场与离场未出现失控迹象，延续当前止盈止损纪律即可'
    ],
    mixed: [
      '改进：下次开仓前多等 1 根信号 K 线确认方向，避免在波动未明朗时仓促进场',
      '改进：下单前先写好离场条件，持仓中不因短时跳动频繁手动改动止盈止损',
      '改进：单笔未达预期后先间隔 3 分钟冷静观察，确认结构未破坏再决定是否重做'
    ],
    mistake: [
      '改进：下次先把止损价写进交易单再进场，触及预设止损立即离场，亏损后 10 分钟内不加仓追单',
      '改进：连续出现同类冲动单时立即停手 20 分钟，当天剩余交易手数固定不再放大',
      '改进：开仓前强制核对近 15 分钟是否已连亏，触发连亏阈值先暂停 30 分钟再评估'
    ],
    unclear: [
      '建议：在日志中补充出场原因与止损位置后再复核本笔执行质量，未复盘前维持原手数',
      '建议：先补记本笔计划进场依据与实际离场触发点，后续同类单按同一标准对照执行'
    ]
  }
  const pool = adviceSets[verdict || 'unclear'] || adviceSets.unclear
  const advice = pool[variant % pool.length]

  return `${factSentence}。${detailSentence}；${advice}。`.slice(0, 300)
}

function normalizeCheckStatus(value: unknown): RuleCheckStatus {
  const text = String(value || '')
    .trim()
    .toLowerCase()
  if (text === 'kept' || text.includes('遵守') || text.includes('达成') || text.includes('做到')) return 'kept'
  if (text === 'broken' || text.includes('违反') || text.includes('违背') || text.includes('未遵守')) return 'broken'
  if (text === 'partial' || text.includes('部分')) return 'partial'
  return 'unknown'
}

export { normalizeCheckStatus }

/** 将 AI 输出的 rule_checks 与昨日规则一一对齐；漏写或规则降级时用兜底项补齐。 */
export function synthesizeRuleChecks(
  previousRules: { date: string; rules: string[] } | null,
  aiChecks: RuleCheckItem[] | undefined,
  enabled: boolean
): RuleCheckItem[] {
  if (!enabled || !previousRules || !previousRules.rules.length) return []
  const checks = Array.isArray(aiChecks) ? aiChecks : []
  const used = new Set<number>()
  const defaultNote: Record<RuleCheckStatus, string> = {
    kept: '当日执行记录未触发该规则的限制条件',
    broken: '当日交易触发了该规则的限制，需重点复盘相关交易',
    partial: '部分时段遵守了规则，但仍有个别交易触及边界',
    unknown: '现有字段不足以完全自动判定，请对照逐笔明细自行确认'
  }

  return previousRules.rules.slice(0, 3).map((ruleText) => {
    const target = toHalfWidthDigits(ruleText).slice(0, 14)
    const foundIndex = checks.findIndex(
      (c, idx) =>
        !used.has(idx) &&
        (c.rule === ruleText ||
          (target.length >= 6 && toHalfWidthDigits(c.rule).includes(target)) ||
          (toHalfWidthDigits(c.rule).length >= 6 && target.includes(toHalfWidthDigits(c.rule).slice(0, 10))))
    )
    if (foundIndex >= 0) {
      used.add(foundIndex)
      const found = checks[foundIndex]
      return {
        rule: ruleText,
        status: found.status,
        trade_ids: (found.trade_ids || []).slice(0, 12),
        note: (found.note && found.note.length >= 12
          ? found.note
          : `${found.note || ''}${defaultNote[found.status]}`
        ).slice(0, 160)
      }
    }
    return { rule: ruleText, status: 'unknown', trade_ids: [], note: defaultNote.unknown }
  })
}

/** 提取昨日未达标（broken/partial）且本身量化的规则，供今日规则优先保留迭代。 */
export function mustKeepRulesFromChecks(checks: RuleCheckItem[]): string[] {
  return checks
    .filter((item) => (item.status === 'broken' || item.status === 'partial') && isQuantifiedRule(item.rule))
    .map((item) => item.rule)
}

// ============================================================================
// 客观行为标签自动识别（0 AI 成本，只映射到现有 8 个标准标签）
// ============================================================================

const AUTO_BEHAVIOR_TAG_ORDER = ['追单', '情绪化补仓', '频繁交易', '重仓', '提前入场', '扛单']

interface TimedTrade {
  trade: {
    id: number
    lots: number | null
    entry_time: string
    exit_time: string | null
    return_amount: number | null
    review?: string | null
  }
  entrySec: number | null
  exitSec: number | null
}

function toTimed(trade: {
  id: number
  lots: number | null
  entry_time: string
  exit_time: string | null
  return_amount: number | null
  review?: string | null
}): TimedTrade {
  const wall = resolveWallClockTimes(trade)
  const entrySec = wall.entryWallClock
    ? wallClockToEpochSeconds(wall.entryWallClock)
    : wallClockToEpochSeconds(trade.entry_time)
  const exitSec = wall.exitWallClock
    ? wallClockToEpochSeconds(wall.exitWallClock)
    : trade.exit_time
      ? wallClockToEpochSeconds(trade.exit_time)
      : null
  return { trade, entrySec, exitSec }
}

/**
 * 基于客观硬指标识别行为标签：
 * - 追单：上一笔平仓后 60 秒内再次开仓（秒级 review 时间兜底）；
 * - 情绪化补仓：上一笔亏损、15 分钟内重开且手数放大 ≥10%；
 * - 频繁交易：任意连续 10 分钟窗口内开仓 ≥4 笔；
 * - 重仓：窗口内至少 5 笔交易，本单手数 ≥ 窗口平均手数 1.8 倍且 ≥0.1 手；
 * - 提前入场：开仓后 30 秒内即平仓且亏损（秒级冲动单；30-60 秒可能是正常止损，不误伤）；
 * - 扛单：持仓 ≥4 小时且最终亏损。
 */
export function detectBehaviorTagsForTrades(trades: TimedTrade['trade'][]): Map<number, string[]> {
  const timed = trades
    .map(toTimed)
    .sort((a, b) => (a.entrySec ?? Infinity) - (b.entrySec ?? Infinity) || a.trade.id - b.trade.id)
  const lotsValues = timed.map((t) => Number(t.trade.lots || 0)).filter((v) => v > 0)
  const avgLots = lotsValues.length >= 5 ? lotsValues.reduce((s, v) => s + v, 0) / lotsValues.length : 0
  const out = new Map<number, string[]>()
  const add = (id: number, tag: string) => {
    const list = out.get(id) || []
    if (!list.includes(tag)) list.push(tag)
    out.set(id, list)
  }

  for (let i = 0; i < timed.length; i += 1) {
    const cur = timed[i]
    const entrySec = cur.entrySec
    const lots = Number(cur.trade.lots || 0)
    const ret =
      cur.trade.return_amount === null || cur.trade.return_amount === undefined ? null : Number(cur.trade.return_amount)
    const hold = entrySec !== null && cur.exitSec !== null && cur.exitSec >= entrySec ? cur.exitSec - entrySec : null

    const prev = i > 0 ? timed[i - 1] : null
    if (prev && entrySec !== null) {
      if (prev.exitSec !== null && entrySec >= prev.exitSec && entrySec - prev.exitSec <= 60) {
        add(cur.trade.id, '追单')
      }
      const prevRet =
        prev.trade.return_amount === null || prev.trade.return_amount === undefined
          ? null
          : Number(prev.trade.return_amount)
      const prevLots = Number(prev.trade.lots || 0)
      if (
        prevRet !== null &&
        prevRet < 0 &&
        prev.entrySec !== null &&
        entrySec - prev.entrySec <= 15 * 60 &&
        prevLots > 0 &&
        lots >= prevLots * 1.1
      ) {
        add(cur.trade.id, '情绪化补仓')
      }
    }

    if (entrySec !== null) {
      const in10m = timed.filter((other) => other.entrySec !== null && Math.abs(other.entrySec - entrySec) <= 10 * 60)
      if (in10m.length >= 4) add(cur.trade.id, '频繁交易')
    }

    if (avgLots > 0 && lots >= avgLots * 1.8 && lots >= 0.1) add(cur.trade.id, '重仓')
    if (hold !== null && hold > 0 && hold <= 30 && ret !== null && ret < 0) add(cur.trade.id, '提前入场')
    if (hold !== null && hold >= 4 * 3600 && ret !== null && ret < 0) add(cur.trade.id, '扛单')
  }

  return new Map(
    [...out.entries()].map(([id, tags]) => [id, AUTO_BEHAVIOR_TAG_ORDER.filter((tag) => tags.includes(tag))])
  )
}

/** 逐笔判定的统一标准说明（日评批次与单笔立即分析共用，保证口径一致）。 */
export const TRADE_VERDICT_RUBRIC = [
  'verdict 判定标准（评价执行纪律，不看单笔盈亏正负；亏损但按计划止损离场同样可判 good）：',
  '- good：正常止盈或止损离场、仓位合理、没有追单或亏后报复性下单等证据。持仓时间短本身完全不算瑕疵，13 秒止盈也可以是 good。',
  '- mixed：轻度瑕疵但未到失控——如追在区间极端位置小亏、平仓后 1-3 分钟内反复重开、浮盈大幅回吐后才勉强离场。',
  '- mistake：明确行为失控证据——亏后放大手数（sequence_notes 有“亏后加码”）、60 秒内追单且亏损、30 秒内亏损秒平、≥4 小时亏损硬扛、或 sequence_notes 指出的连亏伴随密集追开。',
  '- unclear：仅当盈亏与持仓时长全部缺失才用；严禁仅因无 K 线、timeframe 未记录或区间位置缺失而判 unclear。',
  '注意：return_amount 是美元（USD）盈亏，引用时写“+12.00美元”或直接写“+12.00”，严禁写成人民币“元”（例如禁止写“亏损6元”）。'
].join('\n')

/** 单笔立即分析 system prompt（runSingleTradeAnalysis 与测试共用同一来源）。 */
export function buildSingleCritiqueSystemPrompt(): string {
  return [
    '你是一名严格、客观的交易纪律复盘教练，只针对这一笔交易做具体逐笔指正。',
    '只根据提供的成交数据、sequence_notes 序列事实、对齐后的 K 线特征和历史记忆分析，严禁编造行情点位或指标，不预测下一笔涨跌。exit_type 含“止损”且盈利的交易通常是移动止损保护利润，属于良好纪律。',
    TRADE_VERDICT_RUBRIC,
    'comment 写作要求：写 65-130 字的 2-3 句完整中文句子：第 1 句引用至少 2 个真实数字陈述事实（持仓时长直接引用 market.hold_duration 如“8小时36分钟05秒”，严禁写“789秒”这类原始秒数），第 2 句结合本笔独有特点（浮盈回撤、入场点位、与上一笔间隔、手数变化）讲清为什么是这个档位（严禁照抄判定标准原句），第 3 句给出带数字阈值的具体动作。',
    '只输出一个 JSON 对象：{"verdict":"good|mixed|mistake|unclear","issues":["不超过3个简短标签，每个10字内；good 且无问题时可为空数组"],"comment":"完整2-3句具体点评"}'
  ].join('\n')
}
