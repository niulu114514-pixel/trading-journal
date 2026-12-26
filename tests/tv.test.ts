import { describe, expect, it } from 'vitest'
import {
  TV_WIDGET_FALLBACK_HOST,
  TV_WIDGET_PRIMARY_HOST,
  buildTvChartUrl,
  buildTvWidgetIframeSrc,
  tvIntervalValue,
  tvSymbolFor
} from '../frontend/src/lib/tv'

describe('TradingView helpers', () => {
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

  it('builds official widget iframe src with encoded hash JSON (skipping locale in hash)', () => {
    const src = buildTvWidgetIframeSrc({ symbol: 'XAUUSD', interval: '5min', source: 'oanda' })
    const url = new URL(src)
    expect(url.origin + url.pathname).toBe(`${TV_WIDGET_PRIMARY_HOST}/embed-widget/advanced-chart/`)
    expect(url.searchParams.get('locale')).toBe('zh_CN')
    expect(url.hash.startsWith('#')).toBe(true)
    const settings = JSON.parse(decodeURIComponent(url.hash.slice(1)))
    expect(settings.symbol).toBe('OANDA:XAUUSD')
    expect(settings.interval).toBe('5')
    expect(settings.timezone).toBe('Asia/Shanghai')
    expect(settings.autosize).toBe(true)
    expect(settings.locale).toBeUndefined()

    const fb = buildTvWidgetIframeSrc({ symbol: 'NAS100', interval: '15min', host: TV_WIDGET_FALLBACK_HOST })
    expect(fb.startsWith(`${TV_WIDGET_FALLBACK_HOST}/embed-widget/advanced-chart/`)).toBe(true)
  })

  it('builds TV web chart URL with symbol, interval and date timestamp', () => {
    const url = buildTvChartUrl({ symbol: 'NAS100', interval: '5min', date: '2026-12-24', source: 'oanda' })
    const parsed = new URL(url)
    expect(parsed.origin + parsed.pathname).toBe('https://www.tradingview.com/chart/')
    expect(parsed.searchParams.get('symbol')).toBe('OANDA:NAS100USD')
    expect(parsed.searchParams.get('interval')).toBe('5')
    const ts = Number(parsed.searchParams.get('date'))
    expect(ts).toBeGreaterThan(0)
    // 时间戳应当落在 2026-12-24 当天（北京时间）
    expect(new Date(ts * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10)).toBe('2026-12-24')

    const withTime = new URL(
      buildTvChartUrl({ symbol: 'XAUUSD', interval: '5min', date: '2026-12-24', timeText: '2026-12-24 02:08' })
    )
    const ts2 = Number(withTime.searchParams.get('date'))
    expect(new Date(ts2 * 1000).toISOString()).toBe('2026-12-23T18:08:00.000Z')
  })
})
