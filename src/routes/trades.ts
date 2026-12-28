import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../app-types'
import { effectiveRiskRewardSql, isValidDateKey, monthBounds } from '../lib/stats'
import { normalizeEntryTime, normalizeMistakeTags, normalizeTradeTimeframes } from '../lib/trades'
import { computeHoldSeconds } from '../lib/hold-duration'

const timeframeSchema = z
  .union([z.string().min(1).max(255), z.array(z.string().min(1).max(20)).min(1).max(20)])
  .transform((value) => normalizeTradeTimeframes(value))
  .pipe(z.string().min(1).max(255))

const tradeTimeSchema = (label: string) =>
  z
    .string()
    .min(1)
    .max(60)
    .transform((value, context) => {
      const normalized = normalizeEntryTime(value)
      if (!normalized)
        context.addIssue({
          code: 'custom',
          message: `${label} 无法识别，请使用 YYYY-MM-DD HH:mm:ss（或 HH:mm / ISO 8601）格式`
        })
      return normalized
    })

const entryTimeSchema = tradeTimeSchema('entry_time')
const exitTimeSchema = tradeTimeSchema('exit_time')

/** 交易字段的唯一校验入口：网页表单、MCP add_trade / update_trade 共用，保证两边写入的数据形状一致。 */
export const tradeFieldsSchema = z.object({
  symbol: z.string().min(1).max(50).optional(),
  code: z.string().min(1).max(20).nullable().optional(),
  entry_time: entryTimeSchema.nullable().optional(),
  exit_time: exitTimeSchema.nullable().optional(),
  lots: z.number().min(0.0001).max(1e6).optional(),
  entry_price: z.number().min(0).max(1e12).nullable().optional(),
  exit_price: z.number().min(0).max(1e12).nullable().optional(),
  direction: z.enum(['多', '空']).optional(),
  timeframe: timeframeSchema.optional(),
  trade_type: z.string().min(1).max(20).nullable().optional(),
  market_cycle: z.string().min(1).max(30).nullable().optional(),
  patterns: z.string().min(1).max(255).nullable().optional(),
  trade_logic: z.string().min(1).max(2000).nullable().optional(),
  exit_type: z.string().min(1).max(20).nullable().optional(),
  return_amount: z.number().min(-1e9).max(1e9).nullable().optional(),
  risk_reward_ratio: z.number().min(0).max(1e6).nullable().optional(),
  result: z.enum(['胜', '败', '平']).nullable().optional(),
  review: z.string().min(1).max(2000).nullable().optional(),
  mistake_tags: z
    .union([z.string().max(255), z.array(z.string().max(30)).max(12)])
    .nullable()
    .optional()
})

const dailyChartSchema = z.object({
  image_id: z.number().int().positive(),
  label: z.string().trim().max(40).nullable().optional()
})

export interface DailyChartLink {
  id: number
  trade_date: string
  image_id: number
  image_url: string
  sort_order: number
  label: string | null
}

const DAILY_CHART_SELECT = 'SELECT id,trade_date,image_id,image_url,sort_order,label FROM daily_chart_images'

export async function listDailyChartLinks(db: D1Database, date: string): Promise<DailyChartLink[]> {
  const rows = await db
    .prepare(`${DAILY_CHART_SELECT} WHERE trade_date=? ORDER BY id ASC`)
    .bind(date)
    .all<DailyChartLink>()
  return rows.results || []
}

export async function listDailyChartLinksForDates(
  db: D1Database,
  dates: string[]
): Promise<Record<string, DailyChartLink[]>> {
  const unique = [...new Set(dates.filter(Boolean))]
  if (!unique.length) return {}
  const placeholders = unique.map(() => '?').join(',')
  const rows = await db
    .prepare(`${DAILY_CHART_SELECT} WHERE trade_date IN (${placeholders}) ORDER BY id ASC`)
    .bind(...unique)
    .all<DailyChartLink>()
  const grouped: Record<string, DailyChartLink[]> = {}
  for (const row of rows.results || []) (grouped[row.trade_date] ||= []).push(row)
  return grouped
}

type ImageRow = { id: number; key: string; storage: string; tg_file_id: string | null; public_id: string | null }

function imageDisplayUrl(image: ImageRow): string {
  return image.public_id
    ? `/i/${image.public_id}`
    : image.storage === 'r2'
      ? `/api/image/r2/${encodeURIComponent(image.key)}`
      : `/api/image/tg/${encodeURIComponent(image.tg_file_id || image.key)}`
}

async function readImageById(db: D1Database, imageId: number): Promise<ImageRow | null> {
  return db.prepare('SELECT id,key,storage,tg_file_id,public_id FROM images WHERE id=?').bind(imageId).first<ImageRow>()
}

/** 向某天追加一张 K 线关联（同一图片重复添加时直接忽略，不重复插入）。 */
export async function appendDailyChartLink(
  db: D1Database,
  date: string,
  imageId: number,
  label?: string | null
): Promise<{ ok: true; added: boolean; charts: DailyChartLink[] } | { ok: false; status: 404; error: string }> {
  const image = await readImageById(db, imageId)
  if (!image) return { ok: false, status: 404, error: '图片不存在或已删除' }
  const cleanLabel = label ? String(label).trim().slice(0, 40) || null : null
  const existing = await db
    .prepare('SELECT id FROM daily_chart_images WHERE trade_date=? AND image_id=?')
    .bind(date, image.id)
    .first<{ id: number }>()
  if (existing) return { ok: true, added: false, charts: await listDailyChartLinks(db, date) }
  const maxRow = await db
    .prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM daily_chart_images WHERE trade_date=?')
    .bind(date)
    .first<{ max_order: number }>()
  const nextOrder = Number(maxRow?.max_order ?? -1) + 1
  await db
    .prepare('INSERT INTO daily_chart_images (trade_date,image_id,image_url,sort_order,label) VALUES (?,?,?,?,?)')
    .bind(date, image.id, imageDisplayUrl(image), nextOrder, cleanLabel)
    .run()
  return { ok: true, added: true, charts: await listDailyChartLinks(db, date) }
}

/** 清空某天原有关联后写入一张（旧版客户端覆盖语义）。先校验图片存在再删旧关联。 */
export async function replaceDailyChartLinks(
  db: D1Database,
  date: string,
  imageId: number,
  label?: string | null
): Promise<{ ok: true; charts: DailyChartLink[] } | { ok: false; status: 404; error: string }> {
  const image = await readImageById(db, imageId)
  if (!image) return { ok: false, status: 404, error: '图片不存在或已删除' }
  const cleanLabel = label ? String(label).trim().slice(0, 40) || null : null
  await db.batch([
    db.prepare('DELETE FROM daily_chart_images WHERE trade_date=?').bind(date),
    db
      .prepare('INSERT INTO daily_chart_images (trade_date,image_id,image_url,sort_order,label) VALUES (?,?,?,0,?)')
      .bind(date, image.id, imageDisplayUrl(image), cleanLabel)
  ])
  return { ok: true, charts: await listDailyChartLinks(db, date) }
}

type TradeRouteDependencies = {
  updateMonthlyStats(db: D1Database, entryTime: string | null): Promise<void>
  rebuildMonth(db: D1Database, month: string): Promise<void>
}

function boundedInteger(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number.parseInt(value || '', 10)
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, minimum), maximum) : fallback
}

function isCalendarDate(value: string): boolean {
  return isValidDateKey(value)
}

export function registerTradeRoutes(app: Hono<AppEnv>, dependencies: TradeRouteDependencies): void {
  app.get('/api/daily-charts/missing-dates', async (context) => {
    const dates = await context.env.DB.prepare(
      `SELECT DISTINCT substr(t.entry_time,1,10) AS date
       FROM trades t
       WHERE t.entry_time IS NOT NULL AND t.entry_time != ''
         AND NOT EXISTS (SELECT 1 FROM daily_chart_images d WHERE d.trade_date=substr(t.entry_time,1,10))
       ORDER BY date DESC LIMIT 90`
    ).all<{ date: string }>()
    return context.json({ dates: dates.results.map((row) => row.date) })
  })

  app.get('/api/daily-charts/:date', async (context) => {
    const tradeDate = context.req.param('date')
    if (!isCalendarDate(tradeDate)) return context.json({ error: '日期必须使用有效的 YYYY-MM-DD 日期' }, 400)
    const charts = await listDailyChartLinks(context.env.DB, tradeDate)
    return context.json({ charts, chart: charts[0] || null })
  })

  // 追加一张关联（多图模式默认入口）。
  app.post('/api/daily-charts/:date', async (context) => {
    const tradeDate = context.req.param('date')
    if (!isCalendarDate(tradeDate)) return context.json({ error: '日期必须使用有效的 YYYY-MM-DD 日期' }, 400)
    const parsed = dailyChartSchema.safeParse(await context.req.json().catch(() => null))
    if (!parsed.success) return context.json({ error: '请选择已上传的图片' }, 400)
    const result = await appendDailyChartLink(context.env.DB, tradeDate, parsed.data.image_id, parsed.data.label)
    if (!result.ok) return context.json({ error: result.error }, result.status)
    return context.json(
      { success: true, added: result.added, charts: result.charts, chart: result.charts[0] || null },
      result.added ? 201 : 200
    )
  })

  // 兼容旧前端：PUT 仍是替换当日全部关联。
  app.put('/api/daily-charts/:date', async (context) => {
    const tradeDate = context.req.param('date')
    if (!isCalendarDate(tradeDate)) return context.json({ error: '日期必须使用有效的 YYYY-MM-DD 日期' }, 400)
    const parsed = dailyChartSchema.safeParse(await context.req.json().catch(() => null))
    if (!parsed.success) return context.json({ error: '请选择已上传的图片' }, 400)
    const result = await replaceDailyChartLinks(context.env.DB, tradeDate, parsed.data.image_id, parsed.data.label)
    if (!result.ok) return context.json({ error: result.error }, result.status)
    return context.json({ success: true, chart: result.charts[0] || null, charts: result.charts })
  })

  // 只移除某一张关联，图片仍保留在图床中。
  app.delete('/api/daily-charts/:date/items/:itemId', async (context) => {
    const tradeDate = context.req.param('date')
    const itemId = Number(context.req.param('itemId'))
    if (!isCalendarDate(tradeDate) || !Number.isInteger(itemId) || itemId <= 0) {
      return context.json({ error: '参数无效' }, 400)
    }
    await context.env.DB.prepare('DELETE FROM daily_chart_images WHERE id=? AND trade_date=?')
      .bind(itemId, tradeDate)
      .run()
    return context.json({ success: true, charts: await listDailyChartLinks(context.env.DB, tradeDate) })
  })

  app.delete('/api/daily-charts/:date', async (context) => {
    const tradeDate = context.req.param('date')
    if (!isCalendarDate(tradeDate)) return context.json({ error: '日期必须使用有效的 YYYY-MM-DD 日期' }, 400)
    await context.env.DB.prepare('DELETE FROM daily_chart_images WHERE trade_date=?').bind(tradeDate).run()
    return context.json({ success: true })
  })

  app.get('/api/trades', async (context) => {
    const page = boundedInteger(context.req.query('page'), 1, 1, 1_000_000)
    const limit = boundedInteger(context.req.query('limit'), 50, 1, 200)
    const where = ['1=1']
    const parameters: (string | number)[] = []
    const filters = {
      symbol: context.req.query('symbol'),
      result: context.req.query('result'),
      direction: context.req.query('direction'),
      timeframe: context.req.query('timeframe')
    }
    if (filters.symbol) {
      where.push('t.symbol = ?')
      parameters.push(filters.symbol.trim())
    }
    if (filters.result) {
      where.push('t.result = ?')
      parameters.push(filters.result)
    }
    if (filters.direction) {
      where.push('t.direction = ?')
      parameters.push(filters.direction)
    }
    if (filters.timeframe) {
      where.push("instr(',' || replace(t.timeframe, ' ', '') || ',', ',' || ? || ',') > 0")
      parameters.push(filters.timeframe.trim())
    }
    const month = context.req.query('month')
    if (month) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        return context.json({ error: 'month 必须使用 YYYY-MM 格式' }, 400)
      }
      const bounds = monthBounds(month)
      where.push('t.entry_time >= ?', 't.entry_time < ?')
      parameters.push(bounds.start, bounds.end)
    }

    const whereSql = `WHERE ${where.join(' AND ')}`
    const count = await context.env.DB.prepare(`SELECT COUNT(*) as total FROM trades t ${whereSql}`)
      .bind(...parameters)
      .first<{ total: number }>()
    const trades = await context.env.DB.prepare(
      `SELECT t.*,
        ${effectiveRiskRewardSql('t')} AS effective_rr,
        (SELECT id FROM daily_chart_images WHERE trade_date=substr(t.entry_time,1,10) ORDER BY id ASC LIMIT 1) AS daily_chart_id,
        (SELECT image_url FROM daily_chart_images WHERE trade_date=substr(t.entry_time,1,10) ORDER BY id ASC LIMIT 1) AS daily_chart_image
       FROM trades t
       ${whereSql} ORDER BY t.entry_time DESC LIMIT ? OFFSET ?`
    )
      .bind(...parameters, limit, (page - 1) * limit)
      .all<Record<string, any>>()
    // 一天多张 K 线不能用 LEFT JOIN（会把每笔交易重复成行）；按本页日期一次查出分组挂回。
    const linksByDate = await listDailyChartLinksForDates(
      context.env.DB,
      trades.results.map((row) => String(row.entry_time || '').slice(0, 10))
    )
    const items = trades.results.map((row) => {
      const links = linksByDate[String(row.entry_time || '').slice(0, 10)] || []
      return { ...row, daily_chart_images: links, daily_chart_count: links.length }
    })
    return context.json({ trades: items, total: count?.total || 0, page, limit })
  })

  app.get('/api/trades/:id', async (context) => {
    const id = context.req.param('id')
    const trade = await context.env.DB.prepare(
      `SELECT t.*,
       ${effectiveRiskRewardSql('t')} AS effective_rr,
       (SELECT id FROM daily_chart_images WHERE trade_date=substr(t.entry_time,1,10) ORDER BY id ASC LIMIT 1) AS daily_chart_id,
       (SELECT image_url FROM daily_chart_images WHERE trade_date=substr(t.entry_time,1,10) ORDER BY id ASC LIMIT 1) AS daily_chart_image
       FROM trades t WHERE t.id=?`
    )
      .bind(id)
      .first<Record<string, unknown>>()
    if (!trade) return context.json({ error: 'Not found' }, 404)
    const links = await listDailyChartLinks(context.env.DB, String(trade.entry_time || '').slice(0, 10))
    return context.json({
      ...trade,
      hold_seconds: computeHoldSeconds({
        entry_time: String(trade.entry_time || ''),
        exit_time: trade.exit_time ? String(trade.exit_time) : null,
        review: trade.review ? String(trade.review) : null
      }),
      daily_chart_images: links,
      daily_chart_count: links.length
    })
  })

  app.post('/api/trades', async (context) => {
    const parsed = tradeFieldsSchema.safeParse(await context.req.json().catch(() => null))
    if (!parsed.success) {
      return context.json(
        {
          error: '参数校验失败',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), msg: issue.message }))
        },
        400
      )
    }
    const trade = parsed.data
    if (trade.entry_time && trade.exit_time && trade.exit_time < trade.entry_time) {
      return context.json({ error: '平仓时间不能早于开仓时间' }, 400)
    }
    const result = await context.env.DB.prepare(
      `INSERT INTO trades (symbol,code,entry_time,exit_time,lots,entry_price,exit_price,direction,timeframe,trade_type,market_cycle,patterns,trade_logic,exit_type,return_amount,risk_reward_ratio,result,review,mistake_tags)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
      .bind(
        trade.symbol || 'XAUUSD',
        trade.code || null,
        trade.entry_time || null,
        trade.exit_time ?? null,
        trade.lots ?? 1,
        trade.entry_price ?? null,
        trade.exit_price ?? null,
        trade.direction || '多',
        trade.timeframe || '5M',
        trade.trade_type || null,
        trade.market_cycle || null,
        trade.patterns || null,
        trade.trade_logic || null,
        trade.exit_type || null,
        trade.return_amount ?? null,
        trade.risk_reward_ratio ?? null,
        trade.result || null,
        trade.review || null,
        normalizeMistakeTags(trade.mistake_tags)
      )
      .run()
    const tradeId = Number(result.meta.last_row_id)
    await dependencies.updateMonthlyStats(context.env.DB, trade.entry_time ?? null)
    return context.json({ id: tradeId, success: true }, 201)
  })

  app.put('/api/trades/:id', async (context) => {
    const parsed = tradeFieldsSchema.safeParse(await context.req.json().catch(() => null))
    if (!parsed.success) {
      return context.json(
        {
          error: '参数校验失败',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), msg: issue.message }))
        },
        400
      )
    }
    const trade = parsed.data
    const id = context.req.param('id')
    const before = await context.env.DB.prepare('SELECT entry_time,exit_time FROM trades WHERE id=?')
      .bind(id)
      .first<{ entry_time: string | null; exit_time: string | null }>()
    if (!before) return context.json({ error: 'Not found' }, 404)
    const nextEntry = trade.entry_time !== undefined ? trade.entry_time : before.entry_time
    const nextExit = trade.exit_time !== undefined ? trade.exit_time : before.exit_time
    if (nextEntry && nextExit && nextExit < nextEntry) {
      return context.json({ error: '平仓时间不能早于开仓时间' }, 400)
    }

    const updatable = [
      'symbol',
      'code',
      'entry_time',
      'exit_time',
      'lots',
      'entry_price',
      'exit_price',
      'direction',
      'timeframe',
      'trade_type',
      'market_cycle',
      'patterns',
      'trade_logic',
      'exit_type',
      'return_amount',
      'risk_reward_ratio',
      'result',
      'review',
      'mistake_tags'
    ] as const
    const fields: string[] = []
    const values: unknown[] = []
    for (const field of updatable) {
      if (trade[field] !== undefined) {
        fields.push(`${field} = ?`)
        values.push(field === 'mistake_tags' ? normalizeMistakeTags(trade[field]) : trade[field])
      }
    }
    if (!fields.length) return context.json({ error: 'No fields to update' }, 400)
    if (fields.length) {
      fields.push("updated_at = datetime('now')")
      await context.env.DB.prepare(`UPDATE trades SET ${fields.join(', ')} WHERE id=?`)
        .bind(...values, id)
        .run()
    }

    const after = await context.env.DB.prepare('SELECT entry_time FROM trades WHERE id=?')
      .bind(id)
      .first<{ entry_time: string | null }>()
    const months = new Set<string>()
    if (before.entry_time) months.add(before.entry_time.substring(0, 7))
    if (after?.entry_time) months.add(after.entry_time.substring(0, 7))
    for (const month of months) await dependencies.rebuildMonth(context.env.DB, month)
    return context.json({ success: true })
  })

  app.delete('/api/trades/:id', async (context) => {
    const id = context.req.param('id')
    const trade = await context.env.DB.prepare('SELECT entry_time FROM trades WHERE id=?')
      .bind(id)
      .first<{ entry_time: string | null }>()
    if (!trade) return context.json({ error: 'Not found' }, 404)
    await context.env.DB.prepare('DELETE FROM trades WHERE id=?').bind(id).run()
    await dependencies.updateMonthlyStats(context.env.DB, trade.entry_time)
    return context.json({ success: true })
  })
}
