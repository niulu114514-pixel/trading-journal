import {
  MISTAKE_TAGS,
  aggregateMistakeErrors,
  buildMistakeSuggestions,
  buildRecentMistake,
  type OverviewTrade
} from '../lib/discipline-insights'
import { formatBeijingTimestamp, type DisciplineReview } from '../lib/discipline'
import { readDisciplineSettings } from './discipline-settings'

function beijingToday(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function shiftDayKeyText(dateKey: string, delta: number): string {
  const date = new Date(`${dateKey}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + delta)
  return date.toISOString().slice(0, 10)
}

function parseMistakeTagListText(value: string | null | undefined): string[] {
  return [
    ...new Set(
      String(value || '')
        .split(/[,，、]/)
        .map((item) => item.trim())
        .filter(Boolean)
    )
  ]
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  try {
    return text ? (JSON.parse(text) as T) : fallback
  } catch {
    return fallback
  }
}

const OVERVIEW_TRADE_COLUMNS = `id,symbol,direction,lots,entry_time,exit_time,return_amount,trade_logic,review,mistake_tags`

function toOverviewTrade(row: any): OverviewTrade {
  return {
    id: Number(row.id),
    symbol: String(row.symbol || ''),
    direction: String(row.direction || ''),
    lots: row.lots === null || row.lots === undefined ? null : Number(row.lots),
    entry_time: String(row.entry_time || ''),
    exit_time: row.exit_time ? String(row.exit_time) : null,
    return_amount: row.return_amount === null || row.return_amount === undefined ? null : Number(row.return_amount),
    trade_logic: row.trade_logic ?? null,
    review: row.review ?? null,
    mistake_tags: row.mistake_tags ?? null
  }
}

/**
 * 纪律总览查询：网页 /api/discipline/overview 与 MCP get_discipline_overview 共用同一实现，避免两处口径漂移。
 * 时间戳统一转为北京时间字符串。
 */
export async function queryDisciplineOverview(db: D1Database, windowInput?: string | null, autoTagsOverride?: boolean) {
  const window = windowInput === '90d' || windowInput === 'all' ? windowInput : '30d'
  const today = beijingToday()
  const days = window === '30d' ? 30 : window === '90d' ? 90 : null
  const start = days ? shiftDayKeyText(today, -(days - 1)) : null

  const windowRows = start
    ? await db
        .prepare(
          `SELECT ${OVERVIEW_TRADE_COLUMNS} FROM trades WHERE entry_time >= ? ORDER BY entry_time ASC, id ASC LIMIT 5000`
        )
        .bind(start)
        .all()
    : await db.prepare(`SELECT ${OVERVIEW_TRADE_COLUMNS} FROM trades ORDER BY entry_time ASC, id ASC LIMIT 5000`).all()

  const settings = await readDisciplineSettings(db)
  const includeAutoRules = autoTagsOverride !== undefined ? autoTagsOverride : settings.auto_mistake_tags_enabled
  const windowTrades = (windowRows.results || []).map(toOverviewTrade)
  const errors = aggregateMistakeErrors(windowTrades, { includeAutoRules })

  const latestRow = await db
    .prepare(
      'SELECT trade_date,summary,verdict,review_json,updated_at FROM discipline_reviews ORDER BY updated_at DESC, trade_date DESC LIMIT 1'
    )
    .first<{ trade_date: string; summary: string; verdict: string; review_json: string; updated_at: string }>()
  const parsedLatest = latestRow ? parseJson<Partial<DisciplineReview>>(latestRow.review_json, {}) : null
  let recentMistake = buildRecentMistake(latestRow, windowTrades)
  if (recentMistake) {
    const dayRows = await db
      .prepare(
        `SELECT ${OVERVIEW_TRADE_COLUMNS} FROM trades WHERE substr(entry_time,1,10)=? ORDER BY entry_time ASC, id ASC LIMIT 500`
      )
      .bind(latestRow!.trade_date)
      .all()
    const missingIds = recentMistake.trade_ids.filter((id) => !recentMistake!.trades.some((trade) => trade.id === id))
    let extraRows: OverviewTrade[] = []
    if (missingIds.length) {
      const placeholders = missingIds.map(() => '?').join(',')
      const extra = await db
        .prepare(`SELECT ${OVERVIEW_TRADE_COLUMNS} FROM trades WHERE id IN (${placeholders})`)
        .bind(...missingIds)
        .all()
      extraRows = (extra.results || []).map(toOverviewTrade)
    }
    const dayTrades = (dayRows.results || []).map(toOverviewTrade)
    const contextTrades = [...windowTrades, ...dayTrades, ...extraRows]
    recentMistake = buildRecentMistake(latestRow, contextTrades, contextTrades) || recentMistake
  }
  if (recentMistake) recentMistake.updated_at = formatBeijingTimestamp(recentMistake.updated_at)

  const memoryRows = await db
    .prepare('SELECT * FROM discipline_memories ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT 60')
    .all()
  const memories = (memoryRows.results || []).map((row: any) => ({
    id: Number(row.id),
    kind: row.kind,
    content: row.content,
    trigger_text: row.trigger_text,
    pinned: Boolean(row.pinned),
    source: row.source,
    evidence_trade_ids: parseJson<number[]>(row.evidence_trade_ids, []),
    created_at: formatBeijingTimestamp(row.created_at),
    updated_at: formatBeijingTimestamp(row.updated_at)
  }))
  const pinnedMemory =
    memories.find((item) => item.pinned && item.kind === 'commitment') || memories.find((item) => item.pinned)
  const actionLine =
    parsedLatest?.cooling_line ||
    (pinnedMemory ? pinnedMemory.content : '') ||
    '先按计划执行；连亏后先暂停，不要急着把亏损赚回来。'

  const recentTagRows = await db
    .prepare(`SELECT ${OVERVIEW_TRADE_COLUMNS} FROM trades ORDER BY entry_time DESC, id DESC LIMIT 30`)
    .all()
  const labelTradesRaw = (recentTagRows.results || []).map(toOverviewTrade)
  const suggestions = buildMistakeSuggestions(labelTradesRaw)
  const labelTrades = labelTradesRaw
    .map((trade) => ({
      ...trade,
      tags: parseMistakeTagListText(trade.mistake_tags),
      suggested_tags: suggestions[trade.id] || []
    }))
    .sort((left, right) => right.entry_time.localeCompare(left.entry_time) || right.id - left.id)

  return {
    window,
    today,
    mistake_tag_options: MISTAKE_TAGS,
    latest_review: latestRow
      ? {
          trade_date: latestRow.trade_date,
          summary: latestRow.summary,
          verdict: latestRow.verdict,
          cooling_line: parsedLatest?.cooling_line || '',
          updated_at: formatBeijingTimestamp(latestRow.updated_at)
        }
      : null,
    action_line: actionLine,
    top_error: errors[0] || null,
    recent_mistake: recentMistake,
    errors,
    memories,
    label_trades: labelTrades
  }
}
