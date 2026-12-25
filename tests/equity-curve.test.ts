import { describe, expect, it } from 'vitest'
import {
  buildEquityPoints,
  computeDrawdownStats,
  computeLosingStreak,
  filterTradesInRange,
  formatAxis,
  formatSigned,
  indexTicks,
  journalTimeMillis,
  niceTicks,
  rangeStartDate,
  timeTicks,
  type EquityTrade
} from '../frontend/src/lib/equity'

let nextId = 1

/** 顺序传入 `[开仓时间, 盈亏]`，生成与 /api/stats/equity 返回形状一致的交易。 */
function trades(...rows: Array<[string, number | null]>): EquityTrade[] {
  return rows.map(([entry_time, return_amount]) => ({
    id: nextId++,
    symbol: 'XAUUSD',
    direction: '多',
    lots: 0.1,
    entry_time,
    return_amount,
    result: return_amount === null ? null : return_amount > 0 ? '胜' : return_amount < 0 ? '败' : '平'
  }))
}

describe('equity curve data', () => {
  it('parses journal time text without relying on the runtime time zone', () => {
    expect(journalTimeMillis('2026-01-05 10:30')).toBe(Date.UTC(2026, 0, 5, 10, 30))
    expect(journalTimeMillis('2026-01-05')).toBe(Date.UTC(2026, 0, 5))
    expect(journalTimeMillis('2026-01-05T10:30:00')).toBe(Date.UTC(2026, 0, 5, 10, 30))
    expect(journalTimeMillis('')).toBeNaN()
    expect(journalTimeMillis('not a time')).toBeNaN()
  })

  it('accumulates closed trades chronologically and keeps amounts to cents', () => {
    const source = [
      ...trades(['2026-01-07 09:00', 30], ['2026-01-07 15:00', -10]),
      // 还没有结果、金额或时间无法识别的交易都不参与累计。
      ...trades(['2026-01-02 09:00', null], ['不知道哪天', 500]),
      ...trades(['2026-01-02 11:00', 0.1], ['2026-01-03 08:00', 0.2])
    ]
    const points = buildEquityPoints(source, 'day')
    // 乱序输入按时间排好；0.1 + 0.2 不会带出浮点噪音，逐笔累计到 0.3 + 30 − 10 = 20.3。
    expect(points.map((point) => point.date)).toEqual(['2026-01-02', '2026-01-03', '2026-01-07'])
    expect(points.map((point) => point.value)).toEqual([0.1, 0.3, 20.3])
    expect(points.map((point) => point.change)).toEqual([0.1, 0.2, 20])
    expect(points.map((point) => point.trades)).toEqual([1, 1, 2])
    expect(points[2]).toMatchObject({ trades: 2, wins: 1, losses: 1, drawdown: 0 })

    const byTrade = buildEquityPoints(source, 'trade')
    expect(byTrade).toHaveLength(4)
    expect(byTrade.map((point) => point.value)).toEqual([0.1, 0.3, 30.3, 20.3])
    expect(byTrade[3].trade?.entry_time).toBe('2026-01-07 15:00')
    // 逐笔模式下胜负按金额符号算，不相信可能填错的 result 字段。
    expect(byTrade[3]).toMatchObject({ trades: 1, wins: 0, losses: 1, drawdown: -10 })
  })

  it('measures the largest drawdown and the longest time under water separately', () => {
    const points = buildEquityPoints(
      trades(
        ['2026-01-05 10:00', 100],
        ['2026-01-06 10:00', 50],
        ['2026-01-07 10:00', -120],
        ['2026-01-08 10:00', -60],
        ['2026-01-10 10:00', 40],
        ['2026-01-12 10:00', 200],
        ['2026-01-15 10:00', -50],
        ['2026-01-16 10:00', -50],
        ['2026-01-20 10:00', 40]
      ),
      'day'
    )
    expect(points.map((point) => point.value)).toEqual([100, 150, 30, -30, 10, 210, 160, 110, 150])
    expect(points.map((point) => point.drawdown)).toEqual([0, 0, -120, -180, -140, 0, -50, -100, -60])

    const stats = computeDrawdownStats(points)
    // 第一段从 150 跌到 -30，幅度 180，01-12 创新高修复，历时 6 天。
    expect(stats).toMatchObject({ maxAmount: 180, maxPeak: 150, peakDate: '2026-01-06', troughDate: '2026-01-08' })
    // 第二段幅度只有 100，但到最后一笔仍未修复，是历时最长的一段（8 天，3 个交易日）。
    expect(stats).toMatchObject({
      longestDays: 8,
      longestPoints: 3,
      longestRecovered: false,
      longestStartDate: '2026-01-12'
    })
  })

  it('still tells drawdowns apart when they happen within a single day', () => {
    // 全部发生在同一天：按笔看，高点之后连续 4 笔没有创新高，天数是 0，只能用笔数体现。
    const points = buildEquityPoints(
      trades(
        ['2026-01-05 09:00', 50],
        ['2026-01-05 10:00', -20],
        ['2026-01-05 11:00', -30],
        ['2026-01-05 13:00', 10],
        ['2026-01-05 15:00', 80],
        ['2026-01-05 16:00', -5],
        ['2026-01-05 17:00', 5]
      ),
      'trade'
    )
    const stats = computeDrawdownStats(points)
    expect(stats).toMatchObject({
      maxAmount: 50,
      maxPeak: 50,
      longestDays: 0,
      longestPoints: 4,
      longestRecovered: true,
      longestStartDate: '2026-01-05'
    })
  })

  it('treats a loss on the very first trade as a drawdown from the zero starting point', () => {
    const points = buildEquityPoints(
      trades(['2026-01-05 10:00', -40], ['2026-01-06 10:00', -10], ['2026-01-07 10:00', 80], ['2026-01-20 10:00', 5]),
      'day'
    )
    expect(points.map((point) => point.drawdown)).toEqual([-40, -50, 0, 0])
    const stats = computeDrawdownStats(points)
    // 高点就是起点 0：报出回撤金额，并说明是从 0 跌下来的。
    expect(stats).toMatchObject({
      maxAmount: 50,
      maxPeak: 0,
      peakDate: '2026-01-05',
      troughDate: '2026-01-06',
      longestDays: 2,
      longestPoints: 3,
      longestRecovered: true
    })
    // 一直盈利时没有回撤，也没有水下期。
    expect(
      computeDrawdownStats(buildEquityPoints(trades(['2026-01-05 10:00', 10], ['2026-01-06 10:00', 20]), 'day'))
    ).toMatchObject({ maxAmount: 0, maxPeak: 0, longestDays: 0, longestRecovered: true })
    expect(computeDrawdownStats([])).toMatchObject({ maxAmount: 0, longestDays: 0, peakDate: null })
  })

  it('counts the longest losing streak in trades or in days', () => {
    const points = buildEquityPoints(
      trades(
        ['2026-01-05 10:00', 100],
        ['2026-01-07 10:00', -120],
        ['2026-01-08 10:00', -60],
        ['2026-01-10 10:00', 0],
        ['2026-01-15 10:00', -50],
        ['2026-01-16 10:00', -50]
      ),
      'day'
    )
    // 两段都是连亏 2 天，并列时保留先出现的一段。
    expect(computeLosingStreak(points)).toEqual({ count: 2, amount: -180, endDate: '2026-01-08' })

    const byTrade = buildEquityPoints(
      trades(['2026-01-05 10:00', -1], ['2026-01-05 11:00', -2], ['2026-01-05 12:00', -3], ['2026-01-06 10:00', 10]),
      'trade'
    )
    expect(computeLosingStreak(byTrade)).toEqual({ count: 3, amount: -6, endDate: '2026-01-05' })
    // 保本的一天会打断连亏，因为它不是亏损。
    const flat = buildEquityPoints(
      trades(['2026-01-05 10:00', -1], ['2026-01-06 10:00', 0], ['2026-01-07 10:00', -1]),
      'day'
    )
    expect(computeLosingStreak(flat)).toMatchObject({ count: 1, amount: -1 })
  })

  it('narrows the trades to the selected range using calendar days', () => {
    const now = new Date(2026, 11, 11)
    expect(rangeStartDate('all', now)).toBeNull()
    expect(rangeStartDate('ytd', now)).toBe('2026-01-01')
    expect(rangeStartDate('30d', now)).toBe('2026-11-12')
    expect(rangeStartDate('90d', now)).toBe('2026-09-13')

    const source = trades(
      ['2026-01-05 10:00', 1],
      ['2026-09-12 23:59', 2],
      ['2026-09-13 00:01', 3],
      ['2026-11-11 23:59', 4],
      ['2026-11-12 00:01', 5]
    )
    expect(filterTradesInRange(source, 'all', now)).toHaveLength(5)
    expect(filterTradesInRange(source, 'ytd', now)).toHaveLength(5)
    // 起点当天算在内。
    expect(filterTradesInRange(source, '90d', now).map((trade) => trade.return_amount)).toEqual([3, 4, 5])
    expect(filterTradesInRange(source, '30d', now).map((trade) => trade.return_amount)).toEqual([5])
  })
})

describe('equity curve scales', () => {
  it('picks round tick steps and extends the domain to cover them', () => {
    expect(niceTicks(-180, 210, 5)).toEqual({ min: -200, max: 300, ticks: [-200, -100, 0, 100, 200, 300] })
    expect(niceTicks(0, 0.75, 5).ticks).toEqual([0, 0.2, 0.4, 0.6, 0.8])
    expect(niceTicks(0, 1, 5).ticks).toEqual([0, 0.25, 0.5, 0.75, 1])
    // 没有波动时给出一个最小的可见范围，而不是让 0 除以 0。
    expect(niceTicks(0, 0, 5).ticks).toEqual([-1, -0.5, 0, 0.5, 1])
    expect(niceTicks(5, 5, 5).ticks).toEqual([0, 2.5, 5, 7.5, 10])
  })

  it('places time ticks on calendar boundaries that match the span', () => {
    const day = 86400000
    const at = (text: string) => journalTimeMillis(text)
    // 半个月：按周标。
    expect(timeTicks(at('2026-01-05'), at('2026-01-20'), 300).map((tick) => tick.label)).toEqual([
      '01-05',
      '01-12',
      '01-19'
    ])
    // 跨年：按月标并带上年份。
    expect(timeTicks(at('2025-11-20'), at('2026-02-10'), 300).map((tick) => tick.label)).toEqual([
      '2025-12',
      '2026-01',
      '2026-02'
    ])
    // 起点在月中时，本月 1 日早于起点，第一个刻度应顺延到下个月。
    expect(timeTicks(at('2026-03-15'), at('2026-08-20'), 500).map((tick) => tick.label)).toEqual([
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
      '2026-08'
    ])
    // 手机宽度下约四个半月的跨度仍按月标，不会因为差几个像素退化成一个刻度。
    expect(timeTicks(at('2026-09-01'), at('2026-12-25'), 288).map((tick) => tick.label)).toEqual([
      '2026-09',
      '2026-10',
      '2026-11',
      '2026-12'
    ])
    // 同样半年：画布够宽就改标到日，放不下才退到月、再到季度。
    const wide = timeTicks(at('2026-03-15'), at('2026-08-20'), 986)
    expect(wide.length).toBeGreaterThan(5)
    expect(wide.every((tick) => /^\d{2}-\d{2}$/.test(tick.label))).toBe(true)
    expect(timeTicks(at('2026-03-15'), at('2026-08-20'), 300).map((tick) => tick.label)).toEqual(['2026-04', '2026-07'])
    // 多年：按年标。
    expect(timeTicks(at('2021-03-01'), at('2026-12-11'), 500).map((tick) => tick.label)).toEqual([
      '2022',
      '2023',
      '2024',
      '2025',
      '2026'
    ])
    // 只有一天的数据也不能让横轴空着。
    expect(timeTicks(at('2026-01-05'), at('2026-01-05') + day, 600).map((tick) => tick.label)).toEqual([
      '01-05',
      '01-06'
    ])
    expect(timeTicks(at('2026-01-05'), at('2026-01-05'), 600).map((tick) => tick.label)).toEqual(['01-05'])
    // 每个刻度都落在起点和终点之间。
    for (const [from, to] of [
      [at('2026-02-27'), at('2026-03-03')],
      [at('2026-12-28'), at('2027-01-05')],
      [at('2026-01-01'), at('2026-12-11')]
    ]) {
      const ticks = timeTicks(from, to, 300)
      expect(ticks.length).toBeGreaterThan(0)
      expect(ticks.every((tick) => tick.time >= from && tick.time <= to)).toBe(true)
    }
  })

  it('spreads trade-index ticks at readable intervals', () => {
    // 窄画布放不下太密，只标 25 笔一档；宽画布改用 10 笔一档。最后一个刻度始终是总笔数。
    expect(indexTicks(108, 300).map((tick) => tick.label)).toEqual(['1', '33', '58', '83', '108'])
    // 最左刻度离第 1 笔不到半个间隔时不标 1，免得两个标签叠在一起。
    expect(indexTicks(108, 986).map((tick) => tick.label)).toEqual([
      '8',
      '18',
      '28',
      '38',
      '48',
      '58',
      '68',
      '78',
      '88',
      '98',
      '108'
    ])
    // 步长较大时最左边的刻度离第 1 笔太近，直接标成 1，免得两个标签叠在一起。
    expect(indexTicks(384, 986).map((tick) => tick.label)).toEqual([
      '1',
      '34',
      '59',
      '84',
      '109',
      '134',
      '159',
      '184',
      '209',
      '234',
      '259',
      '284',
      '309',
      '334',
      '359',
      '384'
    ])
    expect(indexTicks(3, 300).map((tick) => tick.index)).toEqual([1, 2, 3])
    expect(indexTicks(1, 300).map((tick) => tick.index)).toEqual([1])
    expect(indexTicks(0, 300)).toEqual([])
  })

  it('formats signed money and compact axis labels', () => {
    expect(formatSigned(100)).toBe('+100.00')
    expect(formatSigned(-50)).toBe('-50.00')
    expect(formatSigned(0)).toBe('+0.00')
    expect(formatSigned(-0)).toBe('+0.00')
    expect(formatSigned(0.1 + 0.2)).toBe('+0.30')

    expect(formatAxis(12345)).toBe('12k')
    expect(formatAxis(1250)).toBe('1.3k')
    expect(formatAxis(1000)).toBe('1k')
    expect(formatAxis(-2500)).toBe('-2.5k')
    expect(formatAxis(50)).toBe('50')
    expect(formatAxis(2.5)).toBe('2.5')
    expect(formatAxis(12.5)).toBe('13')
    expect(formatAxis(0.4)).toBe('0.4')
    expect(formatAxis(0)).toBe('0')
  })
})
