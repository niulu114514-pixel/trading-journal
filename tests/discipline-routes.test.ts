import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { resetDisciplineServiceStatusCache } from '../src/routes/discipline'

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

beforeEach(async () => {
  resetDisciplineServiceStatusCache()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare('DELETE FROM discipline_memories'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users')
  ])
})

describe('discipline overview routes', () => {
  it('protects overview and manages memories, error archive and batch tags', async () => {
    expect((await SELF.fetch('https://example.com/api/discipline/overview')).status).toBe(401)
    const cookie = await setupOwner()
    const date = new Date(Date.now() + 8 * 3600 * 1000 - 2 * 86400 * 1000).toISOString().slice(0, 10)

    // 先写入一笔精确到秒的开平仓时间与错误标签。
    const created = await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: `${date} 10:00:05`,
        exit_time: `${date} 10:01:10`,
        direction: '多',
        lots: 0.2,
        return_amount: -100,
        mistake_tags: ['追单', '重仓']
      })
    })
    expect(created.status).toBe(201)
    const firstId = (await created.json<{ id: number }>()).id

    const second = await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: `${date} 11:00:00`,
        return_amount: -50
      })
    })
    const secondId = (await second.json<{ id: number }>()).id

    // 批量补标第二笔。
    const tagged = await SELF.fetch('https://example.com/api/discipline/trades/tags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ updates: [{ trade_id: secondId, mistake_tags: ['追单'] }] })
    })
    expect(tagged.status).toBe(200)

    const overviewResponse = await SELF.fetch('https://example.com/api/discipline/overview?window=30d', {
      headers: { Cookie: cookie }
    })
    expect(overviewResponse.status).toBe(200)
    const overview = await overviewResponse.json<any>()
    expect(overview.top_error.tag).toBe('追单')
    expect(overview.top_error.count).toBe(2)
    expect(overview.top_error.total_loss).toBe(-150)
    expect(overview.errors.find((item: any) => item.tag === '重仓').count).toBe(1)
    expect(overview.label_trades.find((item: any) => item.id === firstId).tags).toEqual(['追单', '重仓'])

    // 记忆 CRUD。
    const memory = await SELF.fetch('https://example.com/api/discipline/memories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        content: '连亏两笔后强制停手 30 分钟',
        trigger_text: '连亏后',
        pinned: true,
        kind: 'commitment'
      })
    })
    expect(memory.status).toBe(201)
    const memoryId = (await memory.json<any>()).memory.id

    const updated = await SELF.fetch(`https://example.com/api/discipline/memories/${memoryId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '连亏两笔后停手 60 分钟' })
    })
    expect(updated.status).toBe(200)
    const afterUpdate = await (
      await SELF.fetch('https://example.com/api/discipline/overview?window=all', { headers: { Cookie: cookie } })
    ).json<any>()
    expect(afterUpdate.memories[0]).toMatchObject({ id: memoryId, content: '连亏两笔后停手 60 分钟', pinned: true })

    const removed = await SELF.fetch(`https://example.com/api/discipline/memories/${memoryId}`, {
      method: 'DELETE',
      headers: { Cookie: cookie }
    })
    expect(removed.status).toBe(200)
  })

  it('returns monthly discipline review marks for the critique calendar', async () => {
    const cookie = await setupOwner()
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO discipline_reviews (trade_date,verdict,summary,review_json) VALUES ('2026-11-28','一般','十一月','{}')"
      ),
      env.DB.prepare(
        "INSERT INTO discipline_reviews (trade_date,verdict,summary,review_json) VALUES ('2026-12-05','较差','十二月','{}')"
      )
    ])
    const response = await SELF.fetch('https://example.com/api/discipline/calendar?month=2026-12', {
      headers: { Cookie: cookie }
    })
    expect(response.status).toBe(200)
    const payload = await response.json<{ month: string; reviews: Array<{ trade_date: string; verdict: string }> }>()
    expect(payload.month).toBe('2026-12')
    expect(payload.reviews).toEqual([
      { trade_date: '2026-12-05', verdict: '较差', summary: '十二月', model: null, updated_at: expect.any(String) }
    ])

    expect(
      (await SELF.fetch('https://example.com/api/discipline/calendar?month=2026-13', { headers: { Cookie: cookie } }))
        .status
    ).toBe(400)
    const optionalMissing = await SELF.fetch('https://example.com/api/discipline/reviews/2026-11-01?optional=1', {
      headers: { Cookie: cookie }
    })
    expect(optionalMissing.status).toBe(200)
    expect((await optionalMissing.json<{ review: unknown }>()).review).toBeNull()
  })

  it('returns YAF note url on reviews and protects service-status checks', async () => {
    expect((await SELF.fetch('https://example.com/api/discipline/service-status')).status).toBe(401)
    const cookie = await setupOwner()

    await env.DB.prepare(
      "INSERT INTO discipline_reviews (trade_date,verdict,summary,review_json,note_memo_id) VALUES ('2026-12-24','一般','测试复盘','{}','memo-123')"
    ).run()

    const expectedNoteUrl = `https://yaf.benttey.de5.net/#tag=${encodeURIComponent('交易日志/纪律复盘')}`
    const reviewRes = await SELF.fetch('https://example.com/api/discipline/reviews/2026-12-24', {
      headers: { Cookie: cookie }
    })
    expect(reviewRes.status).toBe(200)
    expect((await reviewRes.json<any>()).note_url).toBe(expectedNoteUrl)

    const contextRes = await SELF.fetch('https://example.com/api/discipline/context?date=2026-12-24', {
      headers: { Cookie: cookie }
    })
    expect((await contextRes.json<any>()).review.note_url).toBe(expectedNoteUrl)

    // 测试环境未配置外部密钥时返回真实未配置状态（configured=false、ok=false），并支持 90s 缓存与 refresh=1。
    const status1 = await SELF.fetch('https://example.com/api/discipline/service-status', {
      headers: { Cookie: cookie }
    })
    expect(status1.status).toBe(200)
    const body1 = await status1.json<any>()
    expect(body1.cached).toBe(false)
    expect(body1.market).toMatchObject({ ok: false, configured: false })
    expect(body1.yaf_note).toMatchObject({ ok: false, configured: false })
    expect(body1.checked_at).toEqual(expect.any(String))

    const status2 = await (
      await SELF.fetch('https://example.com/api/discipline/service-status', { headers: { Cookie: cookie } })
    ).json<any>()
    expect(status2.cached).toBe(true)

    const status3 = await (
      await SELF.fetch('https://example.com/api/discipline/service-status?refresh=1', { headers: { Cookie: cookie } })
    ).json<any>()
    expect(status3.cached).toBe(false)
  })
})
