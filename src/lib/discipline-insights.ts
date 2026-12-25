/** 纪律复盘总览：错误标签统计、补标建议与近期最严重错误整理（纯函数，便于测试）。 */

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
}

export interface RecentMistake {
  title: string
  tag: string
  severity: 'high' | 'medium' | 'low'
  evidence: string
  fix: string
  trade_ids: number[]
  trades: Array<{ id: number; symbol: string; entry_time: string; return_amount: number | null }>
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
  const entry = timeSeconds(trade.entry_time)
  const exit = timeSeconds(trade.exit_time)
  if (entry === null || exit === null || exit < entry) return null
  return exit - entry
}

/** 按错误标签汇总：累计亏损只统计亏损交易，最大亏损为单笔最负盈亏，样本按亏损额排序取前 10 笔。 */
export function aggregateMistakeErrors(trades: OverviewTrade[]): MistakeErrorStat[] {
  const map = new Map<
    string,
    {
      tag: string
      count: number
      total_loss: number
      total_return: number
      max_loss: number
      last_at: string
      trade_ids: number[]
      sample_trades: Array<{ id: number; symbol: string; entry_time: string; return_amount: number | null }>
    }
  >()
  for (const trade of trades) {
    const tags = parseMistakeTagList(trade.mistake_tags)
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
          sample_trades: []
        } as MistakeErrorStat)
      item.count += 1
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

  for (let index = 0; index < ordered.length; index += 1) {
    const trade = ordered[index]
    if (parseMistakeTagList(trade.mistake_tags).length) continue
    const currentAt = timeSeconds(trade.entry_time)
    if (!String(trade.trade_logic || '').trim()) add(trade.id, '无计划')
    const lots = Number(trade.lots || 0)
    if (avgLots > 0 && lots > avgLots * 1.5 && lots >= 0.1) add(trade.id, '重仓')
    const previous = index > 0 ? ordered[index - 1] : null
    if (previous) {
      const previousExit = timeSeconds(previous.exit_time)
      if (currentAt !== null && previousExit !== null && currentAt >= previousExit && currentAt - previousExit <= 60) {
        add(trade.id, '追单')
      }
      const previousAmount = Number(previous.return_amount ?? 0)
      const previousLots = Number(previous.lots || 0)
      if (previousAmount < 0 && currentAt !== null) {
        const previousAt = timeSeconds(previous.entry_time)
        if (previousAt !== null && currentAt - previousAt <= 600 && lots > previousLots * 1.05) {
          add(trade.id, '情绪化补仓')
        }
      }
    }
    if (currentAt !== null) {
      const neighbors = ordered.filter((other) => {
        const at = timeSeconds(other.entry_time)
        return at !== null && Math.abs(at - currentAt) <= 300
      })
      if (neighbors.length >= 4) add(trade.id, '频繁交易')
    }
    const hold = holdSeconds(trade)
    if (hold !== null && hold >= 4 * 3600 && Number(trade.return_amount ?? 0) < 0) add(trade.id, '扛单')
  }

  return Object.fromEntries(
    Object.entries(suggestions).map(([id, tags]) => [Number(id), MISTAKE_TAGS.filter((tag) => tags.includes(tag))])
  )
}

/**
 * 从最近一份 AI 日评中提取“近期最严重错误”。
 * 证据交易 ID 与诊断文本均来自已校验的复盘 JSON，置信度由证据数量推导。
 */
export function buildRecentMistake(
  reviewRow: {
    trade_date: string
    review_json: string
    updated_at: string
  } | null,
  trades: OverviewTrade[]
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
  const tradeMap = new Map(trades.map((trade) => [trade.id, trade]))
  const matched = tradeIds
    .map((id) => tradeMap.get(id))
    .filter((trade): trade is OverviewTrade => Boolean(trade))
    .map((trade) => ({
      id: trade.id,
      symbol: trade.symbol,
      entry_time: trade.entry_time,
      return_amount: trade.return_amount
    }))
  const title = String(problem?.title || '待确认错误')
  const tag = MISTAKE_TAGS.find((item) => title.includes(item) || String(problem?.detail || '').includes(item)) || title
  const confidence: RecentMistake['confidence'] = tradeIds.length >= 2 ? '高' : tradeIds.length === 1 ? '中' : '低'
  return {
    title,
    tag,
    severity:
      problem?.severity === 'high' || problem?.severity === 'medium' || problem?.severity === 'low'
        ? problem.severity
        : 'medium',
    evidence: String(problem?.detail || ''),
    fix: String(problem?.fix || ''),
    trade_ids: tradeIds,
    trades: matched,
    confidence,
    review_date: reviewRow.trade_date,
    updated_at: reviewRow.updated_at
  }
}
