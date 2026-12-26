import { describe, expect, it } from 'vitest'
import { buildTvChartUrl, tvIntervalValue, tvSymbolFor } from '../frontend/src/lib/tv'

describe('TradingView jump link helpers', () => {
  it('maps symbols with OANDA default and official alternatives', () => {
    expect(tvSymbolFor('XAUUSD')).toBe('OANDA:XAUUSD')
    expect(tvSymbolFor('nas100')).toBe('OANDA:NAS100USD')
    expect(tvSymbolFor('US30')).toBe('OANDA:US30USD')
    expect(tvSymbolFor('EURUSD')).toBe('OANDA:EURUSD')
    expect(tvSymbolFor('XAUUSD', 'official')).toBe('TVC:GOLD')
    expect(tvSymbolFor('NAS100', 'official')).toBe('TVC:NDX')
    expect(tvSymbolFor('OANDA:GBPUSD')).toBe('OANDA:GBPUSD')
  })

  it('maps intervals to TV strings', () => {
    expect(tvIntervalValue('5min')).toBe('5')
    expect(tvIntervalValue('15min')).toBe('15')
    expect(tvIntervalValue('1h')).toBe('60')
    expect(tvIntervalValue('unknown')).toBe('5')
  })

  it('builds TV web chart URL with symbol, interval and date timestamp (no embedded iframe src)', () => {
    const url = buildTvChartUrl({ symbol: 'NAS100', interval: '5min', date: '2026-12-24', source: 'oanda' })
    const parsed = new URL(url)
    expect(parsed.origin + parsed.pathname).toBe('https://www.tradingview.com/chart/')
    expect(parsed.searchParams.get('symbol')).toBe('OANDA:NAS100USD')
    expect(parsed.searchParams.get('interval')).toBe('5')
    const ts = Number(parsed.searchParams.get('date'))
    expect(new Date(ts * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10)).toBe('2026-12-24')

    const withTime = new URL(
      buildTvChartUrl({ symbol: 'XAUUSD', interval: '5min', date: '2026-12-24', timeText: '2026-12-24 02:08' })
    )
    const ts2 = Number(withTime.searchParams.get('date'))
    expect(new Date(ts2 * 1000).toISOString()).toBe('2026-12-23T18:08:00.000Z')
  })
})

describe('market open timestamp for TradingView jump', () => {
  it('uses market open Beijing time by symbol and season in buildTvChartUrl when no timeText is given', async () => {
    const { marketOpenBeijing } = await import('../frontend/src/lib/tv')
    expect(marketOpenBeijing('XAUUSD', '2026-12-24')).toMatchObject({ time: '06:00', dateTimeText: '2026-12-24 06:00' })
    expect(marketOpenBeijing('XAUUSD', '2026-07-15').time).toBe('05:00')
    expect(marketOpenBeijing('NAS100', '2026-12-24').time).toBe('22:30')
    expect(marketOpenBeijing('NAS100', '2026-07-15').time).toBe('21:30')

    // 未传 timeText 时 date 时间戳应指向当天开盘（黄金 2026-12-24 06:00 北京 = 2026-12-23 22:00 UTC）
    const u = new URL(buildTvChartUrl({ symbol: 'XAUUSD', interval: '5min', date: '2026-12-24' }))
    const ts = Number(u.searchParams.get('date')) * 1000
    expect(new Date(ts).toISOString()).toBe('2026-12-23T22:00:00.000Z')

    // 指数 NAS100 2026-12-24 22:30 北京 = 2026-12-24 14:30 UTC
    const un = new URL(buildTvChartUrl({ symbol: 'NAS100', interval: '5min', date: '2026-12-24' }))
    expect(new Date(Number(un.searchParams.get('date')) * 1000).toISOString()).toBe('2026-12-24T14:30:00.000Z')
  })
})
