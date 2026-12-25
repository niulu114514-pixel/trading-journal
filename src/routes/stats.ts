import type { Hono } from 'hono';
import type { AppEnv } from '../app-types';
import { avgRiskRewardSql, effectiveRiskRewardSql, statsPeriodSql } from '../lib/stats';

function boundedLimit(value: string | undefined, fallback: number, maximum: number): number {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), maximum) : fallback;
}

function validDate(value: string | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

type DateRange = { error: string } | { from?: string; to?: string };

/** from / to 都是可选的 YYYY-MM-DD，区间为左闭右开；返回 error 文案表示参数不合法。 */
function readDateRange(from: string | undefined, to: string | undefined): DateRange {
  if ((from && !validDate(from)) || (to && !validDate(to))) {
    return { error: 'from 和 to 必须是有效的 YYYY-MM-DD 日期' };
  }
  if (from && to && from >= to) return { error: 'to 必须晚于 from' };
  return { from, to };
}

/** entry_time 是不带时区的北京时间文本，按字典序比较即可等价于按时间先后比较。 */
function dateRangeConditions(range: { from?: string; to?: string }): { conditions: string[]; bindings: string[] } {
  const conditions = ["entry_time IS NOT NULL", "entry_time != ''"];
  const bindings: string[] = [];
  if (range.from) {
    conditions.push('entry_time >= ?');
    bindings.push(range.from);
  }
  if (range.to) {
    conditions.push('entry_time < ?');
    bindings.push(range.to);
  }
  return { conditions, bindings };
}

export function registerStatsRoutes(app: Hono<AppEnv>): void {
  app.get('/api/stats/series', async context => {
    const granularity = context.req.query('granularity') || 'month';
    const period = statsPeriodSql(granularity);
    if (!period) return context.json({ error: 'granularity 仅支持 day / week / month / year' }, 400);

    const range = readDateRange(context.req.query('from'), context.req.query('to'));
    if ('error' in range) return context.json({ error: range.error }, 400);
    const { conditions, bindings: filterBindings } = dateRangeConditions(range);

    const statement = context.env.DB.prepare(
      `SELECT ${period.expression} as period,
        COUNT(*) as trades,
        SUM(CASE WHEN result = '胜' THEN 1 ELSE 0 END) as wins,
        SUM(CASE WHEN result = '败' THEN 1 ELSE 0 END) as losses,
        COALESCE(SUM(return_amount), 0) as total_return,
        (${avgRiskRewardSql()}) as avg_rr
       FROM trades
       WHERE ${conditions.join(' AND ')}
       GROUP BY period ORDER BY period DESC LIMIT ?`
    );
    const limit = boundedLimit(context.req.query('limit'), 30, 366);
    const bindings: Array<string | number> = [...filterBindings, limit];
    if (period.format) bindings.unshift(period.format);
    const stats = await statement.bind(...bindings).all();
    return context.json({ granularity, series: stats.results });
  });

  app.get('/api/stats/monthly', async context => {
    const stats = await context.env.DB.prepare('SELECT * FROM monthly_stats ORDER BY month DESC LIMIT ?')
      .bind(boundedLimit(context.req.query('limit'), 12, 120)).all();
    return context.json(stats.results);
  });

  app.get('/api/stats/overview', async context => {
    const total = await context.env.DB.prepare(
      `SELECT COUNT(*) as total,
       SUM(CASE WHEN result = '胜' THEN 1 ELSE 0 END) as wins,
       SUM(CASE WHEN result = '败' THEN 1 ELSE 0 END) as losses,
       SUM(CASE WHEN result = '平' THEN 1 ELSE 0 END) as breakevens,
       COALESCE(SUM(return_amount), 0) as total_return,
       (${avgRiskRewardSql()}) as avg_rr,
       COALESCE(AVG(return_amount), 0) as expectancy,
       COALESCE(SUM(CASE WHEN return_amount > 0 THEN return_amount ELSE 0 END), 0) as gross_profit,
       COALESCE(ABS(SUM(CASE WHEN return_amount < 0 THEN return_amount ELSE 0 END)), 0) as gross_loss,
       COALESCE(MAX(return_amount), 0) as best_trade,
       COALESCE(MIN(return_amount), 0) as worst_trade,
       COALESCE(SUM(lots), 0) as total_lots,
       COALESCE(AVG(CASE WHEN return_amount > 0 THEN return_amount END), 0) as avg_win,
       COALESCE(AVG(CASE WHEN return_amount < 0 THEN return_amount END), 0) as avg_loss,
       SUM(CASE WHEN ${effectiveRiskRewardSql()} IS NOT NULL THEN 1 ELSE 0 END) as rr_count,
       SUM(CASE WHEN trading_system_id IS NOT NULL THEN 1 ELSE 0 END) as system_linked,
       (SELECT COUNT(*) FROM trade_strategy_snapshots) as snapshot_trades
       FROM trades`
    ).first();
    return context.json(total);
  });

  app.get('/api/stats/day', async context => {
    const date = context.req.query('date');
    if (!validDate(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400);

    // 与盈亏日历保持一致，统一用 strftime 按自然日归类，兼容带时间的 entry_time。
    const summary = await context.env.DB.prepare(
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
    ).bind(date).first();
    const trades = await context.env.DB.prepare(
      `SELECT id, symbol, direction, lots, entry_time, entry_price, exit_price,
       return_amount, risk_reward_ratio, ${effectiveRiskRewardSql()} as effective_rr, result, timeframe, exit_type
       FROM trades WHERE strftime('%Y-%m-%d', entry_time) = ?
       ORDER BY entry_time DESC, id DESC`
    ).bind(date).all();
    return context.json({ date, summary, trades: trades.results });
  });

  app.get('/api/stats/symbols', async context => {
    const stats = await context.env.DB.prepare(
      `SELECT symbol, COUNT(*) as trades,
       SUM(CASE WHEN result = '胜' THEN 1 ELSE 0 END) as wins,
       COALESCE(SUM(return_amount), 0) as total_return,
       (${avgRiskRewardSql()}) as avg_rr
       FROM trades GROUP BY symbol ORDER BY trades DESC`
    ).all();
    return context.json(stats.results);
  });

  // 收益曲线的原始数据：已出结果的交易按开仓时间升序排列，累计、回撤等由前端按所选范围计算。
  // 还没有结果的交易不参与累计，否则曲线会在那些点上报出偏低的权益。
  app.get('/api/stats/equity', async context => {
    const range = readDateRange(context.req.query('from'), context.req.query('to'));
    if ('error' in range) return context.json({ error: range.error }, 400);
    const { conditions, bindings } = dateRangeConditions(range);
    conditions.push('return_amount IS NOT NULL');

    const trades = await context.env.DB.prepare(
      `SELECT id, symbol, direction, lots, entry_time, return_amount, result
       FROM trades
       WHERE ${conditions.join(' AND ')}
       ORDER BY entry_time ASC, id ASC
       LIMIT 50000`
    ).bind(...bindings).all();
    return context.json({ trades: trades.results });
  });
}
