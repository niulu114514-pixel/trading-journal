/** 纪律复盘总览：错误标签统计、补标建议与近期最严重错误整理（纯函数，便于测试）。 */
import { resolveWallClockTimes, wallClockToEpochSeconds } from './market-time'
import { detectBehaviorTagsForTrades } from './discipline-rules'

export const MISTAKE_TAGS = ['追单', '重仓', '无计划', '提前入场', '扛单', '逆势', '频繁交易', '情绪化补仓']

export interface OverviewTrade {
  id: number
  symbol: string
  direction: string
  lots: number | null
  entry_time: string
  exit_time: string | null
  return_amount: number | null
  entry_price?: number | null
  exit_price?: number | null
  trade_logic: string | null
  review: string | null
  mistake_tags: string | null
}

export interface MistakeErrorStat {
  tag: string
  count: number
  total_loss: number
  total_return: number
  max_loss: number
  last_at: string
  trade_ids: number[]
  sample_trades: Array<{ id: number; symbol: string; entry_time: string; return_amount: number | null }>
  /** 开启规则自动识别时，该标签下由客观规则命中的交易笔数（与手动标签去重合并统计）。 */
  auto_count?: number
}

export interface EvidenceTrade {
  id: number
  symbol: string
  entry_time: string
  return_amount: number | null
  lots?: number | null
}

export interface EvidencePair {
  label: string
  from: EvidenceTrade
  to: EvidenceTrade
}

export interface RecentMistake {
  title: string
  tag: string
  severity: 'high' | 'medium' | 'low'
  evidence: string
  fix: string
  trade_ids: number[]
  trades: EvidenceTrade[]
  evidence_pairs?: EvidencePair[]
  confidence: '高' | '中' | '低'
  review_date: string
  updated_at: string
}

const round2 = (value: number) => Math.round(value * 100) / 100

export function parseMistakeTagList(value: string | null | undefined): string[] {
  return [
    ...new Set(
      String(value || '')
        .split(/[,，、]/)
        .map((item) => item.trim())
        .filter(Boolean)
    )
  ]
}

function timeSeconds(text: string | null | undefined): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(text || ''))
  if (!match) return null
  const [, year, month, day, hour = '0', minute = '0', second = '0'] = match
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) / 1000
}

function holdSeconds(trade: OverviewTrade): number | null {
  const wall = resolveWallClockTimes(trade)
  const entry = wall.entryWallClock ? wallClockToEpochSeconds(wall.entryWallClock) : timeSeconds(trade.entry_time)
  const exit = wall.exitWallClock ? wallClockToEpochSeconds(wall.exitWallClock) : timeSeconds(trade.exit_time)
  if (entry === null || exit === null || exit < entry) return null
  return exit - entry
}

/** 与开仓一致的墙钟秒数（秒级缺失或 exit 缺失时从 review 解析兜底）。 */
function resolvedTimes(trade: OverviewTrade): { entry: number | null; exit: number | null } {
  const wall = resolveWallClockTimes(trade)
  return {
    entry: wall.entryWallClock ? wallClockToEpochSeconds(wall.entryWallClock) : timeSeconds(trade.entry_time),
    exit: wall.exitWallClock ? wallClockToEpochSeconds(wall.exitWallClock) : timeSeconds(trade.exit_time)
  }
}

/** 按错误标签汇总：手动标签与（可选）规则自动识别标签合并去重；累计亏损只统计亏损交易，样本按亏损额排序。 */
export function aggregateMistakeErrors(
  trades: OverviewTrade[],
  options?: { includeAutoRules?: boolean }
): MistakeErrorStat[] {
  const autoMap = options?.includeAutoRules ? detectBehaviorTagsForTrades(trades) : null
  const map = new Map<string, MistakeErrorStat>()
  for (const trade of trades) {
    const manualTags = parseMistakeTagList(trade.mistake_tags)
    const autoTags = autoMap?.get(trade.id) || []
    const tags = [...new Set([...manualTags, ...autoTags])]
    if (!tags.length) continue
    const amount =
      trade.return_amount === null || trade.return_amount === undefined ? null : Number(trade.return_amount)
    for (const tag of tags) {
      const item =
        map.get(tag) ||
        ({
          tag,
          count: 0,
          total_loss: 0,
          total_return: 0,
          max_loss: 0,
          last_at: '',
          trade_ids: [],
          sample_trades: [],
          ...(autoMap ? { auto_count: 0 } : {})
        } as MistakeErrorStat)
      item.count += 1
      if (autoMap && autoTags.includes(tag) && item.auto_count !== undefined) item.auto_count += 1
      const value = amount !== null && Number.isFinite(amount) ? amount : 0
      item.total_return += value
      if (value < 0) {
        item.total_loss += value
        item.max_loss = Math.min(item.max_loss, value)
      }
      if (!item.last_at || trade.entry_time > item.last_at) item.last_at = trade.entry_time
      item.trade_ids.push(trade.id)
      item.sample_trades.push({
        id: trade.id,
        symbol: trade.symbol,
        entry_time: trade.entry_time,
        return_amount: amount
      })
      map.set(tag, item)
    }
  }
  return [...map.values()]
    .map((item) => ({
      ...item,
      total_loss: round2(item.total_loss),
      total_return: round2(item.total_return),
      max_loss: round2(item.max_loss),
      trade_ids: item.trade_ids.sort((left, right) => right - left),
      sample_trades: item.sample_trades
        .sort((left, right) => Number(left.return_amount ?? 0) - Number(right.return_amount ?? 0))
        .slice(0, 10)
    }))
    .sort(
      (left, right) =>
        left.total_loss - right.total_loss || right.count - left.count || right.last_at.localeCompare(left.last_at)
    )
}

/** 无标签交易的规则特征建议（页面标为“待确认”，由用户确认后再写入标签）。 */
export function buildMistakeSuggestions(trades: OverviewTrade[]): Record<number, string[]> {
  const ordered = [...trades].sort(
    (left, right) => left.entry_time.localeCompare(right.entry_time) || left.id - right.id
  )
  const lotsValues = ordered.map((trade) => Number(trade.lots || 0)).filter((value) => value > 0)
  const avgLots = lotsValues.length ? lotsValues.reduce((sum, value) => sum + value, 0) / lotsValues.length : 0
  const suggestions: Record<number, string[]> = {}
  const add = (id: number, tag: string) => {
    if (!suggestions[id]) suggestions[id] = []
    if (!suggestions[id].includes(tag)) suggestions[id].push(tag)
  }

  const behaviorMap = detectBehaviorTagsForTrades(ordered)
  for (let index = 0; index < ordered.length; index += 1) {
    const trade = ordered[index]
    if (parseMistakeTagList(trade.mistake_tags).length) continue
    if (!String(trade.trade_logic || '').trim()) add(trade.id, '无计划')
    const currentAt = resolvedTimes(trade).entry
    const lots = Number(trade.lots || 0)
    if (avgLots > 0 && lots > avgLots * 1.5 && lots >= 0.1) add(trade.id, '重仓')
    for (const tag of behaviorMap.get(trade.id) || []) add(trade.id, tag)
    // 相邻间隔在 120 秒内也补充“追单”候选（原 5 分钟窗口密集检测保留兼容）
    const previous = index > 0 ? ordered[index - 1] : null
    if (previous) {
      const prev = resolvedTimes(previous)
      if (prev.entry !== null && currentAt !== null && currentAt - prev.entry <= 120) add(trade.id, '追单')
    }
    if (currentAt !== null) {
      const neighbors = ordered.filter((other) => {
        const at = resolvedTimes(other).entry
        return at !== null && Math.abs(at - currentAt) <= 300
      })
      if (neighbors.length >= 4) add(trade.id, '频繁交易')
    }
  }

  return Object.fromEntries(
    Object.entries(suggestions).map(([id, tags]) => [Number(id), MISTAKE_TAGS.filter((tag) => tags.includes(tag))])
  )
}

function toEvidenceTrade(trade: OverviewTrade): EvidenceTrade {
  return {
    id: trade.id,
    symbol: trade.symbol,
    entry_time: trade.entry_time,
    return_amount: trade.return_amount,
    lots: trade.lots
  }
}

/** 为手数放大、追单重开类问题配对真实的「前序单 → 后序单」证据，避免只拿一笔盈利单当孤立错误证据。 */
function buildEvidencePairs(
  title: string,
  detail: string,
  candidateIds: number[],
  poolTrades: OverviewTrade[]
): EvidencePair[] {
  const themeText = `${title} ${detail}`
  const isLotTheme = /手数|加仓|补仓|重仓|仓位|加码/.test(themeText)
  const isChaseTheme = !isLotTheme && /追单|追高|追入|频繁|密集|间隔|重开|反手|节奏|连续/.test(themeText)
  if (!isLotTheme && !isChaseTheme) return []

  const ordered = [...poolTrades].sort(
    (left, right) =>
      (resolvedTimes(left).entry ?? Infinity) - (resolvedTimes(right).entry ?? Infinity) || left.id - right.id
  )
  const candidateSet = new Set(candidateIds)
  const pairs: Array<{ pair: EvidencePair; score: number }> = []

  for (let index = 1; index < ordered.length; index += 1) {
    const prev = ordered[index - 1]
    const next = ordered[index]
    if (prev.symbol !== next.symbol && isLotTheme) {
      // 跨品种比较手数意义不大，优先同品种配对
      continue
    }
    const pt = resolvedTimes(prev)
    const nt = resolvedTimes(next)
    if (pt.entry === null || nt.entry === null) continue

    let pair: EvidencePair | null = null
    let themeScore = 0
    if (isLotTheme) {
      const prevLots = Number(prev.lots || 0)
      const nextLots = Number(next.lots || 0)
      const prevRet = Number(prev.return_amount ?? 0)
      if (prevLots > 0 && nextLots >= prevLots * 1.1) {
        const ratio = Math.round((nextLots / prevLots) * 10) / 10
        themeScore = (prevRet < 0 ? 20 : 0) + ratio * 5
        pair = {
          label: prevRet < 0 ? `前笔亏损后手数放大 ${ratio} 倍` : `相邻开仓手数放大 ${ratio} 倍`,
          from: toEvidenceTrade(prev),
          to: toEvidenceTrade(next)
        }
      }
    } else if (isChaseTheme) {
      const gapAfterExit = pt.exit !== null && nt.entry >= pt.exit ? nt.entry - pt.exit : null
      const entryGap = nt.entry - pt.entry
      if (gapAfterExit !== null && gapAfterExit <= 60) {
        themeScore = 30 - gapAfterExit * 0.2
        pair = {
          label: `上一笔平仓后仅 ${Math.round(gapAfterExit)} 秒即再次开仓`,
          from: toEvidenceTrade(prev),
          to: toEvidenceTrade(next)
        }
      } else if (entryGap <= 180) {
        themeScore = 10
        pair = {
          label: `相邻两笔开仓仅间隔 ${Math.round(entryGap)} 秒`,
          from: toEvidenceTrade(prev),
          to: toEvidenceTrade(next)
        }
      }
    }

    if (pair) {
      if (candidateSet.has(prev.id) || candidateSet.has(next.id)) themeScore += 40
      pairs.push({ pair, score: themeScore })
    }
  }

  const sorted = pairs.sort((left, right) => right.score - left.score).slice(0, 3)
  // 若配对涉及交易与 AI 给的 ID 完全不沾边且 AI 已给出至少 2 个真实存在交易，避免完全替换 AI 判断
  const aiIdsPresent = candidateIds.filter((id) => poolTrades.some((t) => t.id === id)).length
  const overlapsAi = sorted.some(({ pair }) => candidateSet.has(pair.from.id) || candidateSet.has(pair.to.id))
  if (aiIdsPresent > 0 && !overlapsAi && candidateIds.length >= 2) return []
  return sorted.map((item) => item.pair)
}

export function buildRecentMistake(
  reviewRow: {
    trade_date: string
    review_json: string
    updated_at: string
  } | null,
  trades: OverviewTrade[],
  contextTrades?: OverviewTrade[]
): RecentMistake | null {
  if (!reviewRow) return null
  let parsed: any = null
  try {
    parsed = JSON.parse(reviewRow.review_json || '{}')
  } catch {
    parsed = null
  }
  const problems: any[] = Array.isArray(parsed?.problems) ? parsed.problems : []
  if (!problems.length) return null
  const severityRank: Record<string, number> = { high: 0, medium: 1, low: 2 }
  const problem = [...problems].sort(
    (left, right) =>
      (severityRank[String(left?.severity || 'medium')] ?? 1) - (severityRank[String(right?.severity || 'medium')] ?? 1)
  )[0]
  const tradeIds: number[] = Array.isArray(problem?.trade_ids)
    ? problem.trade_ids.map(Number).filter((id: number) => Number.isInteger(id) && id > 0)
    : []
  const poolMap = new Map<number, OverviewTrade>()
  for (const trade of [...(contextTrades || []), ...trades]) poolMap.set(trade.id, trade)
  const pool = [...poolMap.values()]
  const tradeMap = new Map(trades.map((trade) => [trade.id, trade]))
  const matched = tradeIds
    .map((id) => tradeMap.get(id))
    .filter((trade): trade is OverviewTrade => Boolean(trade))
    .map(toEvidenceTrade)
  const title = String(problem?.title || '待确认错误')
  const detailText = String(problem?.detail || '')
  const tag =
    (/频繁|密集/.test(title) ? '频繁交易' : '') ||
    (/加仓|补仓/.test(title) ? '情绪化补仓' : '') ||
    MISTAKE_TAGS.find((item) => title.includes(item) || detailText.includes(item)) ||
    title
  const evidencePairs = buildEvidencePairs(title, detailText, tradeIds, pool)
  const baseConfidence: RecentMistake['confidence'] = tradeIds.length >= 2 ? '高' : tradeIds.length === 1 ? '中' : '低'
  const confidence: RecentMistake['confidence'] =
    evidencePairs.length >= 2 ? '高' : evidencePairs.length === 1 && baseConfidence === '低' ? '中' : baseConfidence
  return {
    title,
    tag,
    severity:
      problem?.severity === 'high' || problem?.severity === 'medium' || problem?.severity === 'low'
        ? problem.severity
        : 'medium',
    evidence: detailText,
    fix: String(problem?.fix || ''),
    trade_ids: tradeIds,
    trades: matched,
    ...(evidencePairs.length ? { evidence_pairs: evidencePairs } : {}),
    confidence,
    review_date: reviewRow.trade_date,
    updated_at: reviewRow.updated_at
  }
}
