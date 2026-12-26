import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getCurrencyOverview, lookupDailyRate, saveCurrencySettings } from '../src/services/currency'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

function fxTimeseriesPayload(values: Array<{ date: string; close: number }>) {
  return {
    result: {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            values: values.map((v) => ({ datetime: v.date, close: String(v.close) }))
          })
        }
      ]
    }
  }
}

function mockFetchWithFx(values: Array<{ date: string; close: number }>, extra?: (url: string) => Promise<Response>) {
  const calls: string[] = []
  const fetchImpl = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push(url)
    if (url.includes('fx.312522.xyz') || url.includes('/mcp')) {
      return new Response(JSON.stringify(fxTimeseriesPayload(values)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    if (extra) return extra(url)
    throw new Error('unexpected external call: ' + url)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

async function insertSettledTrade(date: string, time: string, exitTime: string | null, usd: number, review = '') {
  await env.DB.prepare(
    'INSERT INTO trades (symbol,direction,entry_time,exit_time,lots,entry_price,exit_price,return_amount,result,review) VALUES (?,?,?,?,?,?,?,?,?,?)'
  )
    .bind('XAUUSD', '多', `${date} ${time}`, exitTime, 0.1, 3600, 3601, usd, usd >= 0 ? '胜' : '负', review || null)
    .run()
}

describe('currency service (USD -> CNY conversion & caching)', () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
    await env.DB.batch([env.DB.prepare('DELETE FROM trades'), env.DB.prepare('DELETE FROM app_config')])
  })

  it('lookupDailyRate rolls back to the nearest previous trading day over weekends/holidays', () => {
    const rates = { '2026-12-18': 7.05, '2026-12-21': 7.02 }
    // 12-20 周日向前回退到 12-18 周五
    expect(lookupDailyRate(rates, '2026-12-20')).toEqual({ rate: 7.05, rate_date: '2026-12-18' })
    expect(lookupDailyRate(rates, '2026-12-21')).toEqual({ rate: 7.02, rate_date: '2026-12-21' })
    expect(lookupDailyRate(rates, '2026-11-01')).toBeNull()
  })

  it('defaults to latest-rate conversion, scales amounts only and hits cache on subsequent reads', async () => {
    await insertSettledTrade('2026-12-24', '10:00:00', '2026-12-24 10:30:00', 100)
    await insertSettledTrade('2026-12-25', '11:00:00', '2026-12-25 11:20:00', -40)

    const { fetchImpl, calls } = mockFetchWithFx([{ date: '2026-12-25', close: 6.8 }])
    const first = await getCurrencyOverview({ ...(env as any), FX_MCP_AUTH: 'Basic test-auth' } as never, {
      fetchImpl,
      nowMs: Date.parse('2026-12-26T02:00:00Z')
    })
    expect(first.settings.mode).toBe('latest')
    expect(first.rate_info.effective_rate).toBe(6.8)
    expect(calls.length).toBe(1)

    expect(first.trades.map((t) => [t.return_amount, t.usd_amount, t.lots])).toEqual([
      [680, 100, 0.1],
      [-272, -40, 0.1]
    ])
    expect(first.daily_reconcile[0]).toMatchObject({ date: '2026-12-25', cny_net: -272, usd_net: -40 })

    // 30 分钟内再次读取：历史与最新均命中缓存，不再请求外部接口
    const second = await getCurrencyOverview({ ...(env as any), FX_MCP_AUTH: 'Basic test-auth' } as never, {
      fetchImpl: (async () => {
        throw new Error('should NOT call network on warm cache')
      }) as unknown as typeof fetch,
      nowMs: Date.parse('2026-12-26T02:10:00Z')
    })
    expect(second.rate_info.effective_rate).toBe(6.8)
    expect(second.trades[0].return_amount).toBe(680)
  })

  it('daily mode converts by exit Beijing date, uses cached history permanently and falls back to latest only for missing days', async () => {
    // MT5 墙钟冬令时 +6h：2026-12-18 16:00 平 = 北京 12-18 22:00（周五）；2026-12-20 20:00 平 = 北京 12-21 02:00（周一）
    // 另造一笔 12-20 10:00 平 = 北京 12-20 16:00（周日，无汇率日需回退到周五 12-18）
    await insertSettledTrade(
      '2026-12-18',
      '16:00:00',
      '2026-12-18 16:30:00',
      100,
      '原始墙钟 2026-12-18T16:00:00→2026-12-18T16:30:00'
    ) // 北京平仓 22:30 → 2026-12-18
    await insertSettledTrade(
      '2026-12-20',
      '10:00:00',
      '2026-12-20 10:00:00',
      50,
      '原始墙钟 2026-12-20T10:00:00→2026-12-20T10:00:00'
    ) // 北京平仓 16:00 → 周日 2026-12-20

    await saveCurrencySettings(env.DB, { mode: 'daily' })
    const { fetchImpl } = mockFetchWithFx([
      { date: '2026-12-21', close: 7.2 },
      { date: '2026-12-18', close: 7.05 } // 周五 7.05，周日 12-20 回退到 12-18
    ])
    const res = await getCurrencyOverview({ ...(env as any), FX_MCP_AUTH: 'Basic test-auth' } as never, {
      fetchImpl,
      nowMs: Date.parse('2026-12-26T02:00:00Z')
    })
    expect(res.settings.mode).toBe('daily')
    const byUsd = Object.fromEntries(res.trades.map((t) => [t.usd_amount, t]))
    expect(byUsd[100].return_amount).toBe(705)
    expect(byUsd[100].rate_date).toBe('2026-12-18')
    expect(byUsd[50].return_amount).toBe(352.5)
    expect(byUsd[50].rate_date).toBe('2026-12-18')
    expect(res.rate_info.warning).toBeNull()

    // 再次读取（不 refresh）：历史汇率全部命中缓存，绝不调外部接口
    const again = await getCurrencyOverview({ ...(env as any), FX_MCP_AUTH: 'Basic test-auth' } as never, {
      fetchImpl: (async () => {
        throw new Error('network should not be called')
      }) as unknown as typeof fetch,
      nowMs: Date.parse('2026-12-26T02:05:00Z')
    })
    expect(again.trades.map((t) => t.return_amount)).toEqual([705, 352.5])
  })

  it('fixed mode converts by user rate with zero external calls and persists settings', async () => {
    await insertSettledTrade('2026-12-24', '10:00:00', '2026-12-24 10:30:00', 10)
    await saveCurrencySettings(env.DB, { mode: 'fixed', fixed_rate: 7.25 })
    const spy = vi.fn(async () => {
      throw new Error('no network allowed in fixed mode')
    })
    const res = await getCurrencyOverview({ ...(env as any), FX_MCP_AUTH: 'Basic test-auth' } as never, {
      fetchImpl: spy as unknown as typeof fetch
    })
    expect(spy).not.toHaveBeenCalled()
    expect(res.settings.mode).toBe('fixed')
    expect(res.settings.fixed_rate).toBe(7.25)
    expect(res.trades[0].return_amount).toBe(72.5)
    expect(res.rate_info.source).toBe('manual')

    // 未提供 fixed_rate 直接开启 fixed 模式时拒绝保存
    await expect(saveCurrencySettings(env.DB, { mode: 'fixed', fixed_rate: null })).rejects.toThrow()
  })

  it('falls back to er-api latest reference rate when FX MCP fails, and requires auth via HTTP', async () => {
    await insertSettledTrade('2026-12-24', '10:00:00', '2026-12-24 10:30:00', 100)
    const fetchImpl = (async (input: any) => {
      const url = String(typeof input === 'string' ? input : input?.url)
      if (url.includes('er-api.com')) {
        return new Response(JSON.stringify({ result: 'success', rates: { CNY: 6.66 } }), { status: 200 })
      }
      throw new Error('FX down')
    }) as unknown as typeof fetch
    const res = await getCurrencyOverview({ ...(env as any), FX_MCP_AUTH: 'Basic test-auth' } as never, {
      fetchImpl,
      nowMs: Date.parse('2026-12-26T02:00:00Z')
    })
    expect(res.rate_info.source).toBe('er_api')
    expect(res.rate_info.effective_rate).toBe(6.66)
    expect(res.trades[0].return_amount).toBe(666)

    // 私有接口未登录必须 401
    const unauth = await SELF.fetch('https://example.com/api/currency/overview')
    expect(unauth.status).toBe(401)
  })

  it('HTTP settings PUT/GET persists mode and rate with validation', async () => {
    const setup = await SELF.fetch('https://example.com/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'strong-passphrase', setup_token: 'test-setup-token' })
    })
    const cookie = setup.headers.get('set-cookie')?.split(';')[0] || ''
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    const bad = await SELF.fetch('https://example.com/api/currency/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ mode: 'fixed', fixed_rate: 0.5 })
    })
    expect(bad.status).toBe(400)

    const ok = await SELF.fetch('https://example.com/api/currency/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ mode: 'latest' })
    })
    expect(ok.status).toBe(200)
    const get = await SELF.fetch('https://example.com/api/currency/settings', { headers })
    expect((await get.json<any>()).settings.mode).toBe('latest')

    const cny = await SELF.fetch('https://example.com/api/currency/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ display_currency: 'CNY' })
    })
    expect(cny.status).toBe(200)
    const saved = (await cny.json<any>()).settings
    expect(saved.display_currency).toBe('CNY')
    expect(saved.mode).toBe('latest')

    const badCurrency = await SELF.fetch('https://example.com/api/currency/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ display_currency: 'EUR' })
    })
    expect(badCurrency.status).toBe(400)

    const dualOn = await SELF.fetch('https://example.com/api/currency/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ dual_currency_enabled: true })
    })
    expect(dualOn.status).toBe(200)
    const dualSaved = (await dualOn.json<any>()).settings
    expect(dualSaved.dual_currency_enabled).toBe(true)
    expect(dualSaved.display_currency).toBe('CNY')

    const dualBad = await SELF.fetch('https://example.com/api/currency/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ dual_currency_enabled: 'yes' })
    })
    expect(dualBad.status).toBe(400)
  })

  it('produces original-dashboard-compatible CNY overview, symbols, daily series and day summaries', async () => {
    const { fetchImpl } = mockFetchWithFx([{ date: '2026-12-26', close: 7 }])
    await saveCurrencySettings(env.DB, { display_currency: 'CNY', mode: 'latest' })
    await insertSettledTrade('2026-12-24', '10:00:00', '2026-12-24 10:30:00', 100)
    await insertSettledTrade('2026-12-24', '11:00:00', '2026-12-24 11:20:00', -40)
    await insertSettledTrade('2026-12-25', '09:00:00', '2026-12-25 09:20:00', 60)
    // 未出结果交易：计入原看板笔数与日历笔数，但不计入金额均值、不进收益曲线。
    await env.DB.prepare(
      "INSERT INTO trades (symbol,direction,entry_time,lots,entry_price,return_amount,result) VALUES ('XAUUSD','多','2026-12-25 12:00:00',0.2,3600,NULL,NULL)"
    ).run()

    const res = await getCurrencyOverview({ ...(env as any), FX_MCP_AUTH: 'Basic test-auth' } as never, {
      fetchImpl,
      nowMs: Date.parse('2026-12-26T02:00:00Z')
    })

    expect(res.settings.display_currency).toBe('CNY')
    expect(res.overview).toMatchObject({
      total: 4,
      total_return: 840, // (100 - 40 + 60) * 7
      expectancy: 280, // 3 笔已出结果交易均值
      gross_profit: 1120,
      gross_loss: 280,
      best_trade: 700,
      worst_trade: -280,
      total_lots: 0.5
    })
    expect(res.trades).toHaveLength(3)
    expect(res.symbols).toHaveLength(1)
    expect(res.symbols[0]).toMatchObject({ symbol: 'XAUUSD', trades: 4, total_return: 840 })
    expect(res.daily_series.map((d) => [d.period, d.trades, d.total_return])).toEqual([
      ['2026-12-25', 2, 420],
      ['2026-12-24', 2, 420]
    ])
    expect(res.day_summaries['2026-12-25']).toMatchObject({
      total: 2,
      wins: 1,
      total_return: 420,
      expectancy: 420,
      total_lots: 0.3
    })
    // 同批数据同时返回原始 USD 汇总，与 CNY 逐日严格对应
    expect(res.usd.overview.total_return).toBe(120)
    expect(res.usd.day_summaries['2026-12-25']).toMatchObject({ total: 2, total_return: 60, expectancy: 60 })
    expect(res.usd.daily_series.map((d) => [d.period, d.total_return])).toEqual([
      ['2026-12-25', 60],
      ['2026-12-24', 60]
    ])
    expect(res.day_trades).toHaveLength(4)
    expect(res.day_trades[0].return_amount).toBeNull() // 12-25 12:00 未出结果单排在最新
    expect(res.day_trades.some((t) => t.return_amount !== null)).toBe(true)
  })
})

import {
  buildReconcileCalendarCells,
  computeCurrencyKpis,
  computeCnySymbolRows,
  currencyRateSummaryLabel,
  formatCny,
  formatDashboardCalendarAmount,
  formatDualCurrencyRef,
  formatReconcileCnyCompact,
  formatReconcileCnyPlain,
  formatSignedSymbol,
  formatSymbolCompact,
  shiftReconcileMonth,
  summarizeReconcileMonth
} from '../frontend/src/lib/currency'

describe('currency frontend pure helpers', () => {
  it('computeCurrencyKpis keeps winRate/profitFactor/lots unchanged under uniform rate and computes CNY vs USD', () => {
    const usdList = [
      {
        id: 1,
        symbol: 'XAUUSD',
        direction: '多',
        lots: 0.1,
        entry_time: '2026-12-24 09:00',
        return_amount: 700,
        usd_amount: 100,
        rate_used: 7,
        rate_date: null,
        result: '胜'
      },
      {
        id: 2,
        symbol: 'XAUUSD',
        direction: '空',
        lots: 0.2,
        entry_time: '2026-12-24 10:00',
        return_amount: -350,
        usd_amount: -50,
        rate_used: 7,
        rate_date: null,
        result: '负'
      },
      {
        id: 3,
        symbol: 'NAS100',
        direction: '多',
        lots: 0.3,
        entry_time: '2026-12-24 11:00',
        return_amount: 140,
        usd_amount: 20,
        rate_used: 7,
        rate_date: null,
        result: '胜'
      }
    ]
    const kpis = computeCurrencyKpis(usdList)
    expect(kpis.netUsd).toBe(70)
    expect(kpis.netCny).toBe(490)
    expect(kpis.winRate).toBeCloseTo(66.67, 1)
    expect(kpis.profitFactor).toBe(2.4) // (100+20)/50 = 2.4，与 USD 利润因子一致
    expect(kpis.totalLots).toBe(0.6) // 手数不换算
    expect(formatCny(kpis.netCny)).toBe('+¥490.00')
    expect(formatCny(-272)).toBe('-¥272.00')

    const rows = computeCnySymbolRows(usdList, 8)
    expect(rows[0].symbol).toBe('XAUUSD')
    expect(rows[0].netCny).toBe(350) // (100 - 50) * 7
    expect(rows[0].netUsd).toBe(50)
  })

  it('currencyRateSummaryLabel describes uniform, historical and fixed FX basis for CNY posters', () => {
    const base = {
      source: 'fx_mcp',
      source_label: '最新汇率',
      rate_date: '2026-12-26',
      fetched_at: null,
      cached_days: 30,
      warning: null
    }
    expect(currencyRateSummaryLabel({ ...base, mode: 'latest', effective_rate: 6.68467 })).toBe(
      '参考汇率 1 USD ≈ 6.6847 CNY'
    )
    expect(currencyRateSummaryLabel({ ...base, mode: 'daily', effective_rate: 6.7 })).toBe(
      '汇率口径：按平仓日历史汇率折算'
    )
    expect(currencyRateSummaryLabel({ ...base, mode: 'fixed', effective_rate: 7.5 })).toBe(
      '固定汇率 1 USD = 7.5000 CNY'
    )
  })

  it('formatDashboardCalendarAmount keeps <=7 char decimals and compacts longer values to fit calendar cards', () => {
    expect(formatDashboardCalendarAmount(444.56)).toBe('+444.56')
    expect(formatDashboardCalendarAmount(-122.09)).toBe('-122.09')
    expect(formatDashboardCalendarAmount(2.5)).toBe('+2.50')
    expect(formatDashboardCalendarAmount(1200.5)).toBe('+1201')
    expect(formatDashboardCalendarAmount(-1200.6)).toBe('-1201')
    expect(formatDashboardCalendarAmount(123456)).toBe('+123k')
  })

  it('builds Monday-first reconcile calendar cells and month summary with weighted rate', () => {
    const rows = [
      {
        date: '2026-12-24',
        trade_count: 26,
        usd_net: 66.5,
        cny_net: 444.56,
        rate_avg: 6.6847,
        mixed: false,
        wins: 13,
        losses: 13
      },
      {
        date: '2026-12-25',
        trade_count: 10,
        usd_net: -20,
        cny_net: -133.69,
        rate_avg: 6.6845,
        mixed: true,
        wins: 4,
        losses: 6
      }
    ]
    expect(shiftReconcileMonth('2026-01', -1)).toBe('2025-12')
    expect(shiftReconcileMonth('2026-12', 1)).toBe('2027-01')
    expect(formatReconcileCnyPlain(-272)).toBe('-¥272.00')
    expect(formatReconcileCnyCompact(444.56)).toBe('+¥445')
    expect(formatReconcileCnyCompact(12000)).toBe('+¥1.2万')

    const cells = buildReconcileCalendarCells('2026-12', rows, '2026-12-26')
    expect(cells.length % 7).toBe(0)
    // 2026-12-01 是周二，周一起始首格为 11-30（非本月 muted 占位）
    expect(cells[0]).toMatchObject({ key: '2026-11-30', day: 30, inMonth: false })
    expect(cells[0].item).toBeUndefined()
    const c24 = cells.find((c) => c.key === '2026-12-24')!
    expect(c24).toMatchObject({
      day: 24,
      inMonth: true,
      cnyFull: '+¥444.56',
      cnyCompact: '+¥445',
      usdLine: 'USD +66.50',
      usdCompact: '+$67',
      rateText: '6.6847'
    })
    expect(c24.tooltip).toBe('2026-12-24 · 26 笔 · USD +66.50 · CNY +¥444.56')
    expect(c24.tooltip).not.toContain('汇率')
    expect(formatSymbolCompact(-18.26, '$')).toBe('-$18')
    expect(formatSignedSymbol(-18.26, '$')).toBe('-$18.26')
    expect(formatDualCurrencyRef(3083.69, 'CNY')).toBe('≈ +¥3,083.69')
    expect(formatDualCurrencyRef(461.31, 'USD')).toBe('≈ +$461.31')
    expect(cells.find((c) => c.key === '2026-12-26')?.isToday).toBe(true)

    const summary = summarizeReconcileMonth('2026-12', rows)
    expect(summary).toMatchObject({ days: 2, trades: 36, usdNet: 46.5, cnyNet: 310.87 })
    expect(summary.avgRate).toBe(Math.round((310.87 / 46.5) * 10000) / 10000)
  })
})
