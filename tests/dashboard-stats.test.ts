import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

async function setupOwner(): Promise<string> {
  const response = await SELF.fetch('https://example.com/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'strong-passphrase', setup_token: 'test-setup-token' })
  })
  expect(response.status).toBe(201)
  return response.headers.get('set-cookie')?.split(';')[0] || ''
}

function insertTrade(values: {
  symbol: string
  time: string
  lots: number
  direction: string
  entry: number | null
  exit: number | null
  returned: number | null
  result: string | null
  ratio?: number | null
}) {
  return env.DB.prepare(
    `INSERT INTO trades(symbol,entry_time,lots,direction,timeframe,entry_price,exit_price,return_amount,result,risk_reward_ratio)
     VALUES(?,?,?,?, '5M', ?,?,?,?,?)`
  )
    .bind(
      values.symbol,
      values.time,
      values.lots,
      values.direction,
      values.entry,
      values.exit,
      values.returned,
      values.result,
      values.ratio ?? null
    )
    .run()
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users')
  ])
  await insertTrade({
    symbol: 'XAUUSD',
    time: '2026-12-09 10:00:00',
    lots: 0.1,
    direction: '多',
    entry: 2000,
    exit: 2020,
    returned: 50,
    result: '胜'
  })
  await insertTrade({
    symbol: 'XAUUSD',
    time: '2026-12-09 14:00:00',
    lots: 0.2,
    direction: '空',
    entry: 2000,
    exit: 2010,
    returned: -30,
    result: '败'
  })
  await insertTrade({
    symbol: 'EURUSD',
    time: '2026-12-08 09:00:00',
    lots: 1,
    direction: '多',
    entry: 3000,
    exit: null,
    returned: null,
    result: null
  })
  await insertTrade({
    symbol: 'EURUSD',
    time: '2026-12-08 16:00:00',
    lots: 1,
    direction: '多',
    entry: 100,
    exit: 110,
    returned: 0,
    result: '平',
    ratio: 2.5
  })
})

describe('dashboard statistics', () => {
  it('derives risk/reward from entry and exit prices when it was not entered manually', async () => {
    const cookie = await setupOwner()

    const overview = await (
      await SELF.fetch('https://example.com/api/stats/overview', { headers: { Cookie: cookie } })
    ).json<Record<string, number>>()
    // 单笔：多单 2000→2020 = +1%，空单 2000→2010 = -0.5%，手动填写的 2.5 优先；缺平仓价的那笔被忽略。
    // 平均值：盈利单平均幅度 (1% + 10%) / 2 = 5.5%，亏损单平均幅度 0.5%，盈亏比 = 11。
    // 直接对带符号的单笔值求平均会得到 1.00（正负抵消），没有参考意义，所以不采用。
    expect(overview.total).toBe(4)
    expect(overview.rr_count).toBe(3)
    expect(overview.avg_rr).toBeCloseTo(11, 5)
    expect(overview.total_lots).toBeCloseTo(2.3, 5)
    expect(overview.wins).toBe(1)
    expect(overview.losses).toBe(1)
    expect(overview.breakevens).toBe(1)

    const list = await (
      await SELF.fetch('https://example.com/api/trades?page=1&limit=50', { headers: { Cookie: cookie } })
    ).json<{ trades: { entry_time: string; effective_rr: number | null }[] }>()
    const byTime = new Map(list.trades.map((trade) => [trade.entry_time.slice(0, 16), trade.effective_rr]))
    expect(byTime.get('2026-12-09 10:00')).toBeCloseTo(1, 5)
    expect(byTime.get('2026-12-09 14:00')).toBeCloseTo(-0.5, 5)
    expect(byTime.get('2026-12-08 09:00')).toBeNull()
    expect(byTime.get('2026-12-08 16:00')).toBe(2.5)
  })

  it('returns the win rate and trade list for a calendar date', async () => {
    const cookie = await setupOwner()

    const day = await (
      await SELF.fetch('https://example.com/api/stats/day?date=2026-12-09', { headers: { Cookie: cookie } })
    ).json<{
      date: string
      summary: { total: number; wins: number; losses: number; total_return: number; total_lots: number; avg_rr: number }
      trades: { symbol: string; entry_time: string; effective_rr: number | null }[]
    }>()
    expect(day.date).toBe('2026-12-09')
    expect(day.summary).toMatchObject({ total: 2, wins: 1, losses: 1 })
    expect(day.summary.total_return).toBeCloseTo(20, 5)
    expect(day.summary.total_lots).toBeCloseTo(0.3, 5)
    expect(day.summary.avg_rr).toBeCloseTo(2, 5)
    // 最近的交易排在前面。
    expect(day.trades.map((trade) => trade.entry_time.slice(11, 16))).toEqual(['14:00', '10:00'])
    expect(day.trades[1].effective_rr).toBeCloseTo(1, 5)

    const empty = await (
      await SELF.fetch('https://example.com/api/stats/day?date=2026-12-10', { headers: { Cookie: cookie } })
    ).json<{ summary: { total: number }; trades: unknown[] }>()
    expect(empty.summary.total).toBe(0)
    expect(empty.trades).toEqual([])

    const invalid = await SELF.fetch('https://example.com/api/stats/day?date=2026-13-40', {
      headers: { Cookie: cookie }
    })
    expect(invalid.status).toBe(400)

    // 当天只有盈利单时无法计算盈亏比，保持 null（前端显示「—」），不能显示成 0.00。
    const onlyWins = await (
      await SELF.fetch('https://example.com/api/stats/day?date=2026-12-08', { headers: { Cookie: cookie } })
    ).json<{ summary: { avg_rr: number | null } }>()
    expect(onlyWins.summary.avg_rr).toBeNull()
  })

  it('keeps the day summary behind authentication', async () => {
    const response = await SELF.fetch('https://example.com/api/stats/day?date=2026-12-09')
    expect(response.status).toBe(401)
  })

  it('feeds the equity curve with closed trades in chronological order', async () => {
    const cookie = await setupOwner()

    const data = await (
      await SELF.fetch('https://example.com/api/stats/equity', { headers: { Cookie: cookie } })
    ).json<{
      trades: { id: number; symbol: string; entry_time: string; return_amount: number; result: string }[]
    }>()
    // 最早的一笔排在最前；还没填结果的那笔不参与累计。
    expect(data.trades.map((trade) => trade.entry_time)).toEqual([
      '2026-12-08 16:00:00',
      '2026-12-09 10:00:00',
      '2026-12-09 14:00:00'
    ])
    expect(data.trades.map((trade) => trade.return_amount)).toEqual([0, 50, -30])
    expect(data.trades.map((trade) => trade.symbol)).toEqual(['EURUSD', 'XAUUSD', 'XAUUSD'])
    // 同一天内按录入先后（id）排列，保证曲线在日内也是按实际顺序累计的。
    expect(data.trades[1].id).toBeLessThan(data.trades[2].id)

    // 区间左闭右开：to 当天的交易不算在内。
    const ranged = await (
      await SELF.fetch('https://example.com/api/stats/equity?from=2026-12-09&to=2026-12-10', {
        headers: { Cookie: cookie }
      })
    ).json<{ trades: unknown[] }>()
    expect(ranged.trades).toHaveLength(2)
    const openEnded = await (
      await SELF.fetch('https://example.com/api/stats/equity?from=2026-12-09', { headers: { Cookie: cookie } })
    ).json<{ trades: unknown[] }>()
    expect(openEnded.trades).toHaveLength(2)

    expect(
      (await SELF.fetch('https://example.com/api/stats/equity?from=2026-02-30', { headers: { Cookie: cookie } })).status
    ).toBe(400)
    expect(
      (
        await SELF.fetch('https://example.com/api/stats/equity?from=2026-12-10&to=2026-12-01', {
          headers: { Cookie: cookie }
        })
      ).status
    ).toBe(400)
    expect((await SELF.fetch('https://example.com/api/stats/equity')).status).toBe(401)
  })
})
