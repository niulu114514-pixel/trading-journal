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
    expect(body1.critique.comment).toContain('77秒')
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
