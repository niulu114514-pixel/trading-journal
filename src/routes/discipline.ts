import type { Context, Hono } from 'hono'
import type { AppEnv } from '../app-types'
import { isValidDateKey } from '../lib/stats'
import {
  buildFallbackReview,
  buildMarketContext,
  buildMarkdown,
  buildPrompt,
  buildSummary,
  buildTradeMarketContext,
  extractJsonObject,
  normalizeReview,
  type DisciplineReview,
  type ReviewTrade
} from '../lib/discipline'
import { fetchKlinesForSymbols, checkFxMarketConnection, type MarketHealthResult } from '../services/market'
import { yafAddMemo, checkYafConnection, type ServiceHealthResult } from '../services/yaf'
import { sha256Text } from '../lib/crypto'
import { z } from 'zod'
import { normalizeMistakeTags } from '../lib/trades'
import {
  MISTAKE_TAGS,
  aggregateMistakeErrors,
  buildMistakeSuggestions,
  buildRecentMistake,
  type OverviewTrade
} from '../lib/discipline-insights'

interface ReviewRow {
  trade_date: string
  status: string
  summary: string
  verdict: string
  review_json: string
  markdown: string
  model: string | null
  data_source: string | null
  kline_meta: string
  input_fingerprint: string | null
  note_memo_id: string | null
  note_uploaded_at: string | null
  note_error: string | null
  created_at: string
  updated_at: string
}

const PRIMARY_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
const FALLBACK_MODEL = '@cf/openai/gpt-oss-20b'
const THIRD_MODEL = '@cf/zai-org/glm-4.7-flash'
const NOTE_TAG = '交易日志/纪律复盘'

function beijingToday(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  try {
    return text ? (JSON.parse(text) as T) : fallback
  } catch {
    return fallback
  }
}

async function readTrades(db: D1Database, date: string): Promise<ReviewTrade[]> {
  const rows = await db
    .prepare(
      `SELECT id,symbol,direction,entry_time,exit_time,entry_price,exit_price,lots,return_amount,
       risk_reward_ratio,result,timeframe,trade_type,patterns,exit_type,review,mistake_tags
       FROM trades WHERE substr(entry_time,1,10)=? ORDER BY entry_time ASC,id ASC LIMIT 200`
    )
    .bind(date)
    .all<Record<string, any>>()
  return rows.results.map((row) => ({
    id: Number(row.id),
    symbol: String(row.symbol || ''),
    direction: String(row.direction || ''),
    entry_time: String(row.entry_time || ''),
    exit_time: row.exit_time ? String(row.exit_time) : null,
    entry_price: row.entry_price === null || row.entry_price === undefined ? null : Number(row.entry_price),
    exit_price: row.exit_price === null || row.exit_price === undefined ? null : Number(row.exit_price),
    lots: row.lots === null || row.lots === undefined ? null : Number(row.lots),
    return_amount: row.return_amount === null || row.return_amount === undefined ? null : Number(row.return_amount),
    risk_reward_ratio:
      row.risk_reward_ratio === null || row.risk_reward_ratio === undefined ? null : Number(row.risk_reward_ratio),
    result: row.result ?? null,
    timeframe: row.timeframe ?? null,
    trade_type: row.trade_type ?? null,
    patterns: row.patterns ?? null,
    exit_type: row.exit_type ?? null,
    review: row.review ?? null,
    mistake_tags: row.mistake_tags ?? null
  }))
}

async function readReview(db: D1Database, date: string): Promise<ReviewRow | null> {
  return db.prepare('SELECT * FROM discipline_reviews WHERE trade_date=?').bind(date).first<ReviewRow>()
}

/**
 * YAF 网页端没有单条 memo 的固定路由，原生支持 #tag=... 直达标签视图（按创建时间倒序，最新复盘排在最前）。
 * 点击复盘标题即可跳到 YAF 中该次纪律复盘所在的笔记列表。
 */
export function buildYafReviewTagUrl(env?: { YAF_MCP_URL?: string }): string {
  let origin = 'https://yaf.benttey.de5.net'
  try {
    if (env?.YAF_MCP_URL) origin = new URL(env.YAF_MCP_URL).origin
  } catch {
    /* 配置异常时回退默认域名 */
  }
  return `${origin}/#tag=${encodeURIComponent(NOTE_TAG)}`
}

function serializeReview(row: ReviewRow, noteUrl = buildYafReviewTagUrl()) {
  return {
    date: row.trade_date,
    status: row.status,
    summary: row.summary,
    verdict: row.verdict,
    review: parseJson<DisciplineReview | null>(row.review_json, null),
    markdown: row.markdown,
    model: row.model,
    data_source: row.data_source,
    kline_meta: parseJson<Record<string, any>>(row.kline_meta, {}),
    note_memo_id: row.note_memo_id,
    note_url: noteUrl,
    note_uploaded_at: row.note_uploaded_at,
    note_error: row.note_error,
    created_at: row.created_at,
    updated_at: row.updated_at
  }
}

interface CachedServiceStatus {
  key: string
  at: number
  market: MarketHealthResult
  yaf_note: ServiceHealthResult
  checked_at: string
}

const SERVICE_STATUS_TTL_MS = 90_000
let serviceStatusCache: CachedServiceStatus | null = null

/** 供测试隔离缓存使用。 */
export function resetDisciplineServiceStatusCache(): void {
  serviceStatusCache = null
}

async function requestAiReview(
  env: AppEnv['Bindings'],
  system: string,
  user: string
): Promise<{ raw: unknown; model: string; error?: string }> {
  const models = [env.AI_MODEL_PRIMARY || PRIMARY_MODEL, env.AI_MODEL_FALLBACK || FALLBACK_MODEL, THIRD_MODEL]
  if (!env.AI) return { raw: null, model: '规则降级', error: 'Workers AI 未绑定' }
  let lastError = 'AI 未返回结果'
  for (const model of models) {
    try {
      const result = await Promise.race([
        (env.AI.run as any)(model, {
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
          ],
          temperature: 0.15,
          max_tokens: 4096
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('AI 调用超时')), 32_000))
      ])
      const payload = result as any
      let raw: unknown = null
      if (payload && typeof payload === 'object' && typeof payload.response === 'object') raw = payload.response
      const text =
        typeof payload === 'string'
          ? payload
          : typeof payload?.response === 'string'
            ? payload.response
            : typeof payload?.choices?.[0]?.message?.content === 'string'
              ? payload.choices[0].message.content
              : typeof payload?.result?.response === 'string'
                ? payload.result.response
                : ''
      if (!raw) raw = extractJsonObject(text)
      if (raw) return { raw, model }
      lastError = `${model} 返回内容无法解析为 JSON`
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'AI 调用失败'
    }
  }
  return { raw: null, model: '规则降级', error: lastError }
}

async function uploadNote(
  env: AppEnv['Bindings'],
  review: ReviewRow
): Promise<{ memoId: string | null; error: string | null }> {
  if (!env.YAF_MCP_TOKEN) return { memoId: null, error: '未配置 YAF_MCP_TOKEN，暂未上传到笔记' }
  try {
    const result = await yafAddMemo(review.markdown, { token: env.YAF_MCP_TOKEN, url: env.YAF_MCP_URL })
    return { memoId: result.memoId, error: null }
  } catch (error) {
    return { memoId: null, error: error instanceof Error ? error.message : '上传笔记失败' }
  }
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

export function registerDisciplineRoutes(app: Hono<AppEnv>): void {
  app.get('/api/discipline/context', async (context) => {
    const date = context.req.query('date') || beijingToday()
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    const trades = await readTrades(context.env.DB, date)
    const existing = await readReview(context.env.DB, date)
    const recentRows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,note_memo_id,updated_at FROM discipline_reviews ORDER BY trade_date DESC LIMIT 14'
    ).all()
    return context.json({
      date,
      today: beijingToday(),
      trades,
      summary: buildSummary(trades),
      review: existing ? serializeReview(existing, buildYafReviewTagUrl(context.env)) : null,
      recent: recentRows.results,
      config: {
        market: Boolean(context.env.FX_MCP_AUTH),
        yaf_note: Boolean(context.env.YAF_MCP_TOKEN)
      }
    })
  })

  // 按月返回纪律复盘摘要，供「逐笔指正日历」标记哪些日期已有复盘；不含大段正文。
  app.get('/api/discipline/calendar', async (context) => {
    const month = context.req.query('month') || beijingToday().slice(0, 7)
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return context.json({ error: 'month 必须是 YYYY-MM 格式' }, 400)
    const [year, monthNumber] = month.split('-').map(Number)
    const nextMonth = monthNumber === 12 ? 1 : monthNumber + 1
    const nextYear = monthNumber === 12 ? year + 1 : year
    const start = `${month}-01`
    const end = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`
    const rows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,updated_at FROM discipline_reviews WHERE trade_date >= ? AND trade_date < ? ORDER BY trade_date ASC'
    )
      .bind(start, end)
      .all()
    return context.json({ month, reviews: rows.results })
  })

  app.get('/api/discipline/reviews', async (context) => {
    const limit = Math.max(1, Math.min(60, Number.parseInt(context.req.query('limit') || '20', 10) || 20))
    const rows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,note_memo_id,updated_at FROM discipline_reviews ORDER BY trade_date DESC LIMIT ?'
    )
      .bind(limit)
      .all()
    return context.json(rows.results)
  })

  app.get('/api/discipline/reviews/:date', async (context) => {
    const date = context.req.param('date')
    if (!isValidDateKey(date)) return context.json({ error: '日期格式无效' }, 400)
    const row = await readReview(context.env.DB, date)
    if (!row) {
      if (context.req.query('optional') === '1') {
        return context.json({ date, summary: '', verdict: '', review: null, model: null, updated_at: null })
      }
      return context.json({ error: '这一天还没有复盘记录' }, 404)
    }
    return context.json(serializeReview(row, buildYafReviewTagUrl(context.env)))
  })

  // 真实连接状态检测：实际请求 YAF 与行情 MCP 验证连通与鉴权；90 秒内走内存缓存避免频繁切换日期时拖慢页面。
  app.get('/api/discipline/service-status', async (context) => {
    const env = context.env
    const refresh = context.req.query('refresh') === '1'
    const key = `${env.YAF_MCP_URL || ''}|${env.YAF_MCP_TOKEN || ''}|${env.FX_MCP_URL || ''}|${env.FX_MCP_AUTH || ''}`
    const now = Date.now()
    if (
      !refresh &&
      serviceStatusCache &&
      serviceStatusCache.key === key &&
      now - serviceStatusCache.at < SERVICE_STATUS_TTL_MS
    ) {
      const { key: _key, at: _at, ...rest } = serviceStatusCache
      return context.json({ ...rest, cached: true }, 200, { 'Cache-Control': 'no-store' })
    }

    const [market, yafNote] = await Promise.all([
      checkFxMarketConnection({ auth: env.FX_MCP_AUTH, url: env.FX_MCP_URL, timeoutMs: 8_000 }),
      checkYafConnection({ token: env.YAF_MCP_TOKEN, url: env.YAF_MCP_URL, timeoutMs: 8_000 })
    ])
    const checked_at = new Date().toISOString()
    serviceStatusCache = { key, at: now, market, yaf_note: yafNote, checked_at }
    return context.json({ market, yaf_note: yafNote, checked_at, cached: false }, 200, { 'Cache-Control': 'no-store' })
  })

  app.post('/api/discipline/reviews', async (context) => {
    const body = (await context.req.json().catch(() => ({}))) as { date?: string }
    const date = body.date || beijingToday()
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    if (date > beijingToday()) return context.json({ error: '不能分析未来日期' }, 400)

    const trades = await readTrades(context.env.DB, date)
    if (!trades.length) return context.json({ error: '这一天没有交易记录，无法进行纪律复盘' }, 400)

    const summary = buildSummary(trades)
    const symbols = [...new Set(trades.map((trade) => trade.symbol))]
    const fetched = await fetchKlinesForSymbols(symbols, date, {
      auth: context.env.FX_MCP_AUTH,
      url: context.env.FX_MCP_URL,
      days: 2
    })
    const marketContexts = buildMarketContext(symbols, date, fetched.symbols)
    const tradeContexts = Object.fromEntries(
      trades.map((trade) => {
        const item = fetched.symbols[trade.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()]
        return [trade.id, buildTradeMarketContext(trade, item?.bars || [])]
      })
    )

    const memoryRows = await context.env.DB.prepare(
      'SELECT kind, content, trigger_text, pinned FROM discipline_memories ORDER BY pinned DESC, updated_at DESC LIMIT 30'
    ).all()
    const promptMemories = (memoryRows.results || []).map((row: any) => ({
      kind: String(row.kind || 'insight'),
      content: String(row.content || ''),
      trigger_text: row.trigger_text ? String(row.trigger_text) : null,
      pinned: Boolean(row.pinned)
    }))
    const prompt = buildPrompt(date, trades, summary, marketContexts, tradeContexts, fetched.warnings, promptMemories)
    const ai = await requestAiReview(context.env, prompt.system, prompt.user)
    let review = ai.raw ? normalizeReview(ai.raw, trades) : null
    let model = ai.model
    let aiError = ai.error || ''
    if (!review) {
      review = buildFallbackReview(date, trades, summary, aiError || 'AI 返回格式不可用')
      model = '规则降级'
      aiError = aiError || 'AI 返回格式不可用'
    }

    const dataSource = fetched.provider === 'fx_mcp' ? '行情 MCP（1 分钟，T-2~T）' : '无行情数据（仅交易记录）'
    const meta = {
      model,
      dataSource,
      warnings: fetched.warnings,
      trades
    }
    const markdown = buildMarkdown(date, review, summary, meta)
    const klineMeta = {
      provider: fetched.provider,
      requests: fetched.requests,
      warnings: fetched.warnings.slice(0, 6),
      symbols: Object.fromEntries(
        Object.entries(fetched.symbols).map(([symbol, item]) => [
          symbol,
          {
            provider: item.provider,
            source_symbol: item.sourceSymbol,
            bars: item.bars.length,
            days: [...new Set(item.bars.map((bar) => bar.time.slice(0, 10)))],
            ...(item.warning ? { warning: item.warning } : {})
          }
        ])
      )
    }
    const existing = await readReview(context.env.DB, date)
    const fingerprint = await sha256Text(
      JSON.stringify({
        date,
        trades: trades.map((trade) => [
          trade.id,
          trade.entry_time,
          trade.exit_time,
          trade.return_amount,
          trade.lots,
          trade.review
        ]),
        model,
        provider: fetched.provider
      })
    )

    const shouldUpload = !existing?.note_memo_id || existing.markdown !== markdown
    let memoId = existing?.note_memo_id || null
    let noteUploadedAt = existing?.note_uploaded_at || null
    let noteError: string | null = existing?.note_error || null
    if (shouldUpload) {
      const uploaded = await uploadNote(context.env, {
        ...(existing || ({} as ReviewRow)),
        markdown
      } as ReviewRow)
      if (uploaded.memoId) {
        memoId = uploaded.memoId
        noteUploadedAt = new Date().toISOString().replace('T', ' ').slice(0, 19)
        noteError = null
      } else {
        noteError = uploaded.error
      }
    }

    await context.env.DB.prepare(
      `INSERT INTO discipline_reviews
       (trade_date,status,summary,verdict,review_json,markdown,model,data_source,kline_meta,input_fingerprint,note_memo_id,note_uploaded_at,note_error,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))
       ON CONFLICT(trade_date) DO UPDATE SET
         status=excluded.status, summary=excluded.summary, verdict=excluded.verdict,
         review_json=excluded.review_json, markdown=excluded.markdown, model=excluded.model,
         data_source=excluded.data_source, kline_meta=excluded.kline_meta,
         input_fingerprint=excluded.input_fingerprint, note_memo_id=excluded.note_memo_id,
         note_uploaded_at=excluded.note_uploaded_at, note_error=excluded.note_error,
         updated_at=datetime('now')`
    )
      .bind(
        date,
        'completed',
        review.summary,
        review.verdict,
        JSON.stringify(review),
        markdown,
        model,
        dataSource,
        JSON.stringify(klineMeta),
        fingerprint,
        memoId,
        noteUploadedAt,
        noteError
      )
      .run()

    // 将本次 AI 问题转成非置顶的候选长期记忆；同一日期重新分析时只替换未置顶的自动记忆。
    try {
      const source = `review:${date}`
      await context.env.DB.prepare('DELETE FROM discipline_memories WHERE source = ? AND pinned = 0').bind(source).run()
      for (const problem of review.problems.slice(0, 4)) {
        const content = `${problem.title}：${problem.fix || problem.detail}`.slice(0, 400)
        await context.env.DB.prepare(
          `INSERT INTO discipline_memories (kind, content, trigger_text, pinned, source, evidence_trade_ids)
           VALUES ('insight', ?, ?, 0, ?, ?)`
        )
          .bind(content, `${date} 复盘`, source, JSON.stringify(problem.trade_ids || []))
          .run()
      }
    } catch {
      /* 记忆候选写入失败不影响复盘本身 */
    }

    const saved = await readReview(context.env.DB, date)
    return context.json({
      ...(saved ? serializeReview(saved, buildYafReviewTagUrl(context.env)) : {}),
      stats: summary,
      ai_error: aiError || null,
      note_uploaded: Boolean(memoId),
      note_tag: NOTE_TAG
    })
  })

  app.post('/api/discipline/reviews/:date/upload-note', async (context) => {
    const date = context.req.param('date')
    if (!isValidDateKey(date)) return context.json({ error: '日期格式无效' }, 400)
    const existing = await readReview(context.env.DB, date)
    if (!existing) return context.json({ error: '请先生成这一天的复盘' }, 404)
    if (existing.note_memo_id) {
      return context.json({ success: true, already: true, note_memo_id: existing.note_memo_id })
    }
    const uploaded = await uploadNote(context.env, existing)
    if (!uploaded.memoId && uploaded.error) {
      await context.env.DB.prepare(
        "UPDATE discipline_reviews SET note_error=?, updated_at=datetime('now') WHERE trade_date=?"
      )
        .bind(uploaded.error, date)
        .run()
      return context.json({ error: uploaded.error }, 502)
    }
    const uploadedAt = new Date().toISOString().replace('T', ' ').slice(0, 19)
    await context.env.DB.prepare(
      "UPDATE discipline_reviews SET note_memo_id=?, note_uploaded_at=?, note_error=NULL, updated_at=datetime('now') WHERE trade_date=?"
    )
      .bind(uploaded.memoId, uploadedAt, date)
      .run()
    return context.json({ success: true, note_memo_id: uploaded.memoId, note_uploaded_at: uploadedAt })
  })

  // ===================== 纪律总览：历史错误、近期最严重错误、AI 记忆库、历史补标 =====================

  const memoryCreateSchema = z.object({
    content: z.string().trim().min(1, '记忆内容不能为空').max(500, '记忆内容最多 500 字'),
    trigger_text: z.string().trim().max(200).nullable().optional(),
    kind: z.enum(['insight', 'pattern', 'commitment']).optional(),
    pinned: z.boolean().optional()
  })
  const memoryUpdateSchema = memoryCreateSchema.partial()

  app.get('/api/discipline/overview', async (context) => {
    const rawWindow = context.req.query('window') || '30d'
    const window = rawWindow === '90d' || rawWindow === 'all' ? rawWindow : '30d'
    const today = beijingToday()
    const days = window === '30d' ? 30 : window === '90d' ? 90 : null
    const start = days ? shiftDayKeyText(today, -(days - 1)) : null

    const windowRows = start
      ? await context.env.DB.prepare(
          `SELECT id,symbol,direction,lots,entry_time,exit_time,return_amount,trade_logic,review,mistake_tags
           FROM trades WHERE entry_time >= ? ORDER BY entry_time ASC, id ASC LIMIT 5000`
        )
          .bind(start)
          .all()
      : await context.env.DB.prepare(
          `SELECT id,symbol,direction,lots,entry_time,exit_time,return_amount,trade_logic,review,mistake_tags
           FROM trades ORDER BY entry_time ASC, id ASC LIMIT 5000`
        ).all()

    const toOverviewTrade = (row: any): OverviewTrade => ({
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
    })

    const windowTrades = (windowRows.results || []).map(toOverviewTrade)
    const errors = aggregateMistakeErrors(windowTrades)

    const latestRow = await context.env.DB.prepare(
      'SELECT trade_date,summary,verdict,review_json,updated_at FROM discipline_reviews ORDER BY updated_at DESC, trade_date DESC LIMIT 1'
    ).first<{ trade_date: string; summary: string; verdict: string; review_json: string; updated_at: string }>()
    const parsedLatest = latestRow ? parseJson<Partial<DisciplineReview>>(latestRow.review_json, {}) : null
    let recentMistake = buildRecentMistake(latestRow, windowTrades)
    if (recentMistake) {
      const missingIds = recentMistake.trade_ids.filter((id) => !recentMistake!.trades.some((trade) => trade.id === id))
      if (missingIds.length) {
        const placeholders = missingIds.map(() => '?').join(',')
        const extra = await context.env.DB.prepare(
          `SELECT id,symbol,direction,lots,entry_time,exit_time,return_amount,trade_logic,review,mistake_tags
           FROM trades WHERE id IN (${placeholders})`
        )
          .bind(...missingIds)
          .all()
        const combined = [...windowTrades, ...(extra.results || []).map(toOverviewTrade)]
        recentMistake = buildRecentMistake(latestRow, combined) || recentMistake
      }
    }

    const memoryRows = await context.env.DB.prepare(
      'SELECT * FROM discipline_memories ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT 60'
    ).all()
    const memories = (memoryRows.results || []).map((row: any) => ({
      id: Number(row.id),
      kind: row.kind,
      content: row.content,
      trigger_text: row.trigger_text,
      pinned: Boolean(row.pinned),
      source: row.source,
      evidence_trade_ids: parseJson<number[]>(row.evidence_trade_ids, []),
      created_at: row.created_at,
      updated_at: row.updated_at
    }))
    const pinnedMemory =
      memories.find((item) => item.pinned && item.kind === 'commitment') || memories.find((item) => item.pinned)
    const actionLine =
      parsedLatest?.cooling_line ||
      (pinnedMemory ? pinnedMemory.content : '') ||
      '先按计划执行；连亏后先暂停，不要急着把亏损赚回来。'

    // 历史补标：取最近 30 笔（不受窗口切换影响），建议只针对未打标的交易生成。
    const recentTagRows = await context.env.DB.prepare(
      `SELECT id,symbol,direction,lots,entry_time,exit_time,return_amount,trade_logic,review,mistake_tags
       FROM trades ORDER BY entry_time DESC, id DESC LIMIT 30`
    ).all()
    const labelTradesRaw = (recentTagRows.results || []).map(toOverviewTrade)
    const suggestions = buildMistakeSuggestions(labelTradesRaw)
    const labelTrades = labelTradesRaw
      .map((trade) => ({
        ...trade,
        tags: parseMistakeTagListText(trade.mistake_tags),
        suggested_tags: suggestions[trade.id] || []
      }))
      .sort((left, right) => right.entry_time.localeCompare(left.entry_time) || right.id - left.id)

    return context.json({
      window,
      today,
      mistake_tag_options: MISTAKE_TAGS,
      latest_review: latestRow
        ? {
            trade_date: latestRow.trade_date,
            summary: latestRow.summary,
            verdict: latestRow.verdict,
            cooling_line: parsedLatest?.cooling_line || '',
            updated_at: latestRow.updated_at
          }
        : null,
      action_line: actionLine,
      top_error: errors[0] || null,
      recent_mistake: recentMistake,
      errors,
      memories,
      label_trades: labelTrades
    })
  })

  app.post('/api/discipline/memories', async (context) => {
    const parsed = memoryCreateSchema.safeParse(await context.req.json().catch(() => null))
    if (!parsed.success) return context.json({ error: parsed.error.issues[0]?.message || '记忆参数无效' }, 400)
    const body = parsed.data
    const result = await context.env.DB.prepare(
      `INSERT INTO discipline_memories (kind, content, trigger_text, pinned, source, evidence_trade_ids)
       VALUES (?, ?, ?, ?, 'manual', '[]')`
    )
      .bind(body.kind || 'insight', body.content, body.trigger_text || null, body.pinned ? 1 : 0)
      .run()
    const row = await context.env.DB.prepare('SELECT * FROM discipline_memories WHERE id = ?')
      .bind(Number(result.meta.last_row_id))
      .first<any>()
    return context.json({ success: true, memory: row }, 201)
  })

  app.put('/api/discipline/memories/:id', async (context) => {
    const id = Number(context.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return context.json({ error: '记忆 ID 无效' }, 400)
    const parsed = memoryUpdateSchema.safeParse(await context.req.json().catch(() => null))
    if (!parsed.success) return context.json({ error: parsed.error.issues[0]?.message || '记忆参数无效' }, 400)
    const body = parsed.data
    const current = await context.env.DB.prepare('SELECT * FROM discipline_memories WHERE id = ?').bind(id).first<any>()
    if (!current) return context.json({ error: '记忆不存在' }, 404)
    const nextContent = body.content !== undefined ? body.content : current.content
    const nextTrigger = body.trigger_text !== undefined ? body.trigger_text : current.trigger_text
    const nextKind = body.kind !== undefined ? body.kind : current.kind
    const nextPinned = body.pinned !== undefined ? (body.pinned ? 1 : 0) : current.pinned
    await context.env.DB.prepare(
      `UPDATE discipline_memories SET kind=?, content=?, trigger_text=?, pinned=?, updated_at=datetime('now') WHERE id=?`
    )
      .bind(nextKind, nextContent, nextTrigger, nextPinned, id)
      .run()
    return context.json({ success: true })
  })

  app.delete('/api/discipline/memories/:id', async (context) => {
    const id = Number(context.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return context.json({ error: '记忆 ID 无效' }, 400)
    const result = await context.env.DB.prepare('DELETE FROM discipline_memories WHERE id = ?').bind(id).run()
    return context.json({ success: true, deleted: result.meta.changes || 0 })
  })

  app.post('/api/discipline/trades/tags', async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      updates?: Array<{ trade_id?: number; mistake_tags?: string | string[] | null }>
    } | null
    if (!body || !Array.isArray(body.updates) || !body.updates.length || body.updates.length > 50) {
      return context.json({ error: 'updates 必须是 1–50 条记录' }, 400)
    }
    let updated = 0
    for (const item of body.updates) {
      const id = Number(item?.trade_id)
      if (!Number.isInteger(id) || id <= 0) return context.json({ error: 'trade_id 无效' }, 400)
      const tags = normalizeMistakeTags(item.mistake_tags)
      const result = await context.env.DB.prepare(
        "UPDATE trades SET mistake_tags = ?, updated_at = datetime('now') WHERE id = ?"
      )
        .bind(tags, id)
        .run()
      updated += Number(result.meta.changes || 0)
    }
    return context.json({ success: true, updated })
  })
}
