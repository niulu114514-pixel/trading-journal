import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app-types';
import { effectiveRiskRewardSql, isValidDateKey, monthBounds } from '../lib/stats';
import { normalizeEntryTime, normalizeTradeTimeframes } from '../lib/trades';

const timeframeSchema = z.union([
  z.string().min(1).max(255),
  z.array(z.string().min(1).max(20)).min(1).max(20)
]).transform(value => normalizeTradeTimeframes(value)).pipe(z.string().min(1).max(255));

const entryTimeSchema = z.string().min(1).max(60).transform((value, context) => {
  const normalized = normalizeEntryTime(value);
  if (!normalized) context.addIssue({ code: 'custom', message: 'entry_time 无法识别，请使用 YYYY-MM-DD HH:mm 或 ISO 8601 格式' });
  return normalized;
});

/** 交易字段的唯一校验入口：网页表单、MCP add_trade / update_trade 共用，保证两边写入的数据形状一致。 */
export const tradeFieldsSchema = z.object({
  symbol: z.string().min(1).max(50).optional(),
  code: z.string().min(1).max(20).nullable().optional(),
  entry_time: entryTimeSchema.nullable().optional(),
  lots: z.number().min(0.0001).max(1e6).optional(),
  entry_price: z.number().min(0).max(1e12).nullable().optional(),
  exit_price: z.number().min(0).max(1e12).nullable().optional(),
  direction: z.enum(['多', '空']).optional(),
  timeframe: timeframeSchema.optional(),
  trading_system_id: z.number().int().positive().nullable().optional(),
  trade_type: z.string().min(1).max(20).nullable().optional(),
  market_cycle: z.string().min(1).max(30).nullable().optional(),
  patterns: z.string().min(1).max(255).nullable().optional(),
  trade_logic: z.string().min(1).max(2000).nullable().optional(),
  exit_type: z.string().min(1).max(20).nullable().optional(),
  return_amount: z.number().min(-1e9).max(1e9).nullable().optional(),
  risk_reward_ratio: z.number().min(0).max(1e6).nullable().optional(),
  result: z.enum(['胜', '败', '平']).nullable().optional(),
  review: z.string().min(1).max(2000).nullable().optional()
});

const dailyChartSchema = z.object({
  image_id: z.number().int().positive()
});

type TradeRouteDependencies = {
  captureTradeStrategySnapshot(db: D1Database, tradeId: number, systemId: number | null | undefined): Promise<void>;
  updateMonthlyStats(db: D1Database, entryTime: string | null): Promise<void>;
  rebuildMonth(db: D1Database, month: string): Promise<void>;
};

function boundedInteger(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, minimum), maximum) : fallback;
}

function isCalendarDate(value: string): boolean {
  return isValidDateKey(value);
}

export function registerTradeRoutes(app: Hono<AppEnv>, dependencies: TradeRouteDependencies): void {
  app.get('/api/daily-charts/missing-dates', async context => {
    const dates = await context.env.DB.prepare(
      `SELECT DISTINCT substr(t.entry_time,1,10) AS date
       FROM trades t
       WHERE t.entry_time IS NOT NULL AND t.entry_time != ''
         AND NOT EXISTS (SELECT 1 FROM daily_chart_images d WHERE d.trade_date=substr(t.entry_time,1,10))
       ORDER BY date DESC LIMIT 90`
    ).all<{ date: string }>();
    return context.json({ dates: dates.results.map(row => row.date) });
  });

  app.get('/api/daily-charts/:date', async context => {
    const tradeDate = context.req.param('date');
    if (!isCalendarDate(tradeDate)) return context.json({ error: '日期必须使用有效的 YYYY-MM-DD 格式' }, 400);
    const chart = await context.env.DB.prepare(
      'SELECT id,trade_date,image_id,image_url,created_at,updated_at FROM daily_chart_images WHERE trade_date=?'
    ).bind(tradeDate).first<Record<string, unknown>>();
    return context.json({ chart: chart || null });
  });

  app.put('/api/daily-charts/:date', async context => {
    const tradeDate = context.req.param('date');
    if (!isCalendarDate(tradeDate)) return context.json({ error: '日期必须使用有效的 YYYY-MM-DD 格式' }, 400);
    const parsed = dailyChartSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return context.json({ error: '请选择已上传的图片' }, 400);
    const image = await context.env.DB.prepare(
      'SELECT id,key,storage,tg_file_id,public_id FROM images WHERE id=?'
    ).bind(parsed.data.image_id).first<{ id: number; key: string; storage: string; tg_file_id: string | null; public_id: string | null }>();
    if (!image) return context.json({ error: '图片不存在或已删除' }, 404);
    const imageUrl = image.public_id
      ? `/i/${image.public_id}`
      : image.storage === 'r2'
        ? `/api/image/r2/${encodeURIComponent(image.key)}`
        : `/api/image/tg/${encodeURIComponent(image.tg_file_id || image.key)}`;
    await context.env.DB.prepare(
      `INSERT INTO daily_chart_images (trade_date,image_id,image_url) VALUES (?,?,?)
       ON CONFLICT(trade_date) DO UPDATE SET image_id=excluded.image_id,image_url=excluded.image_url,updated_at=datetime('now')`
    ).bind(tradeDate, image.id, imageUrl).run();
    const chart = await context.env.DB.prepare(
      'SELECT id,trade_date,image_id,image_url,created_at,updated_at FROM daily_chart_images WHERE trade_date=?'
    ).bind(tradeDate).first<Record<string, unknown>>();
    return context.json({ success: true, chart });
  });

  app.delete('/api/daily-charts/:date', async context => {
    const tradeDate = context.req.param('date');
    if (!isCalendarDate(tradeDate)) return context.json({ error: '日期必须使用有效的 YYYY-MM-DD 格式' }, 400);
    await context.env.DB.prepare('DELETE FROM daily_chart_images WHERE trade_date=?').bind(tradeDate).run();
    return context.json({ success: true });
  });

  app.get('/api/trades', async context => {
    const page = boundedInteger(context.req.query('page'), 1, 1, 1_000_000);
    const limit = boundedInteger(context.req.query('limit'), 50, 1, 200);
    const where = ['1=1'];
    const parameters: (string | number)[] = [];
    const filters = {
      symbol: context.req.query('symbol'),
      result: context.req.query('result'),
      direction: context.req.query('direction'),
      timeframe: context.req.query('timeframe'),
      systemId: context.req.query('trading_system_id')
    };
    if (filters.symbol) { where.push('t.symbol = ?'); parameters.push(filters.symbol.trim()); }
    if (filters.result) { where.push('t.result = ?'); parameters.push(filters.result); }
    if (filters.direction) { where.push('t.direction = ?'); parameters.push(filters.direction); }
    if (filters.timeframe) {
      where.push("instr(',' || replace(t.timeframe, ' ', '') || ',', ',' || ? || ',') > 0");
      parameters.push(filters.timeframe.trim());
    }
    if (filters.systemId) { where.push('t.trading_system_id = ?'); parameters.push(filters.systemId); }
    const month = context.req.query('month');
    if (month) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        return context.json({ error: 'month 必须使用 YYYY-MM 格式' }, 400);
      }
      const bounds = monthBounds(month);
      where.push('t.entry_time >= ?', 't.entry_time < ?');
      parameters.push(bounds.start, bounds.end);
    }

    const whereSql = `WHERE ${where.join(' AND ')}`;
    const count = await context.env.DB.prepare(`SELECT COUNT(*) as total FROM trades t ${whereSql}`)
      .bind(...parameters).first<{ total: number }>();
    const trades = await context.env.DB.prepare(
      `SELECT t.*, COALESCE(ss.system_name,s.name) AS trading_system_name,
        ${effectiveRiskRewardSql('t')} AS effective_rr,
        dc.id AS daily_chart_id,dc.image_url AS daily_chart_image,
        CASE WHEN ss.id IS NULL THEN 0 ELSE 1 END AS strategy_snapshot_locked
       FROM trades t LEFT JOIN trading_systems s ON s.id=t.trading_system_id
       LEFT JOIN trade_strategy_snapshots ss ON ss.trade_id=t.id
       LEFT JOIN daily_chart_images dc ON dc.trade_date=substr(t.entry_time,1,10)
       ${whereSql} ORDER BY t.entry_time DESC LIMIT ? OFFSET ?`
    ).bind(...parameters, limit, (page - 1) * limit).all();
    return context.json({ trades: trades.results, total: count?.total || 0, page, limit });
  });

  app.get('/api/trades/:id', async context => {
    const id = context.req.param('id');
    const trade = await context.env.DB.prepare(
      `SELECT t.*, COALESCE(ss.system_name,s.name) AS trading_system_name,
       ${effectiveRiskRewardSql('t')} AS effective_rr,
       dc.id AS daily_chart_id,dc.image_url AS daily_chart_image,
       ss.version_id AS strategy_version_id,ss.created_at AS strategy_snapshot_at,
       CASE WHEN ss.id IS NULL THEN 0 ELSE 1 END AS strategy_snapshot_locked
       FROM trades t LEFT JOIN trading_systems s ON s.id=t.trading_system_id
       LEFT JOIN trade_strategy_snapshots ss ON ss.trade_id=t.id
       LEFT JOIN daily_chart_images dc ON dc.trade_date=substr(t.entry_time,1,10) WHERE t.id=?`
    ).bind(id).first<Record<string, unknown>>();
    if (!trade) return context.json({ error: 'Not found' }, 404);
    return context.json(trade);
  });

  app.get('/api/trades/:id/strategy-snapshot', async context => {
    const row = await context.env.DB.prepare(
      'SELECT system_id,system_name,version_id,snapshot_json,created_at FROM trade_strategy_snapshots WHERE trade_id=?'
    ).bind(context.req.param('id')).first<Record<string, unknown> & { snapshot_json: string }>();
    if (!row) return context.json({ error: '这笔历史交易尚未锁定脑图版本' }, 404);
    return context.json({ ...row, snapshot: JSON.parse(row.snapshot_json) });
  });

  app.post('/api/trades', async context => {
    const parsed = tradeFieldsSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json({ error: '参数校验失败', issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), msg: issue.message })) }, 400);
    }
    const trade = parsed.data;
    const result = await context.env.DB.prepare(
      `INSERT INTO trades (symbol,code,entry_time,lots,entry_price,exit_price,direction,timeframe,trading_system_id,trade_type,market_cycle,patterns,trade_logic,exit_type,return_amount,risk_reward_ratio,result,review)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(
      trade.symbol || 'XAUUSD', trade.code || null, trade.entry_time || null, trade.lots ?? 1,
      trade.entry_price ?? null, trade.exit_price ?? null,
      trade.direction || '多', trade.timeframe || '5M', trade.trading_system_id ?? null,
      trade.trade_type || null, trade.market_cycle || null, trade.patterns || null, trade.trade_logic || null,
      trade.exit_type || null, trade.return_amount ?? null, trade.risk_reward_ratio ?? null,
      trade.result || null, trade.review || null
    ).run();
    const tradeId = Number(result.meta.last_row_id);
    await dependencies.captureTradeStrategySnapshot(context.env.DB, tradeId, trade.trading_system_id);
    await dependencies.updateMonthlyStats(context.env.DB, trade.entry_time ?? null);
    return context.json({ id: tradeId, success: true, strategy_snapshot_locked: Boolean(trade.trading_system_id) }, 201);
  });

  app.put('/api/trades/:id', async context => {
    const parsed = tradeFieldsSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json({ error: '参数校验失败', issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), msg: issue.message })) }, 400);
    }
    const trade = parsed.data;
    const id = context.req.param('id');
    const before = await context.env.DB.prepare('SELECT entry_time,trading_system_id FROM trades WHERE id=?')
      .bind(id).first<{ entry_time: string | null; trading_system_id: number | null }>();
    if (!before) return context.json({ error: 'Not found' }, 404);

    const updatable = ['symbol', 'code', 'entry_time', 'lots', 'entry_price', 'exit_price', 'direction', 'timeframe', 'trading_system_id',
      'trade_type', 'market_cycle', 'patterns', 'trade_logic', 'exit_type', 'return_amount', 'risk_reward_ratio',
      'result', 'review'] as const;
    const fields: string[] = [];
    const values: unknown[] = [];
    for (const field of updatable) {
      if (trade[field] !== undefined) { fields.push(`${field} = ?`); values.push(trade[field]); }
    }
    if (!fields.length) return context.json({ error: 'No fields to update' }, 400);
    if (fields.length) {
      fields.push("updated_at = datetime('now')");
      await context.env.DB.prepare(`UPDATE trades SET ${fields.join(', ')} WHERE id=?`).bind(...values, id).run();
    }

    const existingSnapshot = await context.env.DB.prepare('SELECT id FROM trade_strategy_snapshots WHERE trade_id=?').bind(id).first();
    if (trade.trading_system_id !== undefined || !existingSnapshot) {
      await dependencies.captureTradeStrategySnapshot(context.env.DB, Number(id), trade.trading_system_id !== undefined ? trade.trading_system_id : before.trading_system_id);
    }

    const after = await context.env.DB.prepare('SELECT entry_time FROM trades WHERE id=?').bind(id).first<{ entry_time: string | null }>();
    const months = new Set<string>();
    if (before.entry_time) months.add(before.entry_time.substring(0, 7));
    if (after?.entry_time) months.add(after.entry_time.substring(0, 7));
    for (const month of months) await dependencies.rebuildMonth(context.env.DB, month);
    return context.json({ success: true });
  });

  app.delete('/api/trades/:id', async context => {
    const id = context.req.param('id');
    const trade = await context.env.DB.prepare('SELECT entry_time FROM trades WHERE id=?')
      .bind(id).first<{ entry_time: string | null }>();
    if (!trade) return context.json({ error: 'Not found' }, 404);
    await context.env.DB.prepare('DELETE FROM trades WHERE id=?').bind(id).run();
    await dependencies.updateMonthlyStats(context.env.DB, trade.entry_time);
    return context.json({ success: true });
  });
}
