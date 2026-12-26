import { describe, expect, it } from 'vitest'
import {
  POSTER_THEMES,
  buildSmoothPath,
  calendarMonthsLabel,
  defaultPosterTitle,
  monthSpanBounds,
  nextMonthKeyOf,
  resolveCalendarMonths,
  calendarCellPalette,
  computeCalendarSummary,
  computeEquitySummary,
  computeSymbolRows,
  contrastRatio,
  mixHex,
  posterYScale
} from '../frontend/src/lib/poster'
import type { EquityTrade } from '../frontend/src/lib/equity'

describe('poster export palette & pure helpers', () => {
  it('produces opaque hex backgrounds and readable text contrast for every intensity and theme', () => {
    const samples = [null, 0, 0.01, 0.5, 2, 5, 15, 30, 50, 70, 85, 95, 100, -0.5, -2, -15, -45, -80, -95, -100]
    for (const theme of ['light', 'dark'] as const) {
      for (const value of samples) {
        const cell = calendarCellPalette(value, 100, theme)
        expect(cell.bg).toMatch(/^#[0-9a-f]{6}$/)
        expect(cell.value).toMatch(/^#[0-9a-f]{6}$/)
        expect(contrastRatio(cell.bg, cell.value)).toBeGreaterThanOrEqual(4.2)
      }
    }
    // 最高强度格在深色主题也应为亮底深字或深底白字之一，不会出现浅字压亮底。
    const top = calendarCellPalette(100, 100, 'dark')
    expect(contrastRatio(top.bg, top.sub)).toBeGreaterThanOrEqual(4.2)
  })

  it('mixes hex colors deterministically', () => {
    expect(mixHex('#000000', '#ffffff', 0)).toBe('#000000')
    expect(mixHex('#000000', '#ffffff', 1)).toBe('#ffffff')
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080')
    expect(POSTER_THEMES.light.pageBg).not.toBe(POSTER_THEMES.dark.pageBg)
  })

  it('builds smooth paths without NaN or overshoot-blowing control artifacts and dedupes identical x', () => {
    expect(buildSmoothPath([])).toBe('')
    expect(buildSmoothPath([[10, 20]])).toBe('M10,20')
    expect(
      buildSmoothPath([
        [0, 0],
        [0, 10],
        [100, 50]
      ])
    ).toBe('M0,0L100,50')
    expect(
      buildSmoothPath([
        [0, 0],
        [50, 10],
        [100, 50]
      ])
    ).toContain('C')
    const path = buildSmoothPath([
      [0, 300],
      [50, 200],
      [100, 250],
      [150, 40]
    ])
    expect(path.startsWith('M0,300')).toBe(true)
    expect(path).not.toContain('NaN')
    expect(path.endsWith('150,40')).toBe(true)
    expect((path.match(/C/g) || []).length).toBe(3)
  })

  it('keeps equity y-scale non-negative when curve never drops below zero', () => {
    const scale = posterYScale([0, 120, 480, 1300, 2600], 5)
    expect(scale.min).toBe(0)
    expect(scale.ticks[0]).toBe(0)
    expect(scale.max).toBeGreaterThanOrEqual(2600)
    expect(scale.ticks.length).toBeLessThanOrEqual(10)
    const neg = posterYScale([-300, -50, 200], 5)
    expect(neg.min).toBeLessThanOrEqual(-300)
    expect(neg.ticks.some((t) => t === 0)).toBe(true)
  })

  it('computes month summary and equity summary with correct scope and stats', () => {
    const series = [
      { period: '2026-12-01', trades: 4, wins: 3, losses: 1, total_return: 40 },
      { period: '2026-12-02', trades: 2, wins: 0, losses: 2, total_return: -20 },
      { period: '2026-12-03', trades: 5, wins: 4, losses: 1, total_return: 30 }
    ]
    const m = computeCalendarSummary(series)
    expect(m.net).toBe(50)
    expect(m.tradedDays).toBe(3)
    expect(m.winDays).toBe(2)
    expect(m.lossDays).toBe(1)
    expect(m.dayWinRate).toBeCloseTo(66.666, 2)
    expect(m.bestDay?.date).toBe('2026-12-01')
    expect(m.worstDay?.date).toBe('2026-12-02')
    expect(m.maxAbs).toBe(40)

    const trades: EquityTrade[] = [
      {
        id: 1,
        symbol: 'XAUUSD',
        direction: '多',
        lots: 0.1,
        entry_time: '2026-12-01 10:00',
        return_amount: 50,
        result: '胜'
      },
      {
        id: 2,
        symbol: 'XAUUSD',
        direction: '空',
        lots: 0.2,
        entry_time: '2026-12-02 10:00',
        return_amount: -20,
        result: '败'
      },
      {
        id: 3,
        symbol: 'NAS100',
        direction: '多',
        lots: 0.1,
        entry_time: '2026-11-01 10:00',
        return_amount: 999,
        result: '胜'
      }
    ]
    const summary = computeEquitySummary(trades, 'all', 'trade', new Date('2026-12-26T00:00:00'))
    expect(summary.count).toBe(3)
    expect(summary.net).toBeCloseTo(1029, 2)
    const scoped30 = computeEquitySummary(trades, '30d', 'day', new Date('2026-12-26T12:00:00'))
    expect(scoped30.count).toBe(2)
    expect(scoped30.net).toBeCloseTo(30, 2)

    const rows = computeSymbolRows(trades, 1)
    expect(rows).toHaveLength(1)
    expect(rows[0].symbol).toBe('NAS100')
  })
})

describe('multi-month calendar selection helpers', () => {
  it('dedupes, validates and sorts calendar months with fallback to single month', () => {
    expect(resolveCalendarMonths({ calendarMonths: ['2026-12', 'bad', '2026-10', '2026-12'] })).toEqual([
      '2026-10',
      '2026-12'
    ])
    expect(resolveCalendarMonths({ month: '2026-11', calendarMonths: [] })).toEqual(['2026-11'])
    expect(nextMonthKeyOf('2026-12')).toBe('2027-01')
    expect(nextMonthKeyOf('2026-02')).toBe('2026-03')
  })

  it('groups contiguous months into spans and keeps non-contiguous months separate', () => {
    expect(monthSpanBounds(['2026-12', '2026-10', '2026-11', '2026-05'])).toEqual([
      { from: '2026-05-01', to: '2026-06-01', limit: 31 },
      { from: '2026-10-01', to: '2027-01-01', limit: 92 }
    ])
    // 跨年连续：2025年12月 + 2026年1月 合并成一段，天数 62
    const cross = monthSpanBounds(['2025-12', '2026-01'])
    expect(cross).toEqual([{ from: '2025-12-01', to: '2026-02-01', limit: 62 }])
  })

  it('formats multi-month labels and calendar default titles cleanly', () => {
    expect(calendarMonthsLabel(['2026-12'])).toBe('2026年12月')
    expect(calendarMonthsLabel(['2026-12', '2026-10', '2026-11'])).toBe('2026年10、11、12月')
    expect(calendarMonthsLabel(['2025-12', '2026-01'])).toBe('2025年12月、2026年1月')
    expect(calendarMonthsLabel(['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07'])).toBe(
      '2026年1–7月（共7个月）'
    )
    expect(defaultPosterTitle('calendar', ['calendar'], calendarMonthsLabel(['2026-10', '2026-11']), 2)).toBe(
      '2026年10、11月 盈亏日历'
    )
  })
})
