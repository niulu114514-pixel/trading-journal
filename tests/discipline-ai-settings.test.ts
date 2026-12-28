import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { computeNeurons, estimateTokensFromText } from '../src/services/ai-usage'
import { DEFAULT_DISCIPLINE_SETTINGS } from '../src/services/discipline-settings'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

async function setupOwner(): Promise<string> {
  const res = await SELF.fetch('https://example.com/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'strong-passphrase', setup_token: 'test-setup-token' })
  })
  expect(res.status).toBe(201)
  return res.headers.get('set-cookie')?.split(';')[0] || ''
}

let savedAi: unknown
beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  savedAi = (env as any).AI
  await env.DB.batch([
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare('DELETE FROM discipline_reviews'),
    env.DB.prepare('DELETE FROM discipline_memories'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare("DELETE FROM app_config WHERE config_key IN ('discipline_settings','discipline_ai_usage')")
  ])
})

afterEach(() => {
  ;(env as any).AI = savedAi
})

describe('AI usage calculation and discipline settings routes', () => {
  it('computes Neurons from official model rates', () => {
    // llama-3.3-70b: 26668 / M in, 204805 / M out -> 1500*0.026668 + 80*0.204805 = 40.002 + 16.3844 = 56.39 -> 56
    expect(computeNeurons('@cf/meta/llama-3.3-70b-instruct-fp8-fast', 1500, 80)).toBe(56)
    expect(computeNeurons('@cf/openai/gpt-oss-20b', 1000, 500)).toBe(Math.round(18.182 + 13.6365))
    expect(estimateTokensFromText('abcd')).toBe(2)
  })

  it('reads/updates settings with validation and enforces switches on review & single-trade endpoints', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    const initial = await (await SELF.fetch('https://example.com/api/discipline/settings', { headers })).json<any>()
    expect(initial.settings).toEqual(DEFAULT_DISCIPLINE_SETTINGS)
    expect(initial.ai_usage.free_quota_neurons).toBe(10_000)

    // 非法字段与类型返回 400
    const bad = await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ai_review_enabled: 'yes' })
    })
    expect(bad.status).toBe(400)
    const unknownKey = await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ unknown_field: true })
    })
    expect(unknownKey.status).toBe(400)

    // 关闭日评开关 -> POST /reviews 返回 403
    const offDay = await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ai_review_enabled: false })
    })
    expect(offDay.status).toBe(200)
    const blockedDay = await SELF.fetch('https://example.com/api/discipline/reviews', {
      method: 'POST',
      headers,
      body: JSON.stringify({ date: '2026-12-24' })
    })
    expect(blockedDay.status).toBe(403)

    // 重新开启日评，关闭单笔开关 -> 单笔接口返回 403
    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ai_review_enabled: true, single_analysis_enabled: false })
    })
    const tRes = await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: '2026-12-24 09:00:05',
        exit_time: '2026-12-24 09:01:20',
        direction: '多',
        lots: 0.1,
        return_amount: -5
      })
    })
    const trade = await tRes.json<any>()
    const blockedSingle = await SELF.fetch(`https://example.com/api/discipline/trades/${trade.id}/analyze`, {
      method: 'POST',
      headers
    })
    expect(blockedSingle.status).toBe(403)
  })

  it('analyzes a single trade immediately and merges into daily review_json while tracking AI usage', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    const tRes = await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: '2026-12-24 02:08',
        direction: '多',
        lots: 0.05,
        entry_price: 3620.73,
        exit_price: 3618.87,
        return_amount: -9.3,
        review: '经纪商原始墙钟 2026-12-24T02:08:45→2026-12-24T02:10:02'
      })
    })
    const trade = await tRes.json<any>()

    let aiCalls = 0
    ;(env as any).AI = {
      run: async () => {
        aiCalls += 1
        return {
          response: JSON.stringify({
            verdict: 'mistake',
            issues: ['持仓过短', '逆势追单'],
            comment: '本笔持仓仅77秒即亏损离场，入场节奏过急，需先等信号确认。'
          }),
          usage: { prompt_tokens: 1500, completion_tokens: 80 }
        }
      }
    }

    const r1 = await SELF.fetch(`https://example.com/api/discipline/trades/${trade.id}/analyze`, {
      method: 'POST',
      headers
    })
    expect(r1.status).toBe(200)
    const body1 = await r1.json<any>()
    expect(body1.critique.verdict).toBe('mistake')
    expect(body1.critique.comment).toContain('1分钟17秒')
    expect(body1.used_fallback).toBe(false)

    // 再次分析（模拟 AI 返回更新后的点评）-> 替换同 trade_id 而非追加重复项
    ;(env as any).AI = {
      run: async () => {
        aiCalls += 1
        return {
          response: JSON.stringify({ verdict: 'mixed', issues: ['入场急'], comment: '更新后的单笔点评。' }),
          usage: { prompt_tokens: 1500, completion_tokens: 80 }
        }
      }
    }
    const r2 = await SELF.fetch(`https://example.com/api/discipline/trades/${trade.id}/analyze`, {
      method: 'POST',
      headers
    })
    const body2 = await r2.json<any>()
    expect(body2.critique.verdict).toBe('mixed')
    expect(aiCalls).toBe(2)

    const row = await env.DB.prepare('SELECT review_json FROM discipline_reviews WHERE trade_date=?')
      .bind('2026-12-24')
      .first<any>()
    const parsed = JSON.parse(row.review_json)
    const matched = parsed.trades.filter((t: any) => Number(t.trade_id) === Number(trade.id))
    expect(matched).toHaveLength(1)
    expect(matched[0].comment).toBe('更新后的单笔点评。')

    // 验证 AI 用量记录入库（两次调用，每次 56 Neurons -> >= 112 Neurons）
    const st = await (await SELF.fetch('https://example.com/api/discipline/settings', { headers })).json<any>()
    expect(st.ai_usage.today.calls).toBe(2)
    expect(st.ai_usage.today.neurons).toBe(112)
  })

  it('skips YAF note upload when auto_upload_note is disabled', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: '2026-12-24 09:00:05',
        direction: '多',
        lots: 0.1,
        return_amount: 12
      })
    })
    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ auto_upload_note: false })
    })
    ;(env as any).AI = {
      run: async () => ({
        response: JSON.stringify({
          summary: '测试日评',
          verdict: '合规',
          problems: [],
          trades: [],
          tomorrow_rules: ['按计划执行'],
          cooling_line: '稳住'
        })
      })
    }

    const originalFetch = globalThis.fetch.bind(globalThis)
    let yafCalls = 0
    const spyFetch = async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
      if (String(u).includes('yaf.benttey.de5.net')) yafCalls += 1
      if (String(u).includes('fx.312522.xyz')) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"values":[]}' }] } }),
          { status: 200 }
        )
      }
      return originalFetch(input, init)
    }
    ;(globalThis as any).fetch = spyFetch
    try {
      const res = await SELF.fetch('https://example.com/api/discipline/reviews', {
        method: 'POST',
        headers,
        body: JSON.stringify({ date: '2026-12-24' })
      })
      expect(res.status).toBe(200)
      const body = await res.json<any>()
      expect(body.note_skipped).toBe(true)
      expect(body.note_uploaded).toBe(false)
      expect(yafCalls).toBe(0)
    } finally {
      ;(globalThis as any).fetch = originalFetch
    }
  })
})

describe('AI timeout resilience and batched parallel review', () => {
  it('requestAiReview retries transient empty payloads on primary and falls back on per-model timeout', async () => {
    const { requestAiReview } = await import('../src/services/discipline-jobs')
    const cookie = await setupOwner()
    expect(cookie).toBeTruthy()
    await env.DB.prepare("DELETE FROM app_config WHERE config_key='discipline_ai_usage'").run()

    let llamaCalls = 0
    ;(env as any).AI = {
      run: async (model: string) => {
        if (String(model).includes('llama')) {
          llamaCalls += 1
          // 第一次返回空 JSON（如被引导解码退化成 {}），第二次返回有效业务对象
          return { response: llamaCalls === 1 ? '{}' : JSON.stringify({ ok: 1 }) }
        }
        return { response: JSON.stringify({ ok: 99 }) }
      }
    }
    const r1 = await requestAiReview(env as any, 'sys', 'user', {
      timeoutMs: 500,
      isValid: (raw) => Boolean((raw as any)?.ok)
    })
    expect(r1.raw).toEqual({ ok: 1 })
    expect(r1.model).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast')
    expect(llamaCalls).toBe(2)

    // 主模型挂起超时（40ms 测试超时） -> 自动切备用 gpt-oss 成功，错误摘要里记录主模型超时原因
    ;(env as any).AI = {
      run: async (model: string) => {
        if (String(model).includes('llama')) return new Promise(() => {})
        return { response: JSON.stringify({ ok: 2 }) }
      }
    }
    const r2 = await requestAiReview(env as any, 'sys', 'user', { timeoutMs: 40 })
    expect(r2.raw).toEqual({ ok: 2 })
    expect(String(r2.model)).toContain('gpt-oss')
  })

  it('keeps AI day summary and healthy trade batches when one trade batch fails completely', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    await env.DB.prepare("DELETE FROM app_config WHERE config_key='discipline_ai_usage'").run()

    const date = '2026-12-23'
    const tradeIds: number[] = []
    for (let i = 0; i < 12; i += 1) {
      const hh = String(9 + Math.floor(i / 2)).padStart(2, '0')
      const mm = String((i % 2) * 30).padStart(2, '0')
      const r = await SELF.fetch('https://example.com/api/trades', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          symbol: 'XAUUSD',
          entry_time: `${date} ${hh}:${mm}:00`,
          exit_time: `${date} ${hh}:${mm}:45`,
          direction: '多',
          lots: 0.1,
          return_amount: 12
        })
      })
      const t = await r.json<any>()
      tradeIds.push(Number(t.id))
    }
    const targetFailId = tradeIds[8] // 第 2 批中的交易

    ;(env as any).AI = {
      run: async (_model: string, params: any) => {
        const user = JSON.parse(params.messages[1].content)
        if (user.batch_ids) {
          if (user.batch_ids.includes(targetFailId)) throw new Error('模拟该批次模型全部超时失败')
          return {
            response: JSON.stringify({
              trades: user.batch_ids.map((id: number) => ({
                trade_id: id,
                verdict: 'good',
                issues: [],
                comment: `本笔持仓 45秒，盈亏 +12.00 按计划止盈离场，保持当前信号标准即可。`
              }))
            })
          }
        }
        return {
          response: JSON.stringify({
            summary: '整日 AI 总评成功返回：执行平稳，按计划止盈止损。',
            verdict: '合规',
            problems: [],
            tomorrow_rules: ['每10分钟最多开2笔，超出暂停20分钟'],
            cooling_line: '继续保持节奏。',
            rule_checks: []
          })
        }
      }
    }

    const originalFetch = globalThis.fetch.bind(globalThis)
    let yafAdds = 0
    ;(globalThis as any).fetch = async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
      if (String(u).includes('yaf.benttey.de5.net')) {
        yafAdds += 1
        return new Response(
          'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"已记录 memo-new-1"}]}}\n\n',
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' }
          }
        )
      }
      if (String(u).includes('fx.312522.xyz')) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"values":[]}' }] } }),
          {
            status: 200
          }
        )
      }
      return originalFetch(input, init)
    }
    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ auto_upload_note: true })
    })
    ;(env as any).YAF_MCP_TOKEN = 'test-yaf-token'

    try {
      const res = await SELF.fetch('https://example.com/api/discipline/reviews', {
        method: 'POST',
        headers,
        body: JSON.stringify({ date })
      })
      expect(res.status).toBe(200)
      const body = await res.json<any>()
      expect(body.is_fallback).toBe(false)
      expect(body.model).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast')
      expect(body.review.summary).toContain('整日 AI 总评成功返回')
      expect(body.review.trades).toHaveLength(12)
      expect(body.review.partial_fallback_count).toBe(6) // 12 笔均衡切 2 批各 6 笔，仅失败那批 6 笔本地补位
      const aiComments = body.review.trades.filter((t: any) => t.comment.includes('按计划止盈离场'))
      expect(aiComments).toHaveLength(6)
      expect(body.review.verdict).toBe('合规')
      expect(yafAdds).toBe(1) // 整体是 AI 复盘，正常上传 YAF
    } finally {
      ;(globalThis as any).fetch = originalFetch
      delete (env as any).YAF_MCP_TOKEN
    }
  })
})
