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

async function insertTrade(
  time: string,
  symbol: string,
  returned: number | null,
  result: string | null,
  review: string | null = null
) {
  await env.DB.prepare(
    `INSERT INTO trades(symbol,entry_time,lots,direction,timeframe,return_amount,result,review)
     VALUES(?,?,0.5,'多','5M',?,?,?)`
  )
    .bind(symbol, time, returned, result, review)
    .run()
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM daily_chart_images'),
    env.DB.prepare('DELETE FROM images'),
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare('DELETE FROM dashboard_shares'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users')
  ])
  await insertTrade('2026-12-09 10:00:00', 'XAUUSD', 50, '胜', '突破后回踩入场')
  await insertTrade('2026-12-09 14:00:00', 'XAUUSD', -30, '败', '追单，应该在信号K线收盘后进场')
  await insertTrade('2026-12-08 16:00:00', 'EURUSD', 0, '平', null)
  await insertTrade('2026-12-08 09:00:00', 'EURUSD', null, null, null)
})

describe('dashboard share links', () => {
  it('requires login to manage shares and creates links with configurable expiry', async () => {
    const cookie = await setupOwner()
    expect((await SELF.fetch('https://example.com/api/dashboard-shares')).status).toBe(401)
    expect((await SELF.fetch('https://example.com/api/dashboard-shares', { method: 'POST', body: '{}' })).status).toBe(
      401
    )

    const created = await SELF.fetch('https://example.com/api/dashboard-shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: ' 我的交易看板 ', expires_in_days: 7 })
    })
    expect(created.status).toBe(201)
    const seven = await created.json<{ id: number; token: string; title: string; expires_at: string; url: string }>()
    expect(seven.title).toBe('我的交易看板')
    expect(seven.url).toMatch(/^https:\/\/example\.com\/share\/dashboard\/[a-f0-9]{48}$/)
    const ms = Date.parse(`${seven.expires_at.replace(' ', 'T')}Z`) - Date.now()
    expect(ms).toBeGreaterThan(6.9 * 86400000)
    expect(ms).toBeLessThan(7.1 * 86400000)

    const permanent = await SELF.fetch('https://example.com/api/dashboard-shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ expires_in_days: 0 })
    })
    const zero = await permanent.json<{ title: string; expires_at: string | null }>()
    expect(zero.title).toBe('交易数据看板')
    expect(zero.expires_at).toBeNull()

    const custom = await SELF.fetch('https://example.com/api/dashboard-shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ expires_in_days: 3 })
    })
    const three = await custom.json<{ expires_at: string }>()
    expect(Date.parse(`${three.expires_at.replace(' ', 'T')}Z`) - Date.now()).toBeGreaterThan(2.9 * 86400000)

    const list = await (
      await SELF.fetch('https://example.com/api/dashboard-shares', { headers: { Cookie: cookie } })
    ).json<{ id: number; url: string; status: string; access_count: number }[]>()
    expect(list).toHaveLength(3)
    expect(list.find((item) => item.id === seven.id)).toMatchObject({ status: 'active', access_count: 0 })
    expect(list.find((item) => item.id === zero.id)).toBeTruthy()

    const bad = await SELF.fetch('https://example.com/api/dashboard-shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ expires_in_days: -1 })
    })
    expect(bad.status).toBe(400)
  })

  it('serves the dashboard, trades and journals publicly without login', async () => {
    const cookie = await setupOwner()
    const created = await (
      await SELF.fetch('https://example.com/api/dashboard-shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ expires_in_days: 30 })
      })
    ).json<{ token: string; expires_at: string }>()

    const response = await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const payload = await response.json<{
      title: string
      expires_at: string
      data: {
        overview: { total: number; total_return: number; wins: number; losses: number; breakevens: number }
        symbols: { symbol: string; trades: number; total_return: number }[]
        trades: {
          id: number
          entry_time: string
          return_amount: number | null
          review: string | null
          effective_rr: number | null
        }[]
        days: { period: string; trades: number; wins: number; losses: number; total_return: number }[]
      }
    }>()
    expect(payload.title).toBe('交易数据看板')
    expect(payload.expires_at).toBe(created.expires_at)
    expect(payload.data.overview).toMatchObject({ total: 4, total_return: 20, wins: 1, losses: 1, breakevens: 1 })
    expect(payload.data.symbols.map((item) => item.symbol).sort()).toEqual(['EURUSD', 'XAUUSD'])
    expect(payload.data.trades).toHaveLength(4)
    expect(payload.data.trades.map((trade) => trade.entry_time)).toEqual([
      '2026-12-09 14:00:00',
      '2026-12-09 10:00:00',
      '2026-12-08 16:00:00',
      '2026-12-08 09:00:00'
    ])
    // 复盘日志与结果字段随公开数据返回，查看者无需登录即可阅读。
    expect(payload.data.trades[1].review).toBe('突破后回踩入场')
    expect(payload.data.days).toEqual([
      { period: '2026-12-09', trades: 2, wins: 1, losses: 1, total_return: 20 },
      { period: '2026-12-08', trades: 2, wins: 0, losses: 0, total_return: 0 }
    ])

    // 每次访问都计数。
    const row = await env.DB.prepare('SELECT access_count,last_accessed_at FROM dashboard_shares WHERE token=?')
      .bind(created.token)
      .first<{ access_count: number; last_accessed_at: string | null }>()
    expect(row?.access_count).toBe(1)
    expect(row?.last_accessed_at).toBeTruthy()
  })

  it('rejects invalid, expired, revoked and deleted shares', async () => {
    const cookie = await setupOwner()
    expect((await SELF.fetch('https://example.com/api/public/dashboard-shares/not-a-token')).status).toBe(404)

    const created = await (
      await SELF.fetch('https://example.com/api/dashboard-shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ expires_in_days: 0 })
      })
    ).json<{ id: number; token: string }>()

    await env.DB.prepare("UPDATE dashboard_shares SET expires_at=datetime('now','-1 minute') WHERE id=?")
      .bind(created.id)
      .run()
    expect((await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}`)).status).toBe(410)
    await env.DB.prepare('UPDATE dashboard_shares SET expires_at=NULL WHERE id=?').bind(created.id).run()
    expect((await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}`)).status).toBe(200)

    const revoke = await SELF.fetch(`https://example.com/api/dashboard-shares/${created.id}/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie }
    })
    expect(revoke.status).toBe(200)
    expect((await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}`)).status).toBe(410)
    expect(
      (
        await SELF.fetch(`https://example.com/api/dashboard-shares/${created.id}/revoke`, {
          method: 'POST',
          headers: { Cookie: cookie }
        })
      ).status
    ).toBe(404)

    const deleted = await SELF.fetch(`https://example.com/api/dashboard-shares/${created.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie }
    })
    expect(deleted.status).toBe(200)
    expect((await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}`)).status).toBe(404)
  })

  it('splits the public dashboard into a summary and paginated trade logs', async () => {
    const cookie = await setupOwner()
    const created = await (
      await SELF.fetch('https://example.com/api/dashboard-shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ expires_in_days: 7 })
      })
    ).json<{ token: string }>()

    const summaryResponse = await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/summary`)
    expect(summaryResponse.status).toBe(200)
    expect(summaryResponse.headers.get('cache-control')).toBe('no-store')
    const summary = await summaryResponse.json<{
      title: string
      data: {
        overview: { total: number; total_return: number }
        symbols: { symbol: string }[]
        days: { period: string; trades: number }[]
        equity_trades: { entry_time: string; return_amount: number }[]
        total_trades: number
      }
    }>()
    // 汇总里不再携带完整交易日志，只带画收益曲线所需的精简已平仓记录。
    expect(JSON.stringify(summary)).not.toContain('突破后回踩入场')
    expect(summary.data.overview).toMatchObject({ total: 4, total_return: 20 })
    expect(summary.data.total_trades).toBe(4)
    expect(summary.data.equity_trades.map((trade) => trade.entry_time)).toEqual([
      '2026-12-08 16:00:00',
      '2026-12-09 10:00:00',
      '2026-12-09 14:00:00'
    ])
    expect(summary.data.symbols.map((item) => item.symbol).sort()).toEqual(['EURUSD', 'XAUUSD'])
    expect(summary.data.days).toHaveLength(2)

    const page1 = await (
      await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/trades?page=1&limit=2`)
    ).json<{
      trades: { entry_time: string; review: string | null }[]
      total: number
      page: number
      limit: number
    }>()
    expect(page1.total).toBe(4)
    expect(page1.page).toBe(1)
    expect(page1.limit).toBe(2)
    expect(page1.trades.map((trade) => trade.entry_time)).toEqual(['2026-12-09 14:00:00', '2026-12-09 10:00:00'])
    expect(page1.trades[1].review).toBe('突破后回踩入场')

    const page2 = await (
      await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/trades?page=2&limit=2`)
    ).json<{
      trades: { entry_time: string }[]
      total: number
    }>()
    expect(page2.total).toBe(4)
    expect(page2.trades.map((trade) => trade.entry_time)).toEqual(['2026-12-08 16:00:00', '2026-12-08 09:00:00'])

    const clamped = await (
      await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/trades?page=1&limit=999`)
    ).json<{ limit: number }>()
    expect(clamped.limit).toBe(100)

    // 汇总请求计入访问次数，翻页加载日志不重复计数。
    const row = await env.DB.prepare('SELECT access_count FROM dashboard_shares WHERE token=?')
      .bind(created.token)
      .first<{ access_count: number }>()
    expect(row?.access_count).toBe(1)
  })

  it('returns a single day summary and its trades behind a share token', async () => {
    const cookie = await setupOwner()
    const created = await (
      await SELF.fetch('https://example.com/api/dashboard-shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ expires_in_days: 7 })
      })
    ).json<{ id: number; token: string }>()

    const day = await (
      await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/day?date=2026-12-09`)
    ).json<{
      date: string
      summary: { total: number; wins: number; losses: number; total_return: number; total_lots: number }
      trades: { entry_time: string; review: string | null }[]
    }>()
    expect(day.date).toBe('2026-12-09')
    expect(day.summary).toMatchObject({ total: 2, wins: 1, losses: 1, total_return: 20, total_lots: 1 })
    expect(day.trades.map((trade) => trade.entry_time)).toEqual(['2026-12-09 14:00:00', '2026-12-09 10:00:00'])
    expect(day.trades[1].review).toBe('突破后回踩入场')
    expect('daily_chart_image' in day.trades[1]).toBe(true)

    // 若当日配置了全天 K 线图，公开当日接口一并返回，供分享看板原地详情弹窗展示。
    const imageInsert = await env.DB.prepare(
      "INSERT INTO images (key,storage,public_id) VALUES ('test-chart-key','r2','0123456789abcdef0123456789abcdef')"
    ).run()
    await env.DB.prepare('INSERT INTO daily_chart_images (trade_date,image_id,image_url) VALUES (?,?,?)')
      .bind('2026-12-09', imageInsert.meta.last_row_id, '/i/0123456789abcdef0123456789abcdef')
      .run()
    const dayWithChart = await (
      await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/day?date=2026-12-09`)
    ).json<{ trades: { daily_chart_image: string | null }[] }>()
    expect(dayWithChart.trades[0].daily_chart_image).toBe('/i/0123456789abcdef0123456789abcdef')

    expect(
      (await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/day?date=2026-13-40`)).status
    ).toBe(400)
    expect((await SELF.fetch('https://example.com/api/public/dashboard-shares/not-a-token/trades')).status).toBe(404)
    expect(
      (await SELF.fetch('https://example.com/api/public/dashboard-shares/not-a-token/day?date=2026-12-09')).status
    ).toBe(404)

    await SELF.fetch(`https://example.com/api/dashboard-shares/${created.id}/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie }
    })
    expect((await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/summary`)).status).toBe(
      410
    )
    expect((await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/trades`)).status).toBe(
      410
    )
    expect(
      (await SELF.fetch(`https://example.com/api/public/dashboard-shares/${created.token}/day?date=2026-12-09`)).status
    ).toBe(410)
  })
})
