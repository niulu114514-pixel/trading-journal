/**
 * 人民币看板汇率与折算服务：
 * - 汇率源优先复用 FX 行情 MCP 的 USD/CNH（离岸人民币）日线收盘价（不传 fresh，走上游默认缓存省额度）；
 * - 备用免费源 open.er-api.com 兜底最新汇率；支持用户手动固定汇率；
 * - 缓存存于 app_config（已在完整备份列表中，零新建表）：
 *   历史日期汇率永久缓存不重复拉取；最新汇率缓存 30 分钟或手动刷新；
 * - 支持三口径：latest（默认，按最新汇率统一折算）、daily（按平仓北京时间日期历史汇率）、fixed（手动固定汇率）。
 */

import { z } from 'zod'
import type { Bindings } from '../app-types'
import { beijingDateKey, callFxMcpTool, shiftDateKey } from './market'
import { resolveBeijingTimes } from '../lib/market-time'
import { formatBeijingTimestamp } from '../lib/discipline'
import { avgRiskRewardSql, effectiveRiskRewardSql } from '../lib/stats'
import { querySymbolStats, queryTradeOverview } from './stats'

const SETTINGS_KEY = 'currency_settings'
const CACHE_KEY = 'fx_usd_cny_cache'
const LATEST_TTL_MS = 30 * 60 * 1000
const ER_API_URL = 'https://open.er-api.com/v6/latest/USD'

export type CurrencyMode = 'latest' | 'daily' | 'fixed'
export type DisplayCurrency = 'USD' | 'CNY'

export interface CurrencySettings {
  /** 数据看板主显示币种：在「设置 → 币种与汇率」中切换，默认 USD。 */
  display_currency: DisplayCurrency
  /** 是否在数据看板开启双币种展示（主币金额旁/下方同时附注副币）。 */
  dual_currency_enabled: boolean
  mode: CurrencyMode
  fixed_rate: number | null
}

export interface FxCnyCache {
  rates: Record<string, number>
  history_start: string | null
  latest_rate: number | null
  latest_date: string | null
  source: 'fx_mcp' | 'er_api'
  latest_fetched_at: number
}

export const currencySettingsPatchSchema = z
  .object({
    display_currency: z.enum(['USD', 'CNY']).optional(),
    dual_currency_enabled: z.boolean().optional(),
    mode: z.enum(['latest', 'daily', 'fixed']).optional(),
    fixed_rate: z.union([z.number().min(1, '汇率需在 1–50 之间').max(50, '汇率需在 1–50 之间'), z.null()]).optional()
  })
  .strict()

async function readConfig<T>(db: D1Database, key: string): Promise<T | null> {
  try {
    const row = await db
      .prepare('SELECT config_value FROM app_config WHERE config_key=?')
      .bind(key)
      .first<{ config_value: string }>()
    return row?.config_value ? (JSON.parse(row.config_value) as T) : null
  } catch {
    return null
  }
}

async function writeConfig(db: D1Database, key: string, value: unknown, description: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO app_config (config_key, config_value, description) VALUES (?, ?, ?)
       ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`
    )
    .bind(key, JSON.stringify(value), description)
    .run()
}

export async function readCurrencySettings(db: D1Database): Promise<CurrencySettings> {
  const stored = await readConfig<Partial<CurrencySettings>>(db, SETTINGS_KEY)
  const displayCurrency: DisplayCurrency = stored?.display_currency === 'CNY' ? 'CNY' : 'USD'
  const mode: CurrencyMode = stored?.mode === 'daily' || stored?.mode === 'fixed' ? stored.mode : 'latest'
  const fixedRate =
    typeof stored?.fixed_rate === 'number' && Number.isFinite(stored.fixed_rate) && stored.fixed_rate > 0
      ? stored.fixed_rate
      : null
  return {
    display_currency: displayCurrency,
    dual_currency_enabled: stored?.dual_currency_enabled === true,
    mode,
    fixed_rate: fixedRate
  }
}

export async function saveCurrencySettings(db: D1Database, patch: unknown): Promise<CurrencySettings> {
  const parsed = currencySettingsPatchSchema.parse(patch || {})
  const current = await readCurrencySettings(db)
  const next: CurrencySettings = {
    display_currency: parsed.display_currency ?? current.display_currency,
    dual_currency_enabled: parsed.dual_currency_enabled ?? current.dual_currency_enabled,
    mode: parsed.mode ?? current.mode,
    fixed_rate: parsed.fixed_rate !== undefined ? parsed.fixed_rate : current.fixed_rate
  }
  if (next.mode === 'fixed' && next.fixed_rate === null) {
    throw new Error('使用手动固定汇率前请先填写一个汇率数值（如 6.68）')
  }
  await writeConfig(db, SETTINGS_KEY, next, '人民币看板汇率折算设置')
  return next
}

async function readFxCache(db: D1Database): Promise<FxCnyCache> {
  const stored = await readConfig<Partial<FxCnyCache>>(db, CACHE_KEY)
  const rates =
    stored?.rates && typeof stored.rates === 'object'
      ? Object.fromEntries(
          Object.entries(stored.rates).filter(([k, v]) => /^\d{4}-\d{2}-\d{2}$/.test(k) && Number(v) > 0)
        )
      : {}
  const latestRate = typeof stored?.latest_rate === 'number' && stored.latest_rate > 0 ? stored.latest_rate : null
  return {
    rates,
    history_start: stored?.history_start || null,
    latest_rate: latestRate,
    latest_date: stored?.latest_date || null,
    source: stored?.source === 'er_api' ? 'er_api' : 'fx_mcp',
    latest_fetched_at: typeof stored?.latest_fetched_at === 'number' ? stored.latest_fetched_at : 0
  }
}

/** 从前一个最近有效交易日回退查找日期汇率（周末/节假日休市无报价时向前找最多 10 天）。 */
export function lookupDailyRate(
  rates: Record<string, number>,
  date: string
): { rate: number; rate_date: string } | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && rates[date] > 0) return { rate: rates[date], rate_date: date }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  for (let i = 1; i <= 10; i += 1) {
    const prev = shiftDateKey(date, -i)
    if (rates[prev] > 0) return { rate: rates[prev], rate_date: prev }
  }
  return null
}

/** 平仓时间对应的北京时间日期（用于确定按历史汇率折算时使用哪一天的汇率）。 */
export function resolveExitBeijingDate(trade: {
  entry_time: string
  exit_time?: string | null
  review?: string | null
}): string {
  const aligned = resolveBeijingTimes(trade, 'mt5_auto')
  return (
    aligned.exitBeijing?.slice(0, 10) ||
    aligned.entryBeijing?.slice(0, 10) ||
    String(trade.entry_time || '').slice(0, 10)
  )
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

async function fetchLatestFromErApi(fetcher: typeof fetch): Promise<number | null> {
  try {
    const res = await fetcher(ER_API_URL, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return null
    const data = (await res.json()) as { result?: string; rates?: Record<string, number> }
    const rate = Number(data?.rates?.CNY)
    return data?.result === 'success' && Number.isFinite(rate) && rate > 0 ? rate : null
  } catch {
    return null
  }
}

function emptyCache(): FxCnyCache {
  return {
    rates: {},
    history_start: null,
    latest_rate: null,
    latest_date: null,
    source: 'fx_mcp',
    latest_fetched_at: 0
  }
}

/**
 * 确保缓存中有满足 mode 所需的最新汇率（及 daily 模式所需的历史日线），只在必要时发起一次 FX MCP 请求。
 */
export async function ensureRatesCache(
  env: Pick<Bindings, 'DB' | 'FX_MCP_AUTH' | 'FX_MCP_URL'>,
  settings: CurrencySettings,
  options: { refresh?: boolean; fetchImpl?: typeof fetch; nowMs?: number } = {}
): Promise<{ cache: FxCnyCache; warning: string | null }> {
  const nowMs = options.nowMs ?? Date.now()
  const cache = (await readFxCache(env.DB)) || emptyCache()
  const todayKey = beijingDateKey(new Date(nowMs))
  const trades = await env.DB.prepare(
    'SELECT entry_time, exit_time, review FROM trades WHERE return_amount IS NOT NULL ORDER BY entry_time ASC LIMIT 50000'
  ).all<{ entry_time: string; exit_time: string | null; review: string | null }>()

  let earliestExitDate: string | null = null
  if (settings.mode === 'daily') {
    for (const row of trades.results || []) {
      const d = resolveExitBeijingDate(row)
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && (!earliestExitDate || d < earliestExitDate)) earliestExitDate = d
    }
  }

  const needLatest =
    settings.mode !== 'fixed' &&
    (!cache.latest_rate || nowMs - cache.latest_fetched_at > LATEST_TTL_MS || Boolean(options.refresh))
  const historyMissing =
    settings.mode === 'daily' &&
    earliestExitDate !== null &&
    (!cache.history_start || earliestExitDate < cache.history_start || !lookupDailyRate(cache.rates, earliestExitDate))
  // 今天（或最近交易日）的日线也要在缓存内，避免 latest 模式拿的是旧日期汇率
  const latestStale =
    settings.mode !== 'fixed' &&
    (!cache.latest_date || cache.latest_date < todayKey) &&
    nowMs - cache.latest_fetched_at > LATEST_TTL_MS
  const needFetch = needLatest || historyMissing || latestStale

  let warning: string | null = null
  let dirty = false

  if (needFetch) {
    const daysSpan = earliestExitDate
      ? Math.max(1, Math.round((Date.parse(todayKey) - Date.parse(earliestExitDate)) / 86400000))
      : 1
    const outputsize = historyMissing ? Math.min(2500, Math.max(30, Math.ceil((daysSpan + 15) * 1.6))) : 12
    try {
      const payload = await callFxMcpTool(
        'forex_get_timeseries',
        { symbol: 'USD/CNH', interval: '1day', outputsize, order: 'desc' },
        { auth: env.FX_MCP_AUTH, url: env.FX_MCP_URL, timeoutMs: 18_000, fetchImpl: options.fetchImpl }
      )
      const values: Array<{ datetime?: string; close?: string | number }> = Array.isArray(payload?.values)
        ? payload.values
        : []
      let added = 0
      for (const item of values) {
        const date = String(item?.datetime || '').slice(0, 10)
        const close = Number(item?.close)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close) || close < 1 || close > 20) continue
        // 历史已缓存日期不重复改写（历史收盘价本就不变）；今天/最新日期允许随刷新更新
        if (date < todayKey && cache.rates[date] > 0 && !historyMissing) continue
        cache.rates[date] = close
        added += 1
      }
      const dates = Object.keys(cache.rates)
        .filter((d) => d <= todayKey && cache.rates[d] > 0)
        .sort()
      const maxDate = dates[dates.length - 1]
      if (added > 0 && maxDate) {
        cache.latest_rate = cache.rates[maxDate]
        cache.latest_date = maxDate
        cache.source = 'fx_mcp'
        cache.latest_fetched_at = nowMs
        dirty = true
      }
      if (historyMissing && earliestExitDate && lookupDailyRate(cache.rates, earliestExitDate)) {
        cache.history_start =
          !cache.history_start || earliestExitDate < cache.history_start ? earliestExitDate : cache.history_start
        dirty = true
      }
      if (!maxDate) throw new Error('汇率接口返回空数据')
    } catch (error) {
      warning = `FX 汇率拉取失败：${error instanceof Error ? error.message : '网络异常'}`
    }
  }

  // 最新汇率仍缺失或刚刷新失败时，用 er-api 最新参考汇率兜底
  if ((settings.mode !== 'fixed' || settings.fixed_rate === null) && !cache.latest_rate) {
    const erRate = await fetchLatestFromErApi(options.fetchImpl || fetch)
    if (erRate) {
      cache.latest_rate = erRate
      cache.latest_date = todayKey
      cache.source = 'er_api'
      cache.latest_fetched_at = nowMs
      dirty = true
      warning = 'FX 行情源暂不可用，最新汇率已用公开参考汇率源兜底'
    } else {
      warning = warning || '暂时无法获取汇率，请稍候点「刷新汇率」或切到「手动固定汇率」'
    }
  } else if (warning && settings.mode !== 'fixed') {
    warning += '；当前显示为已缓存汇率'
  }

  if (dirty) {
    try {
      await writeConfig(env.DB, CACHE_KEY, cache, 'USD/CNH 汇率历史与最新值缓存（历史永久缓存）')
    } catch {
      // 缓存写失败不影响本次计算
    }
  }
  return { cache, warning }
}

interface CurrencyTradeRow {
  id: number
  symbol: string
  direction: string
  lots: number | null
  entry_time: string
  exit_time: string | null
  return_amount: number | null
  risk_reward_ratio: number | null
  effective_rr: number | null
  result: string | null
  timeframe: string | null
  trade_type: string | null
  market_cycle: string | null
  patterns: string | null
  exit_type: string | null
  review: string | null
}

function sumCents(values: number[]): number {
  let cents = 0
  for (const value of values) cents += Math.round(value * 100)
  return cents / 100
}

function summarizeMoney(values: number[]) {
  const positive = values.filter((value) => value > 0)
  const negative = values.filter((value) => value < 0)
  const grossProfit = sumCents(positive)
  const negativeNet = sumCents(negative)
  let best = 0
  let worst = 0
  values.forEach((value, index) => {
    if (index === 0 || value > best) best = value
    if (index === 0 || value < worst) worst = value
  })
  const net = sumCents(values)
  return {
    total_return: net,
    expectancy: values.length ? round2(net / values.length) : 0,
    gross_profit: grossProfit,
    gross_loss: round2(Math.abs(negativeNet)),
    best_trade: round2(best),
    worst_trade: round2(worst),
    avg_win: positive.length ? round2(grossProfit / positive.length) : 0,
    avg_loss: negative.length ? round2(negativeNet / negative.length) : 0
  }
}

/**
 * 人民币折算汇总数据：
 * - trades：已出结果交易按汇率折算后的 CNY 金额（附 usd_amount 原值），供收益曲线与海报使用；
 * - overview / symbols / daily_series / day_summaries / day_trades：与原版 USD 看板各统计接口完全同口径，
 *   笔数、胜负平、手数、RR 直接沿用原 SQL 统计，仅金额字段替换为 CNY，保证看板原版布局可无缝切换币种。
 */
export async function getCurrencyOverview(
  env: Pick<Bindings, 'DB' | 'FX_MCP_AUTH' | 'FX_MCP_URL'>,
  options: { refresh?: boolean; fetchImpl?: typeof fetch; nowMs?: number } = {}
) {
  const settings = await readCurrencySettings(env.DB)
  const { cache, warning: cacheWarning } = await ensureRatesCache(env, settings, options)

  const [rows, baseOverview, baseSymbols, dailyAvgRrRows] = await Promise.all([
    env.DB.prepare(
      `SELECT id, symbol, direction, lots, entry_time, exit_time, return_amount, risk_reward_ratio,
              ${effectiveRiskRewardSql()} as effective_rr,
              result, timeframe, trade_type, market_cycle, patterns, exit_type, review
       FROM trades ORDER BY entry_time ASC, id ASC LIMIT 50000`
    ).all<CurrencyTradeRow>(),
    queryTradeOverview(env.DB),
    querySymbolStats(env.DB),
    env.DB.prepare(
      `SELECT strftime('%Y-%m-%d', entry_time) as period, (${avgRiskRewardSql()}) as avg_rr
       FROM trades WHERE entry_time IS NOT NULL AND entry_time != ''
       GROUP BY strftime('%Y-%m-%d', entry_time)`
    ).all<{ period: string; avg_rr: number | null }>()
  ])

  const latestRate = cache.latest_rate ?? settings.fixed_rate ?? null
  const warnings: string[] = []
  if (cacheWarning && settings.mode !== 'fixed') warnings.push(cacheWarning)

  const fixedFallbackUsed = settings.mode === 'fixed' && settings.fixed_rate === null
  if (fixedFallbackUsed) warnings.push('尚未填写有效固定汇率，暂用最新汇率显示；请填入固定汇率保存。')

  const fallbackDateSet = new Set<string>()
  const allTrades = (rows.results || []).map((t) => {
    const hasResult = t.return_amount !== null && t.return_amount !== undefined
    const usd = hasResult ? Number(t.return_amount) : null
    let rate: number = latestRate ?? 0
    let rateDate: string | null = cache.latest_date

    if (settings.mode === 'fixed' && settings.fixed_rate !== null) {
      rate = settings.fixed_rate
      rateDate = null
    } else if (settings.mode === 'daily') {
      const exitDate = resolveExitBeijingDate(t)
      const hit = lookupDailyRate(cache.rates, exitDate)
      if (hit) {
        rate = hit.rate
        rateDate = hit.rate_date
      } else if (latestRate !== null) {
        rate = latestRate
        rateDate = cache.latest_date
        if (hasResult) fallbackDateSet.add(exitDate)
      } else {
        rate = 0
      }
    }
    if (settings.mode === 'latest' && latestRate === null) rateDate = null
    const cny = usd === null ? null : round2(usd * rate)

    return {
      id: t.id,
      symbol: t.symbol,
      direction: t.direction,
      lots: Number(t.lots || 0),
      entry_time: t.entry_time,
      exit_time: t.exit_time,
      result: t.result,
      timeframe: t.timeframe,
      trade_type: t.trade_type,
      market_cycle: t.market_cycle,
      patterns: t.patterns,
      exit_type: t.exit_type,
      risk_reward_ratio: t.risk_reward_ratio,
      effective_rr: t.effective_rr,
      return_amount: cny,
      usd_amount: usd === null ? null : round2(usd),
      rate_used: rate,
      rate_date: rateDate
    }
  })

  const trades = allTrades
    .filter((t) => t.return_amount !== null)
    .map((t) => ({ ...t, return_amount: Number(t.return_amount), usd_amount: Number(t.usd_amount) }))

  if (settings.mode === 'daily' && fallbackDateSet.size > 0) {
    warnings.push(
      `有 ${fallbackDateSet.size} 个平仓日期未取到对应历史汇率，已暂用最新汇率折算（点「刷新汇率」可重试）。`
    )
  }
  if (settings.mode !== 'fixed' && latestRate === null && trades.length > 0) {
    warnings.push('当前未获取到可用汇率，人民币金额暂显示为 0，请点击「刷新汇率」或在设置中填写固定汇率。')
  }

  // 自然日分组与 RR 只算一次，CNY 与 USD 两套金额汇总共用同一批行与同一份非金额口径，保证主副币严格一一对应。
  const avgRrByDay = new Map<string, number | null>()
  for (const row of dailyAvgRrRows.results || []) {
    avgRrByDay.set(row.period, row.avg_rr === null || row.avg_rr === undefined ? null : Number(row.avg_rr))
  }
  const rowsByDay = new Map<string, typeof allTrades>()
  for (const t of allTrades) {
    const day = String(t.entry_time || '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    const list = rowsByDay.get(day)
    if (list) list.push(t)
    else rowsByDay.set(day, [t])
  }

  type ConvertedRow = (typeof allTrades)[number]
  const buildAmountAggregates = (pickAmount: (t: ConvertedRow) => number | null) => {
    const settledValues = allTrades.map(pickAmount).filter((v): v is number => v !== null)
    const money = summarizeMoney(settledValues)
    const overview = {
      total: Number(baseOverview?.total || 0),
      wins: Number(baseOverview?.wins || 0),
      losses: Number(baseOverview?.losses || 0),
      breakevens: Number(baseOverview?.breakevens || 0),
      avg_rr: baseOverview?.avg_rr === null || baseOverview?.avg_rr === undefined ? null : Number(baseOverview.avg_rr),
      total_lots: Number(baseOverview?.total_lots || 0),
      rr_count: Number(baseOverview?.rr_count || 0),
      total_return: money.total_return,
      expectancy: money.expectancy,
      gross_profit: money.gross_profit,
      gross_loss: money.gross_loss,
      best_trade: money.best_trade,
      worst_trade: money.worst_trade,
      avg_win: money.avg_win,
      avg_loss: money.avg_loss
    }

    const symbolCents = new Map<string, number>()
    for (const t of allTrades) {
      const amount = pickAmount(t)
      if (amount === null) continue
      symbolCents.set(t.symbol, (symbolCents.get(t.symbol) || 0) + Math.round(amount * 100))
    }
    const symbols = (baseSymbols.results || []).map((row) => {
      const item = row as Record<string, unknown>
      return {
        symbol: String(item.symbol || ''),
        trades: Number(item.trades || 0),
        wins: Number(item.wins || 0),
        total_return: (symbolCents.get(String(item.symbol || '')) || 0) / 100,
        avg_rr: item.avg_rr === null || item.avg_rr === undefined ? null : Number(item.avg_rr)
      }
    })

    const day_summaries: Record<
      string,
      {
        total: number
        wins: number
        losses: number
        breakevens: number
        total_return: number
        total_lots: number
        expectancy: number
        avg_win: number
        avg_loss: number
        best_trade: number
        worst_trade: number
        avg_rr: number | null
      }
    > = {}
    for (const [day, list] of rowsByDay) {
      const amounts = list.map(pickAmount).filter((v): v is number => v !== null)
      const m = summarizeMoney(amounts)
      const totalLots = Math.round(list.reduce((sum, t) => sum + Number(t.lots || 0), 0) * 100) / 100
      day_summaries[day] = {
        total: list.length,
        wins: list.filter((t) => t.result === '胜').length,
        losses: list.filter((t) => t.result === '败').length,
        breakevens: list.filter((t) => t.result === '平').length,
        total_return: m.total_return,
        total_lots: totalLots,
        expectancy: m.expectancy,
        avg_win: m.avg_win,
        avg_loss: m.avg_loss,
        best_trade: m.best_trade,
        worst_trade: m.worst_trade,
        avg_rr: avgRrByDay.get(day) ?? null
      }
    }

    const daily_series = Object.keys(day_summaries)
      .sort((a, b) => b.localeCompare(a))
      .map((day) => {
        const summary = day_summaries[day]
        return {
          period: day,
          trades: summary.total,
          wins: summary.wins,
          losses: summary.losses,
          total_return: summary.total_return
        }
      })

    return { overview, symbols, daily_series, day_summaries }
  }

  const cnyAggregates = buildAmountAggregates((t) => t.return_amount)
  const usdAggregates = buildAmountAggregates((t) => t.usd_amount)
  const { overview, symbols, daily_series, day_summaries } = cnyAggregates

  const day_trades = [...allTrades].sort((a, b) => {
    const left = String(a.entry_time || '')
    const right = String(b.entry_time || '')
    return left < right ? 1 : left > right ? -1 : b.id - a.id
  })

  // 汇率对账明细（设置页折叠展示）：按 entry_time 自然日归组，只统计已出结果交易，合计与收益曲线分毫不差。
  const reconcileMap = new Map<
    string,
    {
      date: string
      trade_count: number
      usd_cents: number
      cny_cents: number
      rates: Set<number>
      lastRate: number
      wins: number
      losses: number
    }
  >()
  for (const t of trades) {
    const day = String(t.entry_time).slice(0, 10)
    const item = reconcileMap.get(day) || {
      date: day,
      trade_count: 0,
      usd_cents: 0,
      cny_cents: 0,
      rates: new Set<number>(),
      lastRate: t.rate_used,
      wins: 0,
      losses: 0
    }
    item.trade_count += 1
    item.usd_cents += Math.round(t.usd_amount * 100)
    item.cny_cents += Math.round(t.return_amount * 100)
    item.rates.add(t.rate_used)
    item.lastRate = t.rate_used
    if (t.return_amount > 0) item.wins += 1
    else if (t.return_amount < 0) item.losses += 1
    reconcileMap.set(day, item)
  }
  const daily_reconcile = [...reconcileMap.values()]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((d) => {
      const usdNet = d.usd_cents / 100
      const cnyNet = d.cny_cents / 100
      const uniformRate = settings.mode === 'fixed' ? settings.fixed_rate : latestRate
      const isUniform = settings.mode !== 'daily' && uniformRate !== null
      return {
        date: d.date,
        trade_count: d.trade_count,
        usd_net: usdNet,
        cny_net: cnyNet,
        rate_avg: isUniform
          ? Number(uniformRate)
          : usdNet !== 0
            ? Math.round((cnyNet / usdNet) * 10000) / 10000
            : d.lastRate,
        mixed: !isUniform && d.rates.size > 1,
        wins: d.wins,
        losses: d.losses
      }
    })

  const sourceLabel =
    settings.mode === 'fixed'
      ? '手动固定汇率'
      : settings.mode === 'daily'
        ? '按平仓日历史汇率（USD/CNH 离岸日线收盘）'
        : cache.source === 'er_api'
          ? '最新参考汇率（公开备用源）'
          : '最新汇率（FX USD/CNH 离岸人民币）'

  const effectiveRate =
    settings.mode === 'fixed' && settings.fixed_rate !== null ? settings.fixed_rate : (latestRate ?? 0)

  return {
    settings,
    rate_info: {
      mode: settings.mode,
      effective_rate: effectiveRate,
      source: settings.mode === 'fixed' ? 'manual' : cache.source,
      source_label: sourceLabel,
      rate_date: settings.mode === 'fixed' ? null : cache.latest_date,
      fetched_at: cache.latest_fetched_at
        ? formatBeijingTimestamp(new Date(cache.latest_fetched_at).toISOString())
        : null,
      cached_days: Object.keys(cache.rates).length,
      warning: warnings.length ? warnings.join('；') : null
    },
    overview,
    symbols,
    daily_series,
    day_summaries,
    usd: usdAggregates,
    day_trades,
    trades,
    daily_reconcile
  }
}
