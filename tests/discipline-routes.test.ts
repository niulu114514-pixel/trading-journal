import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
    env.DB.prepare('DELETE FROM discipline_reviews'),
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
      {
        trade_date: '2026-12-05',
        verdict: '较差',
        summary: '十二月',
        model: null,
        updated_at: expect.any(String),
        is_partial: false,
        is_fallback: false
      }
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

  it('replaces old YAF note via delete_memo after uploading new one and keeps old note if upload fails', async () => {
    const cookie = await setupOwner()
    const date = '2026-12-24'
    const OLD_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const NEW_UUID = '11111111-2222-4333-8444-555555555555'

    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: `${date} 09:00:05`,
        direction: '多',
        lots: 0.1,
        return_amount: -20
      })
    })
    await env.DB.prepare(
      "INSERT INTO discipline_reviews (trade_date,status,summary,verdict,review_json,markdown,note_memo_id) VALUES (?,'completed','旧复盘','一般','{}','旧版笔记内容',?)"
    )
      .bind(date, OLD_UUID)
      .run()

    const sse = (payload: unknown) =>
      new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      })

    const originalFetch = globalThis.fetch.bind(globalThis)
    const originalAi = (env as any).AI
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = []
    let failAdd = false
    ;(env as any).YAF_MCP_TOKEN = 'test-yaf-token'
    ;(env as any).AI = {
      run: async () => ({
        response: JSON.stringify({
          summary: '今日执行整体有回撤，已识别亏损后追单风险。',
          verdict: '较差',
          problems: [
            {
              title: '追单亏损',
              severity: 'medium',
              trade_ids: [],
              detail: '亏损后 1 分钟内再次开单',
              fix: '平仓后至少等 3 分钟'
            }
          ],
          trades: [],
          tomorrow_rules: ['每10分钟最多开2笔，超出暂停20分钟'],
          cooling_line: '慢一点，只做计划内的信号。'
        }),
        usage: { prompt_tokens: 900, completion_tokens: 150 }
      })
    }
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
      if (!String(url).startsWith('https://yaf.benttey.de5.net')) return originalFetch(input, init)
      const body = JSON.parse(String(init?.body || '{}'))
      const tool = body.params?.name as string
      toolCalls.push({ name: tool, args: body.params?.arguments || {} })
      if (tool === 'add_memo') {
        if (failAdd) return new Response('yaf unavailable', { status: 500 })
        return sse({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: `已记录 ${NEW_UUID} #交易日志/纪律复盘` }] }
        })
      }
      if (tool === 'delete_memo') {
        return sse({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: `已删除 ${body.params.arguments.id}` }] }
        })
      }
      return new Response('unexpected tool', { status: 400 })
    })

    try {
      const res = await SELF.fetch('https://example.com/api/discipline/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ date })
      })
      expect(res.status).toBe(200)
      const body = await res.json<any>()
      expect(body.note_memo_id).toBe(NEW_UUID)
      expect(body.note_upload_failed).toBe(false)
      expect(body.note_warning).toBeNull()
      expect(toolCalls.map((item) => item.name)).toEqual(['add_memo', 'delete_memo'])
      expect(toolCalls[1].args).toEqual({ id: OLD_UUID })

      // 第二次：让交易变化以触发重新上传，并模拟新版上传失败——绝不能删旧笔记。
      toolCalls.length = 0
      failAdd = true
      await env.DB.prepare('UPDATE trades SET return_amount=-88 WHERE substr(entry_time,1,10)=?').bind(date).run()
      const res2 = await SELF.fetch('https://example.com/api/discipline/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ date })
      })
      expect(res2.status).toBe(200)
      const body2 = await res2.json<any>()
      expect(body2.note_upload_failed).toBe(true)
      expect(body2.note_memo_id).toBe(NEW_UUID)
      expect(toolCalls.map((item) => item.name)).toEqual(['add_memo'])

      const saved = await env.DB.prepare('SELECT note_memo_id,note_error FROM discipline_reviews WHERE trade_date=?')
        .bind(date)
        .first<any>()
      expect(saved.note_memo_id).toBe(NEW_UUID)
      expect(saved.note_error).toBeTruthy()
    } finally {
      vi.unstubAllGlobals()
      delete (env as any).YAF_MCP_TOKEN
      ;(env as any).AI = originalAi
    }
  })

  it('never uploads rule-fallback notes to YAF or overwrites an existing good AI review when AI fails', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    const date = '2026-12-24'
    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: `${date} 09:00:05`,
        direction: '多',
        lots: 0.1,
        return_amount: -20
      })
    })
    ;(env as any).YAF_MCP_TOKEN = 'test-yaf-token'
    const originalAi = (env as any).AI
    ;(env as any).AI = {
      run: async () => {
        throw new Error('模拟 AI 全部模型不可用')
      }
    }
    const originalFetch = globalThis.fetch.bind(globalThis)
    let yafAdds = 0
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
      if (String(url).startsWith('https://yaf.benttey.de5.net')) {
        const body = JSON.parse(String(init?.body || '{}'))
        if (body.params?.name === 'add_memo') yafAdds += 1
      }
      return originalFetch(input, init)
    })

    try {
      // 1) 无历史复盘：落本地规则兜底（is_fallback=true、verdict=无法判断），但绝不上传 YAF
      const r1 = await SELF.fetch('https://example.com/api/discipline/reviews', {
        method: 'POST',
        headers,
        body: JSON.stringify({ date })
      })
      expect(r1.status).toBe(200)
      const b1 = await r1.json<any>()
      expect(b1.model).toBe('规则降级')
      expect(b1.verdict).toBe('无法判断')
      expect(b1.is_fallback).toBe(true)
      expect(b1.note_uploaded).toBe(false)
      expect(b1.ai_error).toBeTruthy()
      expect(yafAdds).toBe(0)

      const fallbackDoc = JSON.parse(
        (await env.DB.prepare('SELECT review_json FROM discipline_reviews WHERE trade_date=?').bind(date).first<any>())
          .review_json
      )
      expect(fallbackDoc.trades[0].verdict).not.toBe('unclear') // 兜底逐笔也给具体规则判断，不再清一色数据不足

      // 2) 预置一份已有真实 AI 复盘，再让 AI 全挂 -> 返回错误且原 AI 复盘完全不被覆盖
      const originalJson = JSON.stringify({
        summary: '原有的真实 AI 复盘结论',
        verdict: '合规',
        problems: [],
        trades: [{ trade_id: 1, verdict: 'good', issues: [], comment: '原有点评内容保持不变。' }],
        tomorrow_rules: ['每10分钟最多开2笔'],
        cooling_line: '稳住'
      })
      await env.DB.prepare(
        "UPDATE discipline_reviews SET model='@cf/meta/llama-3.3-70b-instruct-fp8-fast', summary='原有的真实 AI 复盘结论', verdict='合规', review_json=? WHERE trade_date=?"
      )
        .bind(originalJson, date)
        .run()

      const r2 = await SELF.fetch('https://example.com/api/discipline/reviews', {
        method: 'POST',
        headers,
        body: JSON.stringify({ date })
      })
      expect(r2.status).toBe(500)
      const after = await env.DB.prepare('SELECT review_json, verdict FROM discipline_reviews WHERE trade_date=?')
        .bind(date)
        .first<any>()
      expect(after.review_json).toBe(originalJson)
      expect(after.verdict).toBe('合规')
      expect(yafAdds).toBe(0)
    } finally {
      vi.unstubAllGlobals()
      delete (env as any).YAF_MCP_TOKEN
      ;(env as any).AI = originalAi
    }
  })
})
