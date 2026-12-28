import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  callCustomOpenAiChat,
  fetchCustomModels,
  normalizeModelsList,
  readCustomAiApiKey,
  resolveOpenAiUrls,
  saveCustomAiSettings
} from '../src/services/custom-ai'
import { requestAiReview } from '../src/services/discipline-jobs'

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

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare(
      "DELETE FROM app_config WHERE config_key IN ('custom_ai_settings','custom_ai_api_key','discipline_ai_usage')"
    )
  ])
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete (env as any).AI
})

describe('OpenAI 兼容自定义模型接口', () => {
  it('normalizes IP:port, http/https, root, /v1 and full chat URLs', () => {
    expect(resolveOpenAiUrls('http://192.168.1.10:8000')).toEqual({
      baseUrl: 'http://192.168.1.10:8000/v1',
      chatUrl: 'http://192.168.1.10:8000/v1/chat/completions',
      modelsUrl: 'http://192.168.1.10:8000/v1/models'
    })
    expect(resolveOpenAiUrls('192.168.1.10:11434/v1/').chatUrl).toBe('http://192.168.1.10:11434/v1/chat/completions')
    expect(resolveOpenAiUrls('https://api.example.com/v1').modelsUrl).toBe('https://api.example.com/v1/models')
    expect(resolveOpenAiUrls('http://10.0.0.2:9000/custom/v1/chat/completions')).toEqual({
      baseUrl: 'http://10.0.0.2:9000/custom/v1',
      chatUrl: 'http://10.0.0.2:9000/custom/v1/chat/completions',
      modelsUrl: 'http://10.0.0.2:9000/custom/v1/models'
    })
    expect(resolveOpenAiUrls('https://mydomain.com/api/openai').chatUrl).toBe(
      'https://mydomain.com/api/openai/v1/chat/completions'
    )
    expect(() => resolveOpenAiUrls('')).toThrow('请填写自定义模型接口地址')
    expect(() => resolveOpenAiUrls('ftp://127.0.0.1:21')).toThrow('http:// 或 https://')
    expect(() => resolveOpenAiUrls('http://user:pass@127.0.0.1:8000/v1')).toThrow('内嵌账号密码')
  })

  it('encrypts API Key at rest, masks it in settings and /api/config, and enforces auth', async () => {
    // 未登录拒绝访问
    const unauth = await SELF.fetch('https://example.com/api/ai-models/settings')
    expect(unauth.status).toBe(401)

    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    const put = await SELF.fetch('https://example.com/api/ai-models/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        provider_mode: 'custom_first',
        base_url: 'http://192.168.1.50:8000/v1',
        models: ['m-one', 'm-two'],
        timeout_ms: 60_000,
        api_key: 'sk-live-supersecret-98765'
      })
    })
    expect(put.status).toBe(200)
    const saved = await put.json<any>()
    expect(saved.api_key_set).toBe(true)
    expect(saved.settings.provider_mode).toBe('custom_first')

    // 数据库里是 AES-GCM 密文，不是明文
    const rawRow = await env.DB.prepare(
      "SELECT config_value FROM app_config WHERE config_key='custom_ai_api_key'"
    ).first<any>()
    expect(rawRow.config_value).toMatch(/^enc\$v1\$/)
    expect(rawRow.config_value).not.toContain('sk-live-supersecret')

    // 接口与 /api/config 都不回显明文 Key
    const get = await SELF.fetch('https://example.com/api/ai-models/settings', { headers })
    const getBody = await get.json<any>()
    expect(getBody.api_key_masked).toBe('••••••••')
    expect(JSON.stringify(getBody)).not.toContain('sk-live-supersecret')

    const cfgAll = await SELF.fetch('https://example.com/api/config', { headers })
    const cfgRows = await cfgAll.json<any[]>()
    const cfgKeyRow = cfgRows.find((r) => r.config_key === 'custom_ai_api_key')
    expect(cfgKeyRow.config_value).toBe('••••••••')

    // 不传 api_key 更新模型列表不会覆盖已有 Key
    await saveCustomAiSettings(env, { models: ['m-one'] })
    expect(await readCustomAiApiKey(env)).toBe('sk-live-supersecret-98765')

    // 参数校验：仅自定义但没选模型时拒绝保存
    const bad = await SELF.fetch('https://example.com/api/ai-models/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider_mode: 'custom_only', base_url: 'http://1.2.3.4:8000/v1', models: [] })
    })
    expect(bad.status).toBe(400)
  })

  it('fetches /models with Bearer auth and caches results in KV (cache hit avoids second HTTP fetch)', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    await SELF.fetch('https://example.com/api/ai-models/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ base_url: 'http://10.10.0.8:8000/v1', api_key: 'local-key-123' })
    })

    let httpCalls = 0
    const seenHeaders: any[] = []
    const fetchImpl: typeof fetch = (async (_url: any, init: any) => {
      httpCalls += 1
      seenHeaders.push(init?.headers)
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'qwen2.5:14b' }, { id: 'deepseek-r1:8b' }, { id: 'qwen2.5:14b' }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as any

    const r1 = await fetchCustomModels(
      env as any,
      { base_url: 'http://10.10.0.8:8000/v1', refresh: true },
      { fetchImpl }
    )
    expect(r1.models).toEqual(['qwen2.5:14b', 'deepseek-r1:8b'])
    expect(r1.from_cache).toBe(false)
    expect(seenHeaders[0].Authorization).toBe('Bearer local-key-123')

    // 不强刷：第二次命中 KV 缓存，不再请求接口
    const r2 = await fetchCustomModels(
      env as any,
      { base_url: 'http://10.10.0.8:8000/v1', refresh: false },
      { fetchImpl }
    )
    expect(r2.from_cache).toBe(true)
    expect(httpCalls).toBe(1)

    // 强刷：绕过 KV 缓存重新请求
    await fetchCustomModels(env as any, { base_url: 'http://10.10.0.8:8000/v1', refresh: true }, { fetchImpl })
    expect(httpCalls).toBe(2)

    // 401 鉴权错误提示清晰
    const failFetch: typeof fetch = (async () => new Response('unauthorized', { status: 401 })) as any
    await expect(
      fetchCustomModels(
        env as any,
        { base_url: 'http://10.10.0.8:8000/v1', api_key: 'bad', refresh: true },
        { fetchImpl: failFetch }
      )
    ).rejects.toThrow('401')
  })

  it('calls OpenAI /chat/completions with real timeout abort and parses usage/content', async () => {
    let seenUrl = ''
    let seenBody: any = null
    const okFetch: typeof fetch = (async (url: any, init: any) => {
      seenUrl = String(url)
      seenBody = JSON.parse(String(init.body))
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '<think>想一下</think>{"ok":true,"verdict":"good"}' } }],
          usage: { prompt_tokens: 120, completion_tokens: 25 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as any

    const res = await callCustomOpenAiChat(env, 'my-model', 'sys', 'user', {
      maxTokens: 500,
      timeoutMs: 5000,
      baseUrlOverride: 'http://127.0.0.1:8080/v1',
      apiKeyOverride: '',
      fetchImpl: okFetch
    })
    expect(seenUrl).toBe('http://127.0.0.1:8080/v1/chat/completions')
    expect(seenBody.model).toBe('my-model')
    expect(seenBody.stream).toBe(false)
    expect(res.tokensIn).toBe(120)
    expect(res.tokensOut).toBe(25)
    expect(res.estimated).toBe(false)

    // 超时真正中止 fetch（AbortSignal 触发 reject）
    let abortedSignal = false
    const slowFetch: typeof fetch = ((_url: any, init: any) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          abortedSignal = true
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
        })
      })) as any

    await expect(
      callCustomOpenAiChat(env, 'slow', 's', 'u', {
        maxTokens: 100,
        timeoutMs: 40,
        baseUrlOverride: 'http://127.0.0.1:1/v1',
        fetchImpl: slowFetch
      })
    ).rejects.toThrow('超时')
    expect(abortedSignal).toBe(true)
  })

  it('respects provider_mode order across custom multi-model list and CF fallback with 0 custom Neurons', async () => {
    const cookie = await setupOwner()
    await SELF.fetch('https://example.com/api/ai-models/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        provider_mode: 'custom_first',
        base_url: 'http://192.168.1.20:8000/v1',
        models: ['custom-a', 'custom-b'],
        timeout_ms: 15_000
      })
    })

    const calledModels: string[] = []
    ;(env as any).AI = {
      run: async (model: string) => {
        calledModels.push('CF:' + model)
        return { response: JSON.stringify({ ok: 'from-cf' }), usage: { prompt_tokens: 50, completion_tokens: 10 } }
      }
    }

    vi.stubGlobal('fetch', async (_url: any, init: any) => {
      const body = JSON.parse(String(init.body))
      calledModels.push('CUSTOM:' + body.model)
      if (body.model === 'custom-a') return new Response('model offline', { status: 503 })
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ ok: 'from-custom-b' }) } }],
          usage: { prompt_tokens: 80, completion_tokens: 20 }
        }),
        { status: 200 }
      )
    })

    const r1 = await requestAiReview(env as any, 'sys', 'user', { isValid: (raw) => Boolean((raw as any)?.ok) })
    expect(r1.raw).toEqual({ ok: 'from-custom-b' })
    expect(r1.model).toBe('custom-b（自定义）')
    expect(calledModels).toEqual(['CUSTOM:custom-a', 'CUSTOM:custom-b']) // custom-a 503 后切 custom-b，没调 CF

    // 两个自定义全失败 -> 回退 CF 模型
    calledModels.length = 0
    vi.stubGlobal('fetch', async () => new Response('down', { status: 500 }))
    const r2 = await requestAiReview(env as any, 'sys', 'user', { isValid: (raw) => Boolean((raw as any)?.ok) })
    expect(r2.raw).toEqual({ ok: 'from-cf' })
    expect(calledModels.some((c) => c.startsWith('CF:'))).toBe(true)

    // custom_only：只用自定义模型，0 Neurons 消耗，第一个成功即停
    await SELF.fetch('https://example.com/api/ai-models/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ provider_mode: 'custom_only' })
    })
    await env.DB.prepare("DELETE FROM app_config WHERE config_key='discipline_ai_usage'").run()
    calledModels.length = 0
    vi.stubGlobal('fetch', async (_url: any, init: any) => {
      const b = JSON.parse(String(init.body))
      calledModels.push('CUSTOM:' + b.model)
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":"pure"}' } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 }
        }),
        { status: 200 }
      )
    })
    const r3 = await requestAiReview(env as any, 'sys', 'user', { isValid: (raw) => Boolean((raw as any)?.ok) })
    expect(r3.raw).toEqual({ ok: 'pure' })
    expect(calledModels).toEqual(['CUSTOM:custom-a']) // custom_only 下第一个成功即返回，绝不动 CF
    const usageRow2 = await env.DB.prepare(
      "SELECT config_value FROM app_config WHERE config_key='discipline_ai_usage'"
    ).first<any>()
    const day2 = Object.values(JSON.parse(usageRow2.config_value).days)[0] as any
    expect(day2.neurons).toBe(0)
    expect(day2.success_calls).toBe(1)

    // cf_only 模式完全不碰自定义 HTTP
    await SELF.fetch('https://example.com/api/ai-models/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ provider_mode: 'cf_only' })
    })
    vi.stubGlobal('fetch', async () => {
      throw new Error('不应请求自定义 HTTP')
    })
    calledModels.length = 0
    const r4 = await requestAiReview(env as any, 'sys', 'user', { isValid: (raw) => Boolean((raw as any)?.ok) })
    expect(r4.raw).toEqual({ ok: 'from-cf' })
    expect(calledModels[0]).toMatch(/^CF:/)
  })
})
