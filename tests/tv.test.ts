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
