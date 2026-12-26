import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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

let imgSeq = 1
async function insertImage(): Promise<{ id: number; publicId: string }> {
  const publicId = String(imgSeq++)
    .padStart(32, 'a')
    .replace(/[^a-f0-9]/g, 'a')
    .slice(0, 32)
  const hex = (imgSeq * 7).toString(16).padStart(32, '0')
  const result = await env.DB.prepare("INSERT INTO images (key,storage,public_id) VALUES (?,'r2',?)")
    .bind(`charts/test/${hex}.png`, hex)
    .run()
  return { id: Number(result.meta.last_row_id), publicId: hex }
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM daily_chart_images'),
    env.DB.prepare('DELETE FROM dashboard_shares'),
    env.DB.prepare('DELETE FROM images'),
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare('DELETE FROM mcp_tokens'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users')
  ])
})

describe('multi-image daily charts', () => {
  it('supports append, dedupe, remove single link, legacy replace/clear and keeps trade rows unique', async () => {
    expect((await SELF.fetch('https://example.com/api/daily-charts/2026-12-24')).status).toBe(401)
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: '2026-12-24 10:00:05',
        exit_time: '2026-12-24 10:03:10',
        direction: '多',
        lots: 0.1,
        return_amount: 15
      })
    })
    const imgA = await insertImage(),
      imgB = await insertImage()

    const r1 = await SELF.fetch('https://example.com/api/daily-charts/2026-12-24', {
      method: 'POST',
      headers,
      body: JSON.stringify({ image_id: imgA.id, label: 'XAUUSD · 5min' })
    })
    expect(r1.status).toBe(201)
    expect(((await r1.json()) as any).charts).toHaveLength(1)

    const r2 = await SELF.fetch('https://example.com/api/daily-charts/2026-12-24', {
      method: 'POST',
      headers,
      body: JSON.stringify({ image_id: imgB.id, label: 'XAUUSD · 15min' })
    })
    const body2 = (await r2.json()) as any
    expect(r2.status).toBe(201)
    expect(body2.charts).toHaveLength(2)
    expect(body2.charts[1]).toMatchObject({ image_id: imgB.id, label: 'XAUUSD · 15min' })

    // 重复添加同一张图不重复插入。
    const dup = await SELF.fetch('https://example.com/api/daily-charts/2026-12-24', {
      method: 'POST',
      headers,
      body: JSON.stringify({ image_id: imgA.id })
    })
    const dupBody = (await dup.json()) as any
    expect(dup.status).toBe(200)
    expect(dupBody.added).toBe(false)
    expect(dupBody.charts).toHaveLength(2)

    // 不存在的图片返回 404。
    expect(
      (
        await SELF.fetch('https://example.com/api/daily-charts/2026-12-24', {
          method: 'POST',
          headers,
          body: JSON.stringify({ image_id: 99999 })
        })
      ).status
    ).toBe(404)

    // 交易列表绝不能因为一天多图而重复行。
    const list = (await (
      await SELF.fetch('https://example.com/api/trades?month=2026-12', { headers: { Cookie: cookie } })
    ).json()) as any
    expect(list.total).toBe(1)
    expect(list.trades).toHaveLength(1)
    expect(list.trades[0].daily_chart_count).toBe(2)
    expect(list.trades[0].daily_chart_images).toHaveLength(2)
    expect(list.trades[0].daily_chart_image).toBe(imgA.image_url || `/i/${imgA.publicId}`)

    const detail = (await (
      await SELF.fetch(`https://example.com/api/trades/${list.trades[0].id}`, { headers: { Cookie: cookie } })
    ).json()) as any
    expect(detail.daily_chart_images).toHaveLength(2)
    expect(detail.daily_chart_count).toBe(2)

    // 只移除第一张关联，图床里的图片仍在。
    const itemId = body2.charts[0].id
    const afterRemoveOne = (await (
      await SELF.fetch(`https://example.com/api/daily-charts/2026-12-24/items/${itemId}`, {
        method: 'DELETE',
        headers: { Cookie: cookie }
      })
    ).json()) as any
    expect(afterRemoveOne.charts).toHaveLength(1)
    expect(afterRemoveOne.charts[0].image_id).toBe(imgB.id)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM images').first<{ n: number }>()).toMatchObject({ n: 2 })

    // 旧版 PUT 仍是整体替换。
    const putRes = (await (
      await SELF.fetch('https://example.com/api/daily-charts/2026-12-24', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ image_id: imgA.id })
      })
    ).json()) as any
    expect(putRes.charts).toHaveLength(1)
    expect(putRes.chart.image_id).toBe(imgA.id)

    // 清空关联后该日期重新出现在待补列表。
    await SELF.fetch('https://example.com/api/daily-charts/2026-12-24', {
      method: 'DELETE',
      headers: { Cookie: cookie }
    })
    const missing = (await (
      await SELF.fetch('https://example.com/api/daily-charts/missing-dates', { headers: { Cookie: cookie } })
    ).json()) as any
    expect(missing.dates).toContain('2026-12-24')
  })

  it('exposes public multi-image endpoints and MCP upload_chart_image append option', async () => {
    const cookie = await setupOwner()
    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: '2026-12-24 10:00:00',
        direction: '多',
        lots: 0.1,
        return_amount: 5
      })
    })
    const share = (await (
      await SELF.fetch('https://example.com/api/dashboard-shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ expires_in_days: 7 })
      })
    ).json()) as any

    // 用 MCP 上传两张图：默认覆盖 + append 追加。
    const tokenRes = await SELF.fetch('https://example.com/api/mcp/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'chart-writer', permissions: 'write' })
    })
    const { token } = (await tokenRes.json()) as { token: string }
    const mcpCall = async (args: Record<string, unknown>) => {
      const response = await SELF.fetch('https://example.com/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'upload_chart_image', arguments: args }
        })
      })
      return (await response.json()) as any
    }
    // 1x1 PNG base64
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const m1 = await mcpCall({ image_base64: pngB64, trade_date: '2026-12-24', label: '5M' })
    expect(m1.result?.isError).toBeFalsy()
    expect(m1.result.structuredContent.count).toBe(1)

    // 第二张默认覆盖（兼容旧客户端）。
    const m2 = await mcpCall({ image_base64: pngB64, trade_date: '2026-12-24', label: '15M' })
    expect(m2.result.structuredContent.count).toBe(1)

    // 第三张 append=true 追加，count 变 2。
    const m3 = await mcpCall({ image_base64: pngB64, trade_date: '2026-12-24', append: true, label: '1h' })
    expect(m3.result.structuredContent.count).toBe(2)
    expect(m3.result.structuredContent.charts).toHaveLength(2)

    // 公开免登录接口返回全部两张图与 daily_chart_count。
    const pubCharts = (await (
      await SELF.fetch(`https://example.com/api/public/dashboard-shares/${share.token}/daily-charts?date=2026-12-24`)
    ).json()) as any
    expect(pubCharts.charts).toHaveLength(2)
    const pubDay = (await (
      await SELF.fetch(`https://example.com/api/public/dashboard-shares/${share.token}/day?date=2026-12-24`)
    ).json()) as any
    expect(pubDay.trades).toHaveLength(1)
    expect(pubDay.trades[0].daily_chart_count).toBe(2)
    expect(
      (await SELF.fetch(`https://example.com/api/public/dashboard-shares/${share.token}/daily-charts?date=bad`)).status
    ).toBe(400)
  })

  it('provides market daily-chart context without saving OHLC to D1 and protects endpoint', async () => {
    expect(
      (await SELF.fetch('https://example.com/api/market/daily-chart-context?date=2026-12-24&symbol=XAUUSD')).status
    ).toBe(401)
    const cookie = await setupOwner()
    const headers = { Cookie: cookie }

    expect(
      (await SELF.fetch('https://example.com/api/market/daily-chart-context?date=bad&symbol=XAUUSD', { headers }))
        .status
    ).toBe(400)
    expect(
      (
        await SELF.fetch(
          'https://example.com/api/market/daily-chart-context?date=2026-12-24&symbol=XAUUSD&interval=2min',
          { headers }
        )
      ).status
    ).toBe(400)
    expect(
      (await SELF.fetch('https://example.com/api/market/daily-chart-context?date=2026-12-24', { headers })).status
    ).toBe(400)

    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: '2026-12-24 09:02:00',
        exit_time: '2026-12-24 09:06:00',
        entry_price: 2600,
        exit_price: 2602,
        direction: '多',
        lots: 0.1,
        return_amount: 20
      })
    })
    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        symbol: 'NAS100',
        entry_time: '2026-12-24 10:00:00',
        direction: '空',
        lots: 0.1,
        return_amount: -10
      })
    })

    const values = [
      { datetime: '2026-12-23 09:00:00', open: '2590', high: '2595', low: '2588', close: '2592', volume: '100' },
      { datetime: '2026-12-23 09:05:00', open: '2592', high: '2598', low: '2591', close: '2596', volume: '120' },
      { datetime: '2026-12-24 09:00:00', open: '2598', high: '2603', low: '2597', close: '2601', volume: '200' },
      { datetime: '2026-12-24 09:05:00', open: '2601', high: '2605', low: '2599', close: '2604', volume: '210' }
    ]
    ;(env as any).FX_MCP_AUTH = 'Basic test-fx-auth'
    const originalFetch = globalThis.fetch.bind(globalThis)
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
      if (!String(url).includes('fx.312522.xyz')) return originalFetch(input, init)
      const body = JSON.parse(String(init?.body || '{}'))
      expect(body.params.name).toBe('forex_get_timeseries')
      return new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ values }) }] } })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )
    })

    try {
      const res = await SELF.fetch(
        'https://example.com/api/market/daily-chart-context?date=2026-12-24&symbol=XAUUSD&interval=5min',
        { headers }
      )
      expect(res.status).toBe(200)
      const data = (await res.json()) as any
      expect(data.bars).toHaveLength(2)
      expect(data.warmup_bars).toHaveLength(2)
      expect(data.trades).toHaveLength(1)
      expect(data.day_symbols).toEqual(['NAS100', 'XAUUSD'])
      expect(data.is_proxy).toBe(false)

      // NAS100 走 QQQ 代理，返回 is_proxy 与提示。
      const nas = (await (
        await SELF.fetch(
          'https://example.com/api/market/daily-chart-context?date=2026-12-24&symbol=NAS100&interval=5min',
          { headers }
        )
      ).json()) as any
      expect(nas.is_proxy).toBe(true)
      expect(nas.source_symbol).toBe('QQQ')
      expect(nas.proxy_note).toBeTruthy()
    } finally {
      vi.unstubAllGlobals()
      delete (env as any).FX_MCP_AUTH
    }

    // 确认没有任何保存 K 线 OHLC 的表。
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%kline%' OR name LIKE '%ohlc%' OR name LIKE '%candle%')"
    ).all()
    expect(tables.results).toEqual([])
  })
})
