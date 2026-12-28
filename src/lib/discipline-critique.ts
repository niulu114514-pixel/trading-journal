import {
  buildKlineFlags,
  buildTradeStrengths,
  computeHoldSeconds,
  formatHoldDuration,
  type DailySummary,
  type ReviewProblem,
  type ReviewTrade,
  type ReviewTradeItem,
  type SymbolKlineContext,
  type TradeMarketContext
} from './discipline'
import { enrichCritiqueComment, marketForAi, TRADE_VERDICT_RUBRIC } from './discipline-rules'
import { beautifyHoldDurationInText } from './hold-duration'
import { resolveWallClockTimes, wallClockToEpochSeconds } from './market-time'

export type TradeVerdict = ReviewTradeItem['verdict']

export interface VerdictCounts {
  good: number
  mixed: number
  mistake: number
  unclear: number
}

/**
 * 逐笔交易序列事实（只用本笔及之前已经发生的数据，无未来函数）：
 * 给 AI 提供明确的跨笔纪律证据（秒级重开、亏后加码、连亏序号、10 分钟密度），避免模型凭感觉猜。
 */
export interface TradeSequenceFacts {
  prevExitGapSec: number | null
  rapidReentry: boolean
  afterLossLotIncrease: boolean
  prevLoss: boolean
  lossStreakIndex: number
  entriesInPrior10m: number
  notes: string[]
}

function wallSeconds(text: string | null | undefined): number | null {
  return wallClockToEpochSeconds(text || null)
}

export function buildTradeSequenceFacts(trades: ReviewTrade[]): Map<number, TradeSequenceFacts> {
  const timed = trades
    .map((trade) => {
      const wall = resolveWallClockTimes(trade)
      const entrySec = wall.entryWallClock ? wallSeconds(wall.entryWallClock) : null
      const exitSec = wall.exitWallClock ? wallSeconds(wall.exitWallClock) : null
      return { trade, entrySec, exitSec }
    })
    .sort((a, b) => (a.entrySec ?? Infinity) - (b.entrySec ?? Infinity) || a.trade.id - b.trade.id)

  const result = new Map<number, TradeSequenceFacts>()
  let lossStreak = 0

  for (let i = 0; i < timed.length; i += 1) {
    const cur = timed[i]
    const prev = i > 0 ? timed[i - 1] : null
    const ret =
      cur.trade.return_amount === null || cur.trade.return_amount === undefined ? null : Number(cur.trade.return_amount)
    const prevRet = prev && prev.trade.return_amount !== null ? Number(prev.trade.return_amount) : null
    const prevLots = prev ? Number(prev.trade.lots || 0) : 0
    const lots = Number(cur.trade.lots || 0)

    const prevExitGapSec =
      prev && prev.exitSec !== null && cur.entrySec !== null && cur.entrySec >= prev.exitSec
        ? Math.round(cur.entrySec - prev.exitSec)
        : null
    const rapidReentry = prevExitGapSec !== null && prevExitGapSec <= 60
    const prevLoss = prevRet !== null && prevRet < 0
    const afterLossLotIncrease = prevLoss && prevLots > 0 && lots > prevLots * 1.05

    if (ret !== null && ret < 0) lossStreak += 1
    else if (ret !== null) lossStreak = 0

    let entriesInPrior10m = 0
    if (cur.entrySec !== null) {
      for (const other of timed) {
        if (other.entrySec !== null && other.entrySec <= cur.entrySec && other.entrySec >= cur.entrySec - 600) {
          entriesInPrior10m += 1
        }
      }
    }

    const notes: string[] = []
    if (prevExitGapSec !== null && prevExitGapSec <= 60) {
      notes.push(`上一笔平仓后仅隔 ${formatHoldDuration(prevExitGapSec)} 即再次开仓（60秒内追单/重开）`)
    } else if (prevExitGapSec !== null && prevExitGapSec <= 180) {
      notes.push(`距上一笔平仓间隔 ${formatHoldDuration(prevExitGapSec)}`)
    }
    if (afterLossLotIncrease) {
      notes.push(`上一笔亏损后手数由 ${prevLots} 手放大到 ${lots} 手（亏后加码）`)
    }
    if (lossStreak >= 2) notes.push(`本笔为连续第 ${lossStreak} 笔亏损`)
    if (entriesInPrior10m >= 4) notes.push(`含本笔在内近 10 分钟已开仓 ${entriesInPrior10m} 笔（频率密集）`)
    if (cur.trade.exit_type && String(cur.trade.exit_type).includes('止损') && ret !== null && ret > 0) {
      notes.push('出场方式标记为止损但本笔盈利，属移动止损/保本止损保护利润')
    }

    result.set(cur.trade.id, {
      prevExitGapSec,
      rapidReentry,
      afterLossLotIncrease,
      prevLoss,
      lossStreakIndex: lossStreak,
      entriesInPrior10m,
      notes
    })
  }
  return result
}

/**
 * 本地确定性逐笔评分（用于局部批次失败补位与规则统计参考，保证正常止损不背锅、短线持仓不背锅）：
 * - mistake：明确的失控证据（亏后加码、60秒内追单且亏、30秒内秒平且亏、≥4小时亏损扛单、连亏≥4笔仍在开、10分钟≥5笔且亏）；
 * - mixed：轻度瑕疵（60秒内重开但未亏/追单未亏、3连亏中继续试单、10分钟≥4笔密集单、多重不利位置叠加且亏损）；
 * - good：其余（含正常止损亏损单与正常短线止盈单）；
 * - unclear：仅当盈亏与持仓时长全部缺失。
 */
export function scoreTradeByRules(
  trade: ReviewTrade,
  market: TradeMarketContext | undefined,
  facts?: TradeSequenceFacts
): TradeVerdict {
  const hold = market?.hold_seconds ?? computeHoldSeconds(trade)
  const ret = trade.return_amount === null || trade.return_amount === undefined ? null : Number(trade.return_amount)
  if (ret === null && hold === null) return 'unclear'

  const loss = ret !== null && ret < 0
  const streak = Number(facts?.lossStreakIndex || 0)
  const dense = Number(facts?.entriesInPrior10m || 0)
  // 连亏本身不是违规（固定手数按计划止损是纪律）；只有「连亏 + 仍在密集追开/秒级重开」才升级为失控。
  if (
    facts?.afterLossLotIncrease ||
    (facts?.rapidReentry && loss) ||
    (hold !== null && hold <= 30 && loss) ||
    (hold !== null && hold >= 4 * 3600 && loss) ||
    (streak >= 4 && (facts?.rapidReentry || dense >= 3)) ||
    (dense >= 5 && loss)
  ) {
    return 'mistake'
  }

  const flags = buildKlineFlags(trade, market)
  const chaseExtreme = flags.some((f) => f.includes('追多') || f.includes('追空'))
  if (
    facts?.rapidReentry ||
    (streak >= 3 && dense >= 2) ||
    dense >= 4 ||
    (loss && (chaseExtreme || flags.length >= 2))
  ) {
    return 'mixed'
  }
  return 'good'
}

/** 生成本地规则逐笔点评（具体引用本笔真实数字与序列事实，不用千篇一律的套话）。 */
export function buildTradeRuleCritique(
  trade: ReviewTrade,
  market: TradeMarketContext | undefined,
  facts?: TradeSequenceFacts
): ReviewTradeItem {
  const verdict = scoreTradeByRules(trade, market, facts)
  const hold = market?.hold_seconds ?? computeHoldSeconds(trade)
  const ret = trade.return_amount === null || trade.return_amount === undefined ? null : Number(trade.return_amount)
  const isShort = String(trade.direction || '').includes('空')

  const parts: string[] = []
  if (ret !== null) parts.push(`${trade.direction || ''}单结果 ${ret >= 0 ? '+' : ''}${ret.toFixed(2)}`)
  if (hold !== null) parts.push(`持仓 ${formatHoldDuration(hold)}`)
  if (market?.range_position_pct !== null && market?.range_position_pct !== undefined) {
    parts.push(`开仓处于近4小时区间 ${market.range_position_pct}% 位置`)
  }
  if (market?.mfe_pct_hold != null && market?.mae_pct_hold != null) {
    parts.push(
      `持仓期浮盈/浮亏约 ${market.mfe_pct_hold}%/${market.mae_pct_hold}%${market.hold_window_complete === false ? '（部分区间参考）' : ''}`
    )
  }
  const factSentence = parts.length ? parts.slice(0, 4).join('，') : `手数 ${trade.lots ?? '—'} 手，执行数据待补全`

  const issues: string[] = []
  let judgeSentence = ''
  if (facts?.afterLossLotIncrease) issues.push('亏损后放大手数')
  if (facts?.rapidReentry) issues.push('平仓后60秒内重开')
  if (hold !== null && hold <= 30 && ret !== null && ret < 0) issues.push('冲动秒平亏损')
  if (hold !== null && hold >= 4 * 3600 && ret !== null && ret < 0) issues.push('长持仓亏损未止损')
  if (Number(facts?.lossStreakIndex || 0) >= 3 && verdict !== 'good') {
    issues.push(`连续第${facts!.lossStreakIndex}笔亏损`)
  }
  if (Number(facts?.entriesInPrior10m || 0) >= 4) issues.push('10分钟密集开仓')
  const chaseFlag = buildKlineFlags(trade, market).find((f) => f.includes('追多') || f.includes('追空'))
  if (chaseFlag) issues.push(isShort ? '低位追空' : '高位追多')

  if (verdict === 'mistake') {
    if (facts?.afterLossLotIncrease) {
      judgeSentence = `上一笔亏损后手数放大，存在急于回本倾向；下一笔手数不得超过上一笔（${trade.lots ?? '—'} 手），连亏 2 笔后先暂停 30 分钟`
    } else if (hold !== null && hold <= 30 && ret !== null && ret < 0) {
      judgeSentence = `开仓不足 ${formatHoldDuration(hold)} 即亏损离场，信号确认不充分；未确认结构前不开仓，避免 30 秒内反复试单`
    } else if (hold !== null && hold >= 4 * 3600 && ret !== null && ret < 0) {
      judgeSentence = `持仓超 4 小时仍亏损离场，止损执行偏慢；单笔浮亏触及预设额度立即离场，不以扛单等回本`
    } else if (facts?.rapidReentry) {
      judgeSentence = `上一笔平仓后仅隔 ${formatHoldDuration(facts.prevExitGapSec)} 就追进且亏损；每次平仓后强制间隔 5 分钟再评估新信号`
    } else {
      judgeSentence = `连续亏损或密集开仓节奏下未执行停手纪律；连亏达到 2 笔后暂停 30 分钟，每 10 分钟开仓不超过 3 笔`
    }
  } else if (verdict === 'mixed') {
    if (facts?.rapidReentry) {
      judgeSentence = `本笔与上一笔间隔仅 ${formatHoldDuration(facts.prevExitGapSec)}，重开节奏偏急；下次平仓后先等满 3 分钟确认新信号再下单`
    } else if (chaseFlag) {
      judgeSentence = `入场靠近区间极端位置（${chaseFlag}），赔率位置一般；等回踩近4小时区间中段或收线确认后再进场`
    } else if (Number(facts?.entriesInPrior10m || 0) >= 4) {
      judgeSentence = `近 10 分钟开仓达到 ${facts!.entriesInPrior10m} 笔，节奏偏密；每 10 分钟控制在 3 笔以内，超量休息 20 分钟`
    } else {
      judgeSentence = `处于连续亏损过程中的试单，虽手数未继续放大但仍需控制节奏；下一笔先写清失效条件再执行`
    }
  } else if (verdict === 'good') {
    issues.length = 0
    if (ret !== null && ret < 0) {
      judgeSentence = `虽产生亏损但属正常止损/计划内结果，未出现加码或连续追单；保持固定手数与既定离场纪律即可`
    } else {
      judgeSentence = `进出场节奏与手数控制平稳，未触发追单或亏后加码信号；延续当前信号确认与仓位标准`
    }
  } else {
    issues.push('核心结果缺失')
    judgeSentence = `盈亏与平仓数据不完整；补齐出场时间与出场原因后再对照计划复核`
  }

  return {
    trade_id: trade.id,
    verdict,
    issues: issues.slice(0, 3),
    comment: `${factSentence}。${judgeSentence}。`.slice(0, 300)
  }
}

/**
 * 日评级确定性校准：由「校准后的逐笔分布 + 当日硬性行为红线」得出，保证日评级与逐笔结果不再互相矛盾。
 * - 合规：零纪律失误、瑕疵占比 ≤30%、无亏后加码、无严重高危问题（正常止损亏损日同样可评合规）；
 * - 较差：失误占比 ≥35%，或亏后加码 ≥2 次、连亏 ≥4 笔且当日净亏、冲动亏损秒平 ≥3 笔、秒级重开 ≥5 次等失控红线；
 * - 一般：介于两者之间的有瑕疵但尚可控交易日。
 */
export function calibrateDayVerdict(
  tradeItems: ReviewTradeItem[],
  summary: DailySummary,
  problems: ReviewProblem[]
): { verdict: '合规' | '一般' | '较差' | '无法判断'; counts: VerdictCounts } {
  const counts: VerdictCounts = { good: 0, mixed: 0, mistake: 0, unclear: 0 }
  for (const item of tradeItems) {
    if (item.verdict in counts) counts[item.verdict] += 1
  }
  const known = counts.good + counts.mixed + counts.mistake
  if (known === 0) return { verdict: '无法判断', counts }

  const badRatio = counts.mistake / known
  const mixedRatio = counts.mixed / known
  const hardBad =
    summary.after_loss_lot_increase >= 2 ||
    (summary.max_loss_streak >= 6 && summary.net < 0) ||
    summary.rapid_reentries >= 5 ||
    Number(summary.impulsive_exits || 0) >= 3 ||
    badRatio >= 0.35 ||
    (counts.mistake >= 3 && problems.some((p) => p.severity === 'high'))

  if (hardBad) return { verdict: '较差', counts }

  const cleanEnough =
    counts.mistake === 0 &&
    mixedRatio <= 0.3 &&
    summary.after_loss_lot_increase === 0 &&
    summary.max_loss_streak <= 4 &&
    summary.rapid_reentries <= 1 &&
    Number(summary.impulsive_exits || 0) === 0 &&
    !problems.some((p) => p.severity === 'high')

  if (cleanEnough) return { verdict: '合规', counts }
  return { verdict: '一般', counts }
}

function normalizeVerdictValue(raw: unknown): TradeVerdict | '' {
  const v = String(raw || '')
    .trim()
    .toLowerCase()
  if (v === 'good' || v === '合规') return 'good'
  if (v === 'mixed' || v === '有瑕疵' || v === '一般') return 'mixed'
  if (v === 'mistake' || v === '错误' || v === '较差') return 'mistake'
  if (v === 'unclear' || v === '数据不足' || v === '待核实') return 'unclear'
  return ''
}

/** 清洗单条 AI 逐笔点评；verdict 与 comment 均有效才返回，否则返回 null 交给本地规则补位。 */
export function normalizeTradeCritiqueItem(
  rawItem: any,
  trade: ReviewTrade,
  market?: TradeMarketContext | null
): ReviewTradeItem | null {
  if (!rawItem || typeof rawItem !== 'object') return null
  const verdict = normalizeVerdictValue(rawItem.verdict)
  let comment = beautifyHoldDurationInText(typeof rawItem.comment === 'string' ? rawItem.comment.trim() : '').slice(
    0,
    300
  )
  if (!verdict || !comment) return null
  // 简单补全过短点评（少于 28 字或没有数字）以保留 AI 原意并补足事实数字。
  if (comment.length < 28 || !/\d/.test(comment)) {
    comment = enrichCritiqueComment(comment, trade, market, verdict)
  } else {
    comment = beautifyHoldDurationInText(comment)
  }
  const issuesRaw = Array.isArray(rawItem.issues)
    ? rawItem.issues
    : typeof rawItem.issues === 'string' && rawItem.issues.trim()
      ? rawItem.issues.split(/[,，、]/)
      : []
  const issues = issuesRaw
    .map((x: unknown) =>
      String(x || '')
        .trim()
        .slice(0, 14)
    )
    .filter((s: string) => Boolean(s) && s !== '无问题' && s !== '无')
    .slice(0, 3)
  return { trade_id: trade.id, verdict, issues: verdict === 'good' ? issues.slice(0, 1) : issues, comment }
}

/** 规整日级总评 JSON（不含逐笔数组）。 */
export function normalizeDaySummaryPart(
  raw: any,
  validTradeIds: Set<number>
): {
  summary: string
  verdict: string
  problems: ReviewProblem[]
  tomorrow_rules: string[]
  cooling_line: string
  rule_checks: any[]
} | null {
  if (!raw || typeof raw !== 'object' || typeof raw.summary !== 'string' || !raw.summary.trim()) return null
  const verdictRaw = String(raw.verdict || '').trim()
  const verdict = ['合规', '一般', '较差'].includes(verdictRaw) ? verdictRaw : '一般'
  const problems: ReviewProblem[] = Array.isArray(raw.problems)
    ? raw.problems
        .slice(0, 4)
        .map((item: any): ReviewProblem => ({
          title: String(item?.title || '')
            .trim()
            .slice(0, 50),
          severity: (['high', 'medium', 'low'].includes(String(item?.severity))
            ? item.severity
            : 'medium') as ReviewProblem['severity'],
          trade_ids: Array.isArray(item?.trade_ids)
            ? Array.from(
                new Set<number>(
                  (item.trade_ids as unknown[]).map(Number).filter((id) => Number.isFinite(id) && validTradeIds.has(id))
                )
              ).slice(0, 10)
            : [],
          detail: beautifyHoldDurationInText(String(item?.detail || '').trim()).slice(0, 140),
          fix: String(item?.fix || '')
            .trim()
            .slice(0, 80)
        }))
        .filter((p: ReviewProblem) => Boolean(p.title && (p.detail || p.fix)))
    : []
  return {
    summary: beautifyHoldDurationInText(raw.summary.trim()).slice(0, 240),
    verdict,
    problems,
    tomorrow_rules: Array.isArray(raw.tomorrow_rules)
      ? raw.tomorrow_rules
          .map((v: unknown) => String(v || '').trim())
          .filter(Boolean)
          .slice(0, 5)
      : [],
    cooling_line: String(raw.cooling_line || '')
      .trim()
      .slice(0, 60),
    rule_checks: Array.isArray(raw.rule_checks) ? raw.rule_checks.slice(0, 5) : []
  }
}

/** 日评「总评调用」Prompt：只产总结/问题/规则/验收，输出控制在 ~1000-1400 token，避免一次写几千字超时。 */
export function buildDaySummaryPrompt(
  dateKey: string,
  trades: ReviewTrade[],
  summary: DailySummary,
  marketContexts: SymbolKlineContext[],
  tradeContexts: Record<number, TradeMarketContext>,
  klineWarnings: string[],
  memories: Array<{ content: string; trigger_text?: string | null; pinned?: boolean }>,
  options?: { previousRules?: { date: string; rules: string[] } | null }
): { system: string; user: string } {
  const prevRules = options?.previousRules?.rules?.slice(0, 3) || []
  const system = [
    '你是一名客观、严格的交易纪律复盘教练，负责输出「整日总评、主要问题、明日规则与昨日规则验收」。',
    '只评价执行纪律（进出场依据、手数与加仓、频率与追单、止损止盈执行、计划一致性），不预测行情、不给下一笔具体买卖方向，严禁编造未提供的点位或指标。',
    '重要纪律观：纪律好坏不等于当天盈亏正负——按计划止损的亏损日是合规，重仓赌赢的盈利日也可能是较差。用户做短线/剥头皮（日内多笔、分钟级持仓）属于正常风格：持仓短本身不是错，正常止损离场（exit_type 含止损）是执行纪律而非犯错。移动止损导致的盈利平仓也是好执行。',
    '所有数字必须来自输入 JSON；描述持仓时长优先使用输入里的 hold_duration 文本（如“8小时36分钟05秒”“5分钟08秒”），严禁写“789秒”这类原始秒数。',
    'verdict 只能是 合规 / 一般 / 较差（参考标准：合规=执行整体规范无失控；一般=有局部瑕疵但总体可控；较差=出现明显情绪化失控、频繁亏后加码或密集报复交易；无 K 线数据不是判较差的依据）。',
    '明日规则 tomorrow_rules 必须 2-3 条，每条 ≤45 字且含阿拉伯数字阈值 + 触发条件 + 具体动作（例如“每10分钟最多开3笔，超出暂停20分钟”“连续亏损2笔后暂停30分钟不开仓”），严禁“加强风控”式口号，也严禁“每笔持仓至少X秒”这类一刀切最低持仓时长规则。',
    '不要把「持仓时间短」本身列为问题：正常短线止盈止损离场是执行良好；只有当日亏损冲动秒平（30秒内亏损平仓）达到 ≥3 笔时才可作为一条中/低风险问题，且改法写“开仓前确认信号，不在30秒内冲动反手砍仓”，不要要求持仓必须拿满多少秒。problems[].fix 必须带具体数字阈值。',
    prevRules.length
      ? '输入 yesterday_rules 是昨日定下的规则：rule_checks 必须逐条对应（数量与顺序一致，rule 字段原样复制规则原文），status 只能是 kept/broken/partial/unknown，trade_ids 填真实相关交易 ID（无则空数组），note 25-45 字带今日数字依据。'
      : '无昨日规则需要验收，rule_checks 输出空数组 []。',
    '只输出一个 JSON 对象，不要 Markdown 代码块，不要输出 trades 逐笔数组（逐笔由其他并行任务生成）：',
    '{"summary":"100字以内整体总结，先讲执行质量再讲结果特征","verdict":"合规|一般|较差","problems":[{"title":"问题标题","severity":"high|medium|low","trade_ids":[1,2],"detail":"≤65字真实数字证据","fix":"≤35字具体改法"}],"tomorrow_rules":["规则1","规则2"],"cooling_line":"≤40字降温提醒","rule_checks":[]}',
    '约束：problems 0-4 条（没有明显问题就给空数组 [] 或最多 1 条低优先级改进点，严禁硬凑高危问题），按严重度排序，trade_ids 只能从输入 id 中选。'
  ].join('\n')

  const behaviorNotes: string[] = []
  if (summary.after_loss_lot_increase > 0) behaviorNotes.push(`亏损后加大手数 ${summary.after_loss_lot_increase} 次`)
  if (summary.max_loss_streak >= 2) behaviorNotes.push(`当日最长连续亏损 ${summary.max_loss_streak} 笔`)
  if (summary.rapid_reentries > 0) behaviorNotes.push(`平仓后 60 秒内再次开仓 ${summary.rapid_reentries} 次`)
  if (summary.max_trades_10m >= 4)
    behaviorNotes.push(`10 分钟内最多开仓 ${summary.max_trades_10m} 笔，1 小时最多 ${summary.max_trades_60m} 笔`)
  if (summary.min_hold_seconds !== null) {
    behaviorNotes.push(
      `最短持仓 ${formatHoldDuration(summary.min_hold_seconds)}，平均持仓 ${formatHoldDuration(summary.avg_hold_seconds)}，30 秒内亏损秒平 ${summary.impulsive_exits || 0} 笔`
    )
  }

  const seqNotes = buildSequenceNotesById(trades)
  const payload = {
    date: dateKey,
    yesterday_rules: prevRules.length ? { date: options?.previousRules?.date, rules: prevRules } : null,
    summary: {
      total: summary.total,
      closed: summary.closed,
      pending: summary.pending,
      wins: summary.wins,
      losses: summary.losses,
      net: summary.net,
      win_rate: summary.win_rate,
      payoff: summary.payoff,
      total_lots: summary.total_lots,
      avg_win: summary.avg_win,
      avg_loss: summary.avg_loss,
      max_loss_streak: summary.max_loss_streak,
      max_win_streak: summary.max_win_streak,
      after_loss_lot_increase: summary.after_loss_lot_increase,
      rapid_reentries: summary.rapid_reentries,
      max_trades_10m: summary.max_trades_10m
    },
    behavior_notes: behaviorNotes,
    market_overview: marketContexts.map((m) => ({
      symbol: m.symbol,
      days: m.days.map((d) => ({ date: d.date, change_pct: d.change_pct, high: d.high, low: d.low }))
    })),
    kline_warnings: klineWarnings.slice(0, 3),
    memories: memories.slice(0, 8).map((m) => String(m.content || '').slice(0, 100)),
    trades: trades.slice(0, 100).map((t) => {
      const wall = resolveWallClockTimes(t)
      const m = tradeContexts[t.id]
      return {
        id: t.id,
        time: (wall.entryWallClock || t.entry_time || '').slice(11) || t.entry_time,
        hold_duration: formatHoldDuration(computeHoldSeconds(t)),
        symbol: t.symbol,
        dir: t.direction,
        lots: t.lots,
        ret: t.return_amount,
        res: t.result,
        exit_type: t.exit_type,
        seq: seqNotes.get(t.id)?.notes || [],
        alerts: buildKlineFlags(t, m).slice(0, 3),
        pos: m?.range_position_pct ?? null
      }
    })
  }
  return { system, user: JSON.stringify(payload) }
}

function buildSequenceNotesById(trades: ReviewTrade[]): Map<number, TradeSequenceFacts> {
  return buildTradeSequenceFacts(trades)
}

/** 单批逐笔点评 Prompt（每批约 10 笔，输出 ~900 token 内，十几秒即可完成，彻底避免大批次超时截断）。 */
export function buildTradeBatchPrompt(
  dateKey: string,
  batchTrades: ReviewTrade[],
  tradeContexts: Record<number, TradeMarketContext>,
  factsMap: Map<number, TradeSequenceFacts>,
  options?: {
    previousRules?: { date: string; rules: string[] } | null
    memories?: Array<{ content: string; pinned?: boolean }>
  }
): { system: string; user: string } {
  const system = [
    '你是交易纪律复盘教练，负责这一小批交易的逐笔纪律指正（只评价这几笔，不要写整日总结）。',
    TRADE_VERDICT_RUBRIC,
    '字段说明：pos 是开仓前 4 小时已走区间的位置百分位（0-100，越高越接近前高，不含未来行情）；mfe_h/mae_h 是实际持仓期最大浮盈/浮亏%；mfe/m为前60分钟窗口（仅持仓≥60分钟给出，否则为 null）。alerts 是风险线索（不等于违规），strengths 是亮点，sequence_notes 是跨笔事实（如亏后加码、追单间隔），判断不得与 sequence_notes 矛盾（有“亏后加码”事实时不能判 good）。',
    '持仓时长一律引用 hold_duration 原文（如“8小时36分钟05秒”“5分钟08秒”），禁止写“789秒”。window 字段若提到长持仓或部分区间必须遵守（长持仓禁提60分钟指标，部分区间引用须注明“部分区间参考”）。',
    'comment 写 35-65 字、有区分度的 2 句中文（严禁 10 笔共用同一句模板！）：第 1 句引用至少 2 个本笔真实数字（hold_duration、pos、盈亏、mfe_h/mae_h、手数任选其二）；第 2 句写这笔交易独有的原因与做法——good 就写出它具体好在哪（如“浮亏回撤仅0.02%说明买点精准”“浮盈回吐后再离场，止盈偏被动”“买点在区间低位，盈亏结构健康”等，按真实指标选，不要照抄“无失控迹象”这种套话），mixed/mistake 指出具体错因并给带数字阈值的改法。',
    '示例参考（不要照抄数字）：good：“持仓5分钟08秒、盈利+18.50，开仓在区间28%低位，买点具备安全边际。浮亏回撤控制得好，继续保持这个位置标准。”',
    'issues 为 0-2 个简短标签（每个 ≤8 字），good 且无明显问题时返回空数组 []。严禁写“缺少指标无法判断”这类推责话。',
    '只输出一个 JSON 对象：{"trades":[{"trade_id":123,"verdict":"good|mixed|mistake|unclear","issues":[],"comment":"两句具体点评"}]}，必须包含本批全部输入 id 且顺序一致。'
  ].join('\n')

  const prevRules = options?.previousRules?.rules?.slice(0, 3) || []
  const payload = {
    date: dateKey,
    batch_ids: batchTrades.map((t) => t.id),
    yesterday_rules: prevRules,
    trades: batchTrades.map((t) => {
      const wall = resolveWallClockTimes(t)
      const m = tradeContexts[t.id]
      const rawReview = String(t.review || '')
      // 去掉 MT5 自动同步样板说明（“MT5只读同步；经纪商原始墙钟…”），只保留用户手写或补充备注。
      const noteParts = rawReview
        .split(/[；;]/)
        .map((s) => s.trim())
        .filter((s) => s && !/MT5|原始墙钟|经纪商|position_id|日志时间/.test(s))
      const windowNote = m ? marketForAi(m)?.window_note : null
      const shortWindow = windowNote
        ? String(windowNote).includes('超过60分钟')
          ? '长持仓>60分钟，禁提60分钟指标'
          : String(windowNote).includes('不足60分钟')
            ? '不足60分钟：窗口即持仓期'
            : '部分区间参考'
        : null
      return {
        id: t.id,
        time: (wall.entryWallClock || t.entry_time || '').slice(11),
        hold_duration: formatHoldDuration(computeHoldSeconds(t)),
        dir: t.direction,
        lots: t.lots,
        ret: t.return_amount,
        rr: t.risk_reward_ratio,
        exit_type: t.exit_type,
        tags: t.mistake_tags || null,
        note: noteParts.join('；').slice(0, 60) || null,
        sequence_notes: (factsMap.get(t.id)?.notes || []).filter(
          (n) => !n.startsWith('出场方式标记') && !n.startsWith('距上一笔平仓间隔')
        ),
        market: m
          ? {
              pos: m.range_position_pct,
              mfe_h: m.mfe_pct_hold,
              mae_h: m.mae_pct_hold,
              mfe: m.hold_seconds !== null && m.hold_seconds > 3600 ? null : m.mfe_pct_60m,
              mae: m.hold_seconds !== null && m.hold_seconds > 3600 ? null : m.mae_pct_60m,
              trend: m.trend_at_entry.includes('偏多')
                ? 'M15偏多'
                : m.trend_at_entry.includes('偏空')
                  ? 'M15偏空'
                  : m.trend_at_entry.includes('震荡')
                    ? 'M15震荡'
                    : '未知',
              window: shortWindow,
              alerts: buildKlineFlags(t, m),
              strengths: buildTradeStrengths(t, m).map((s) =>
                s.replace('（exit_type 含止损但盈利属于保护利润，非止损犯错）', '')
              )
            }
          : null
      }
    })
  }
  return { system, user: JSON.stringify(payload) }
}
