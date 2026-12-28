import type { Hono } from 'hono'
import type { AppEnv } from '../app-types'
import { isValidDateKey } from '../lib/stats'
import { buildSummary, computeHoldSeconds } from '../lib/discipline'
import { checkFxMarketConnection, type MarketHealthResult } from '../services/market'
import { checkYafConnection, type ServiceHealthResult } from '../services/yaf'
import { z } from 'zod'
import { normalizeMistakeTags } from '../lib/trades'
import { queryDisciplineOverview } from '../services/discipline-overview'
import { readDisciplineSettings, saveDisciplineSettings } from '../services/discipline-settings'
import { isQuantifiedRule } from '../lib/discipline-rules'
import { readAiUsageSummary } from '../services/ai-usage'
import {
  PRIMARY_MODEL,
  FALLBACK_MODEL,
  THIRD_MODEL,
  NOTE_TAG,
  beijingToday,
  buildYafReviewTagUrl,
  readTrades,
  readReview,
  runDayReview,
  runSingleTradeAnalysis,
  runUploadNoteTask,
  serializeReview,
  serializeReviewListItem
} from '../services/discipline-jobs'

export { buildYafReviewTagUrl, queryDisciplineReview } from '../services/discipline-jobs'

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

export function registerDisciplineRoutes(app: Hono<AppEnv>): void {
  app.get('/api/discipline/settings', async (context) => {
    const settings = await readDisciplineSettings(context.env.DB)
    const ai_usage = await readAiUsageSummary(context.env.DB)
    return context.json(
      {
        settings,
        ai_usage,
        models: [
          context.env.AI_MODEL_PRIMARY || PRIMARY_MODEL,
          context.env.AI_MODEL_FALLBACK || FALLBACK_MODEL,
          THIRD_MODEL
        ]
      },
      200,
      { 'Cache-Control': 'no-store' }
    )
  })

  app.put('/api/discipline/settings', async (context) => {
    const raw = await context.req.json().catch(() => ({}))
    try {
      const settings = await saveDisciplineSettings(context.env.DB, raw)
      return context.json({ settings })
    } catch (error) {
      const msg = error instanceof z.ZodError ? '开关参数格式不正确（仅接受布尔值字段）' : '保存设置失败'
      return context.json({ error: msg }, 400)
    }
  })

  // 同步单笔立即分析（API/MCP 与测试兼容入口）。前端「立即分析」走后台任务接口以便刷新恢复。
  app.post('/api/discipline/trades/:id/analyze', async (context) => {
    const id = Number(context.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return context.json({ error: '交易 ID 无效' }, 400)
    const settings = await readDisciplineSettings(context.env.DB)
    if (!settings.single_analysis_enabled) {
      return context.json({ error: '单笔立即分析已在「设置 → 纪律复盘」中关闭' }, 403)
    }
    const exists = await context.env.DB.prepare('SELECT id FROM trades WHERE id=?').bind(id).first()
    if (!exists) return context.json({ error: '交易不存在' }, 404)
    try {
      return context.json(await runSingleTradeAnalysis(context.env, id))
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : '单笔分析失败' }, 500)
    }
  })

  app.get('/api/discipline/context', async (context) => {
    const date = context.req.query('date') || beijingToday()
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    const rawTrades = await readTrades(context.env.DB, date)
    const trades = rawTrades.map((trade) => ({ ...trade, hold_seconds: computeHoldSeconds(trade) }))
    const existing = await readReview(context.env.DB, date)
    const recentRows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,kline_meta,note_memo_id,updated_at FROM discipline_reviews ORDER BY trade_date DESC LIMIT 14'
    ).all()
    const recent = (recentRows.results || []).map((row: any) => ({
      ...serializeReviewListItem(row),
      note_memo_id: row.note_memo_id || null
    }))
    return context.json({
      date,
      today: beijingToday(),
      trades,
      summary: buildSummary(rawTrades),
      review: existing ? serializeReview(existing, buildYafReviewTagUrl(context.env)) : null,
      recent,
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
      'SELECT trade_date,verdict,summary,model,kline_meta,updated_at FROM discipline_reviews WHERE trade_date >= ? AND trade_date < ? ORDER BY trade_date ASC'
    )
      .bind(start, end)
      .all()
    return context.json({ month, reviews: (rows.results || []).map((row: any) => serializeReviewListItem(row)) })
  })

  app.get('/api/discipline/reviews', async (context) => {
    const limit = Math.max(1, Math.min(60, Number.parseInt(context.req.query('limit') || '20', 10) || 20))
    const rows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,kline_meta,note_memo_id,updated_at FROM discipline_reviews ORDER BY trade_date DESC LIMIT ?'
    )
      .bind(limit)
      .all()
    return context.json(
      (rows.results || []).map((row: any) => ({
        ...serializeReviewListItem(row),
        note_memo_id: row.note_memo_id || null
      }))
    )
  })

  app.get('/api/discipline/reviews/:date', async (context) => {
    const date = context.req.param('date')
    if (!isValidDateKey(date)) return context.json({ error: '日期格式无效' }, 400)
    const row = await readReview(context.env.DB, date)
    if (!row) {
      if (context.req.query('optional') === '1') {
        return context.json({
          date,
          summary: '',
          verdict: '',
          review: null,
          model: null,
          updated_at: null,
          is_partial: false,
          is_fallback: false
        })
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

  // 同步整日纪律复盘（API/MCP 与测试兼容入口）。前端生成按钮走后台任务接口。
  app.post('/api/discipline/reviews', async (context) => {
    const settings = await readDisciplineSettings(context.env.DB)
    if (!settings.ai_review_enabled) {
      return context.json({ error: 'AI 纪律复盘已在「设置 → 纪律复盘」中关闭' }, 403)
    }
    const body = (await context.req.json().catch(() => ({}))) as { date?: string }
    const date = body.date || beijingToday()
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    if (date > beijingToday()) return context.json({ error: '不能分析未来日期' }, 400)
    const trades = await readTrades(context.env.DB, date)
    if (!trades.length) return context.json({ error: '这一天没有交易记录，无法进行纪律复盘' }, 400)
    try {
      const result = await runDayReview(context.env, date)
      return context.json({ ...result, note_tag: result.note_tag || NOTE_TAG })
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : '纪律复盘生成失败' }, 500)
    }
  })

  app.post('/api/discipline/reviews/:date/upload-note', async (context) => {
    const date = context.req.param('date')
    if (!isValidDateKey(date)) return context.json({ error: '日期格式无效' }, 400)
    const existing = await readReview(context.env.DB, date)
    if (!existing) return context.json({ error: '请先生成这一天的复盘' }, 404)
    try {
      return context.json(await runUploadNoteTask(context.env, date))
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : '上传笔记失败' }, 502)
    }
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
    const rawAuto = context.req.query('auto_tags')
    const autoOverride = rawAuto === '1' ? true : rawAuto === '0' ? false : undefined
    return context.json(await queryDisciplineOverview(context.env.DB, context.req.query('window'), autoOverride))
  })

  /** 新增交易弹窗顶部的「今日纪律红线」只读提醒：取最近一次明日规则 + 用户置顶承诺，不拦截保存。 */
  app.get('/api/discipline/reminder', async (context) => {
    const settings = await readDisciplineSettings(context.env.DB)
    if (!settings.trade_reminder_enabled) {
      return context.json({ enabled: false, source_date: null, rules: [], commitments: [] })
    }
    const rows = await context.env.DB.prepare(
      'SELECT trade_date, review_json FROM discipline_reviews ORDER BY trade_date DESC LIMIT 8'
    ).all<{ trade_date: string; review_json: string }>()
    let sourceDate: string | null = null
    let rules: string[] = []
    for (const row of rows.results || []) {
      try {
        const parsed = JSON.parse(row.review_json || '{}') as { tomorrow_rules?: unknown }
        const list = Array.isArray(parsed.tomorrow_rules)
          ? parsed.tomorrow_rules
              .map((item) => String(item || '').trim())
              .filter(Boolean)
              .slice(0, 3)
          : []
        if (list.length) {
          sourceDate = String(row.trade_date)
          // 优先展示量化规则；旧复盘若还是口号则先原样展示提醒
          const quantified = list.filter((r) => isQuantifiedRule(r))
          rules = (quantified.length ? quantified : list).slice(0, 3)
          break
        }
      } catch {
        continue
      }
    }
    const pinnedRows = await context.env.DB.prepare(
      'SELECT content FROM discipline_memories WHERE pinned = 1 ORDER BY updated_at DESC LIMIT 3'
    ).all<{ content: string }>()
    const commitments = (pinnedRows.results || []).map((row) => String(row.content || '').trim()).filter(Boolean)
    return context.json({ enabled: true, source_date: sourceDate, rules, commitments })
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
