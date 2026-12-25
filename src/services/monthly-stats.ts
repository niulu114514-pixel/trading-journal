import { monthBounds } from '../lib/stats'

export async function updateMonthlyStats(db: D1Database, entryTime: string | null) {
  if (!entryTime) return
  await rebuildMonth(db, entryTime.substring(0, 7))
}

// 重建某个月的聚合统计（修复 #1 盈亏比公式、#2 跨月漂移、#3 范围查询）
export async function rebuildMonth(db: D1Database, month: string) {
  if (!/^\d{4}-\d{2}$/.test(month)) return
  const b = monthBounds(month)

  const stats = await db
    .prepare(
      `
    SELECT
      COUNT(*) as total_trades,
      SUM(CASE WHEN result = '胜' THEN 1 ELSE 0 END) as win_count,
      SUM(CASE WHEN result = '败' THEN 1 ELSE 0 END) as loss_count,
      COALESCE(SUM(CASE WHEN return_amount > 0 THEN return_amount ELSE 0 END), 0) as gross_profit,
      COALESCE(SUM(CASE WHEN return_amount < 0 THEN return_amount ELSE 0 END), 0) as gross_loss,
      COALESCE(SUM(return_amount), 0) as total_return,
      COALESCE(ROUND(AVG(risk_reward_ratio), 2), 0) as avg_rr
    FROM trades
    WHERE entry_time >= ? AND entry_time < ?
  `
    )
    .bind(b.start, b.end)
    .first<any>()

  if (!stats || stats.total_trades === 0) {
    // 该月已无交易，清理 monthly_stats 中残留的行
    await db.prepare('DELETE FROM monthly_stats WHERE month = ?').bind(month).run()
    return
  }

  const winRate = stats.total_trades > 0 ? (stats.win_count / stats.total_trades) * 100 : 0
  // 真实盈亏比 = 毛利 / 毛损；无亏损时视为 999
  const profitFactor = stats.gross_loss > 0 ? stats.gross_profit / stats.gross_loss : stats.gross_profit > 0 ? 999 : 0

  await db
    .prepare(
      `
    INSERT INTO monthly_stats (month, total_trades, win_count, loss_count, total_return, win_rate, avg_rr, profit_factor)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(month) DO UPDATE SET
      total_trades = excluded.total_trades,
      win_count = excluded.win_count,
      loss_count = excluded.loss_count,
      total_return = excluded.total_return,
      win_rate = excluded.win_rate,
      avg_rr = excluded.avg_rr,
      profit_factor = excluded.profit_factor,
      updated_at = datetime('now')
  `
    )
    .bind(
      month,
      stats.total_trades,
      stats.win_count,
      stats.loss_count,
      stats.total_return,
      Math.round(winRate * 100) / 100,
      stats.avg_rr ?? 0,
      Math.round(profitFactor * 100) / 100
    )
    .run()
}
