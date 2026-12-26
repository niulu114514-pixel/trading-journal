import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../app-types'
import { generateToken } from '../lib/crypto'
import { avgRiskRewardSql, effectiveRiskRewardSql, isValidDateKey } from '../lib/stats'
import { queryDailySeries, querySymbolStats, queryTradeOverview } from '../services/stats'

type DashboardShareRecord = {
  id: number
  token: string
  title: string
  expires_at: string | null
  revoked_at: string | null
  access_count: number
  last_accessed_at: string | null
  created_at: string
}

function utcTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19)
}

function isShareExpired(expiresAt: string | null | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false
  return Date.parse(`${expiresAt.replace(' ', 'T')}Z`) <= now
}

function parseExpiresAt(raw: string | null | undefined): string | null {
  if (!raw) return null
  const date = new Date(raw)
  if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now() + 30_000) {
    throw new Error('到期时间必须晚于当前时间')
  }
  return utcTimestamp(date)
}

function boundedInteger(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number.parseInt(value || '', 10)
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, minimum), maximum) : fallback
}

const createSchema = z.object({
  title: z.string().trim().max(80).optional(),
  expires_in_days: z.number().int().min(0).max(3650).nullable().optional(),
  expires_at: z.string().max(60).nullable().optional()
})

export function registerDashboardShareRoutes(app: Hono<AppEnv>): void {
  // ===================== 看板分享管理（需登录） =====================

  app.get('/api/dashboard-shares', async (context) => {
    const rows = await context.env.DB.prepare(
      `SELECT id,token,title,expires_at,revoked_at,access_count,last_accessed_at,created_at
       FROM dashboard_shares ORDER BY created_at DESC, id DESC LIMIT 100`
    ).all<DashboardShareRecord>()
    const origin = new URL(context.req.url).origin
    return context.json(
      rows.results.map((row) => ({
        ...row,
        url: `${origin}/share/dashboard/${row.token}`,
        status: row.revoked_at ? 'revoked' : isShareExpired(row.expires_at) ? 'expired' : 'active'
      }))
    )
  })

  app.post('/api/dashboard-shares', async (context) => {
    const parsed = createSchema.safeParse(await context.req.json().catch(() => ({})))
    if (!parsed.success) return context.json({ error: '分享参数无效' }, 400)
    const { title, expires_in_days, expires_at } = parsed.data

    let expiresAt: string | null
    try {
      expiresAt =
        expires_in_days !== undefined && expires_in_days !== null
          ? expires_in_days === 0
            ? null
            : utcTimestamp(new Date(Date.now() + expires_in_days * 86400000))
          : parseExpiresAt(expires_at)
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : '到期时间无效' }, 400)
    }

    const shareTitle = title || '交易数据看板'
    const token = generateToken(24)
    const result = await context.env.DB.prepare('INSERT INTO dashboard_shares(token,title,expires_at) VALUES(?,?,?)')
      .bind(token, shareTitle, expiresAt)
      .run()
    return context.json(
      {
        success: true,
        id: result.meta.last_row_id,
        token,
        title: shareTitle,
        expires_at: expiresAt,
        url: `${new URL(context.req.url).origin}/share/dashboard/${token}`
      },
      201
    )
  })

  app.post('/api/dashboard-shares/:id/revoke', async (context) => {
    const id = Number(context.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return context.json({ error: '无效的分享 ID' }, 400)
    const result = await context.env.DB.prepare(
      "UPDATE dashboard_shares SET revoked_at=datetime('now') WHERE id=? AND revoked_at IS NULL"
    )
      .bind(id)
      .run()
    if (!result.meta.changes) return context.json({ error: '分享不存在或已停用' }, 404)
    return context.json({ success: true })
  })

  app.delete('/api/dashboard-shares/:id', async (context) => {
    const id = Number(context.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return context.json({ error: '无效的分享 ID' }, 400)
    const result = await context.env.DB.prepare('DELETE FROM dashboard_shares WHERE id=?').bind(id).run()
    if (!result.meta.changes) return context.json({ error: '分享链接不存在' }, 404)
    return context.json({ success: true })
  })

  // ===================== 公开只读看板（无需登录） =====================

  type PublicShareResolution = { share: DashboardShareRecord } | { error: string; status: 400 | 404 | 410 }

  async function resolvePublicShare(db: D1Database, token: string): Promise<PublicShareResolution> {
    if (!/^[a-f0-9]{48}$/i.test(token)) return { error: '分享不存在', status: 404 }
    const share = await db
      .prepare('SELECT * FROM dashboard_shares WHERE token=?')
      .bind(token)
      .first<DashboardShareRecord>()
    if (!share) return { error: '分享不存在', status: 404 }
    if (share.revoked_at) return { error: '分享已停用', status: 410 }
    if (isShareExpired(share.expires_at)) return { error: '分享已过期', status: 410 }
    return { share }
  }

  const PUBLIC_TRADE_COLUMNS = `id,symbol,code,entry_time,exit_time,lots,entry_price,exit_price,direction,timeframe,
    trade_type,market_cycle,patterns,trade_logic,exit_type,return_amount,risk_reward_ratio,
    ${effectiveRiskRewardSql()} as effective_rr,result,review,created_at,updated_at,
    (SELECT image_url FROM daily_chart_images WHERE trade_date=substr(entry_time,1,10) ORDER BY id ASC LIMIT 1) as daily_chart_image,
    (SELECT COUNT(*) FROM daily_chart_images WHERE trade_date=substr(entry_time,1,10)) as daily_chart_count`
  const NO_STORE = { 'Cache-Control': 'no-store' }

  // 新的公开页先取汇总（不含大段复盘日志），交易日志按页单独拉取。
  app.get('/api/public/dashboard-shares/:token/summary', async (context) => {
    const resolved = await resolvePublicShare(context.env.DB, context.req.param('token'))
    if ('error' in resolved) return context.json({ error: resolved.error }, resolved.status)
    const { share } = resolved
    const db = context.env.DB
    await db
      .prepare("UPDATE dashboard_shares SET access_count=access_count+1,last_accessed_at=datetime('now') WHERE id=?")
      .bind(share.id)
      .run()

    const [overview, symbols, days, equityTrades] = await Promise.all([
      queryTradeOverview(db),
      querySymbolStats(db),
      queryDailySeries(db),
      db
        .prepare(
          `SELECT id,symbol,direction,lots,entry_time,return_amount,result,
          timeframe,trade_type,market_cycle,patterns,exit_type
         FROM trades WHERE return_amount IS NOT NULL
         ORDER BY entry_time ASC, id ASC LIMIT 50000`
        )
        .all()
    ])

    return context.json(
      {
        title: share.title,
        expires_at: share.expires_at,
        created_at: share.created_at,
        data: {
          overview: overview || {},
          symbols: symbols.results,
          days: days.results,
          equity_trades: equityTrades.results,
          total_trades: Number((overview as { total?: number } | null)?.total || 0)
        }
      },
      200,
      NO_STORE
    )
  })

  app.get('/api/public/dashboard-shares/:token/trades', async (context) => {
    const resolved = await resolvePublicShare(context.env.DB, context.req.param('token'))
    if ('error' in resolved) return context.json({ error: resolved.error }, resolved.status)
    const page = boundedInteger(context.req.query('page'), 1, 1, 1_000_000)
    const limit = boundedInteger(context.req.query('limit'), 20, 1, 100)
    const db = context.env.DB
    const [count, trades] = await Promise.all([
      db.prepare('SELECT COUNT(*) as total FROM trades').first<{ total: number }>(),
      db
        .prepare(`SELECT ${PUBLIC_TRADE_COLUMNS} FROM trades ORDER BY entry_time DESC, id DESC LIMIT ? OFFSET ?`)
        .bind(limit, (page - 1) * limit)
        .all()
    ])
    return context.json(
      {
        trades: trades.results,
        total: Number(count?.total || 0),
        page,
        limit
      },
      200,
      NO_STORE
    )
  })

  app.get('/api/public/dashboard-shares/:token/day', async (context) => {
    const resolved = await resolvePublicShare(context.env.DB, context.req.param('token'))
    if ('error' in resolved) return context.json({ error: resolved.error }, resolved.status)
    const date = context.req.query('date')
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    const db = context.env.DB
    const [summary, trades] = await Promise.all([
      db
        .prepare(
          `SELECT COUNT(*) as total,
         SUM(CASE WHEN result = '胜' THEN 1 ELSE 0 END) as wins,
         SUM(CASE WHEN result = '败' THEN 1 ELSE 0 END) as losses,
         SUM(CASE WHEN result = '平' THEN 1 ELSE 0 END) as breakevens,
         COALESCE(SUM(return_amount), 0) as total_return,
         COALESCE(SUM(lots), 0) as total_lots,
         COALESCE(AVG(return_amount), 0) as expectancy,
         COALESCE(AVG(CASE WHEN return_amount > 0 THEN return_amount END), 0) as avg_win,
         COALESCE(AVG(CASE WHEN return_amount < 0 THEN return_amount END), 0) as avg_loss,
         COALESCE(MAX(return_amount), 0) as best_trade,
         COALESCE(MIN(return_amount), 0) as worst_trade,
         (${avgRiskRewardSql()}) as avg_rr
         FROM trades WHERE strftime('%Y-%m-%d', entry_time) = ?`
        )
        .bind(date)
        .first(),
      db
        .prepare(
          `SELECT ${PUBLIC_TRADE_COLUMNS} FROM trades
         WHERE strftime('%Y-%m-%d', entry_time) = ?
         ORDER BY entry_time DESC, id DESC`
        )
        .bind(date)
        .all()
    ])
    return context.json({ date, summary, trades: trades.results }, 200, NO_STORE)
  })

  // 公开只读当日全部 K 线关联图（支持一天多张），供分享看板详情弹窗翻页查看。
  app.get('/api/public/dashboard-shares/:token/daily-charts', async (context) => {
    const resolved = await resolvePublicShare(context.env.DB, context.req.param('token'))
    if ('error' in resolved) return context.json({ error: resolved.error }, resolved.status)
    const date = context.req.query('date')
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    const rows = await context.env.DB.prepare(
      'SELECT id,trade_date,image_id,image_url,label FROM daily_chart_images WHERE trade_date=? ORDER BY id ASC'
    )
      .bind(date)
      .all()
    return context.json({ date, charts: rows.results }, 200, NO_STORE)
  })

  // 旧版公开页依赖一次性返回全部交易与日志；保留给部署瞬间的旧页面缓存，新页面已改用 summary + trades 分页。
  app.get('/api/public/dashboard-shares/:token', async (context) => {
    const resolved = await resolvePublicShare(context.env.DB, context.req.param('token'))
    if ('error' in resolved) return context.json({ error: resolved.error }, resolved.status)
    const { share } = resolved

    const db = context.env.DB
    await db
      .prepare("UPDATE dashboard_shares SET access_count=access_count+1,last_accessed_at=datetime('now') WHERE id=?")
      .bind(share.id)
      .run()

    const [overview, symbols, trades, days] = await Promise.all([
      queryTradeOverview(db),
      querySymbolStats(db),
      db.prepare(`SELECT ${PUBLIC_TRADE_COLUMNS} FROM trades ORDER BY entry_time DESC, id DESC LIMIT 50000`).all(),
      queryDailySeries(db)
    ])

    return context.json(
      {
        title: share.title,
        expires_at: share.expires_at,
        created_at: share.created_at,
        data: {
          overview: overview || {},
          symbols: symbols.results,
          trades: trades.results,
          days: days.results
        }
      },
      200,
      NO_STORE
    )
  })
}
