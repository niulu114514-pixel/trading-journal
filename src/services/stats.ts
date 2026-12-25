import { avgRiskRewardSql, effectiveRiskRewardSql } from '../lib/stats'

/** 登录看板与公开看板分享共用的统计口径，避免两处 SQL 漂移。 */

export async function queryTradeOverview(db: D1Database) {
  return db
    .prepare(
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
     SUM(CASE WHEN ${effectiveRiskRewardSql()} IS NOT NULL THEN 1 ELSE 0 END) as rr_count
     FROM trades`
    )
    .first()
}

export async function querySymbolStats(db: D1Database) {
  return db
    .prepare(
      `SELECT symbol, COUNT(*) as trades,
     SUM(CASE WHEN result = '胜' THEN 1 ELSE 0 END) as wins,
     COALESCE(SUM(return_amount), 0) as total_return,
     (${avgRiskRewardSql()}) as avg_rr
     FROM trades GROUP BY symbol ORDER BY trades DESC`
    )
    .all()
}

export async function queryDailySeries(db: D1Database) {
  return db
    .prepare(
      `SELECT strftime('%Y-%m-%d', entry_time) as period,
     COUNT(*) as trades,
     SUM(CASE WHEN result = '胜' THEN 1 ELSE 0 END) as wins,
     SUM(CASE WHEN result = '败' THEN 1 ELSE 0 END) as losses,
     COALESCE(SUM(return_amount), 0) as total_return
     FROM trades
     WHERE entry_time IS NOT NULL AND entry_time != ''
     GROUP BY period ORDER BY period DESC`
    )
    .all()
}
