import type { Hono } from 'hono'
import type { AppEnv } from '../app-types'
import { isValidDateKey } from '../lib/stats'
import { CHART_INTERVALS, fetchChartKlines, normalizeSymbol, type ChartInterval } from '../services/market'

export function registerMarketRoutes(app: Hono<AppEnv>): void {
  // 自动获取当日 K 线上下文：临时拉取行情 K 线 + 读取当天该品种交易点位（K 线不落 D1）。
  app.get('/api/market/daily-chart-context', async (context) => {
    const date = context.req.query('date') || ''
    if (!isValidDateKey(date)) return context.json({ error: '日期必须使用有效的 YYYY-MM-DD 格式' }, 400)
    const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
    if (date > today) return context.json({ error: '不能获取未来日期的 K 线' }, 400)

    const intervalRaw = context.req.query('interval') || '5min'
    if (!(CHART_INTERVALS as readonly string[]).includes(intervalRaw)) {
      return context.json({ error: `周期仅支持 ${CHART_INTERVALS.join(', ')}` }, 400)
    }
    const symbol = normalizeSymbol(context.req.query('symbol') || '')
    if (!symbol) return context.json({ error: '请指定交易品种 symbol' }, 400)

    const daySymbolRows = await context.env.DB.prepare(
      "SELECT DISTINCT UPPER(symbol) AS symbol FROM trades WHERE substr(entry_time,1,10)=? AND symbol IS NOT NULL AND symbol != '' ORDER BY symbol ASC"
    )
      .bind(date)
      .all<{ symbol: string }>()
    const daySymbols = (daySymbolRows.results || []).map((row) => String(row.symbol))

    const tradeRows = await context.env.DB.prepare(
      `SELECT id,direction,entry_time,exit_time,entry_price,exit_price,lots,return_amount,result,review
       FROM trades WHERE substr(entry_time,1,10)=? AND UPPER(symbol)=? ORDER BY entry_time ASC, id ASC`
    )
      .bind(date, symbol)
      .all()

    try {
      const chart = await fetchChartKlines(symbol, date, intervalRaw as ChartInterval, {
        auth: context.env.FX_MCP_AUTH,
        url: context.env.FX_MCP_URL
      })
      return context.json({
        date,
        symbol: chart.symbol,
        interval: chart.interval,
        source_symbol: chart.sourceSymbol,
        is_proxy: chart.isProxy,
        proxy_note: chart.proxyNote,
        provider: 'fx_mcp',
        day_symbols: daySymbols,
        bars: chart.bars,
        next_day_bars: chart.nextDayBars,
        warmup_bars: chart.warmupBars,
        trades: tradeRows.results,
        message: chart.bars.length
          ? null
          : '当天该品种没有该周期 K 线（可能周末/节假日休市，或超出行情数据保留期；可换更大周期如 1h 试试）'
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : '拉取行情 K 线失败'
      return context.json({ error: message }, 502)
    }
  })
}
