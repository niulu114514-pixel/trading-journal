import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PUSH_TEMPLATE_PRESETS } from '../src/lib/push-presets'
import { renderFormTemplate, renderJsonTemplate, renderPushWebhook, renderUrlTemplate } from '../src/lib/push-template'
import { dispatchPushEvent, executePushToChannels, readPushChannels } from '../src/services/push'
import { executeScheduledTaskRun } from '../src/services/scheduler-runner'
import { normalizeTaskParams } from '../src/services/scheduler'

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
    env.DB.prepare('DELETE FROM scheduled_task_runs'),
    env.DB.prepare('DELETE FROM scheduled_tasks'),
    env.DB.prepare('DELETE FROM discipline_reviews'),
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare("DELETE FROM app_config WHERE config_key IN ('push_settings','push_logs','discipline_settings')")
  ])
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete (env as any).AI
})

const sampleCtx = {
  title: '纪律复盘 12-28：较差',
  body: '第一行含 "引号" 和 \\反斜杠\\ & 符号\n第二行 😀 中文',
  text: '纪律复盘 12-28：较差\n第一行含 "引号" 和 \\反斜杠\\ & 符号\n第二行 😀 中文',
  level: 'warning',
  event: 'review',
  time: '2026-12-29 08:00:00',
  date: '2026-12-29'
}

describe('Webhook 模板引擎（JSON 防转义 / URL / Form）', () => {
  it('JSON 模板在引号内外均正确转义，复杂字符解析后精确还原', () => {
    const tpl =
      '{"msgtype":"text","text":{"content":"{{text}}"},"title":"{{title}}","nested":{"body":"{{body}}"},"extra":"prefix-{{title}}-end","n":"{{date}}"}'
    const out = renderJsonTemplate(tpl, sampleCtx)
    const parsed = JSON.parse(out)
    expect(parsed.text.content).toBe(`${sampleCtx.title}\n${sampleCtx.body}`)
    expect(parsed.title).toBe(sampleCtx.title)
    expect(parsed.nested.body).toBe(sampleCtx.body)
    expect(parsed.extra).toBe(`prefix-${sampleCtx.title}-end`)

    // 引号外的变量也保证生成合法 JSON
    const outside = renderJsonTemplate('{"raw": {{body}}}', sampleCtx)
    expect(JSON.parse(outside).raw).toBe(sampleCtx.body)
    expect(() => renderJsonTemplate('{"a": }', sampleCtx)).toThrow('JSON 模板语法错误')
  })

  it('URL 变量统一编码防止注入额外查询参数，GET 不携带 body', () => {
    const url = renderUrlTemplate('https://api.day.app/{{title}}/{{body}}?t={{title}}', {
      ...sampleCtx,
      title: 'a&b=c? 空格'
    })
    expect(url).not.toContain('a&b=c')
    expect(url).toContain('a%26b%3Dc%3F%20%E7%A9%BA%E6%A0%BC')

    const req = renderPushWebhook(
      {
        url,
        method: 'GET',
        body_type: 'json',
        headers: [{ key: 'X-Test', value: '{{date}}' }],
        body_template: '{"a":1}'
      },
      sampleCtx
    )
    expect(req.method).toBe('GET')
    expect(req.body).toBeUndefined()
    expect(req.headers['X-Test']).toBe('2026-12-29')
  })

  it('Form 模板对变量值做 URL 编码，保留键值结构', () => {
    const form = renderFormTemplate('title={{title}}&desp={{body}}', sampleCtx)
    expect(form.startsWith('title=')).toBe(true)
    expect(form).toContain('&desp=')
    const params = new URLSearchParams(form)
    expect(params.get('title')).toBe(sampleCtx.title)
    expect(params.get('desp')).toBe(sampleCtx.body)
  })

  it('全部内置平台预设模板均可成功渲染且 JSON 语法合法', () => {
    for (const p of PUSH_TEMPLATE_PRESETS) {
      const rendered = renderPushWebhook(
        {
          url: 'https://hook.example.com/test',
          method: p.method,
          body_type: p.body_type,
          headers: p.headers,
          body_template: p.body_template
        },
        sampleCtx
      )
      if (p.body_type === 'json') expect(() => JSON.parse(rendered.body!)).not.toThrow()
      if (p.body_type === 'text') expect(rendered.body!.length).toBeGreaterThan(0)
    }
  })
})

describe('推送设置加密存储、测试、手动发送与事件订阅', () => {
  it('保存渠道后 D1 内为 AES-GCM 密文且 /api/config 掩码保护，接口可解密还原', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    const bad = await SELF.fetch('https://example.com/api/push/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ channels: [{ name: 'x', url: 'ftp://1.2.3.4/h', method: 'POST', body_type: 'json' }] })
    })
    expect(bad.status).toBe(400)

    const save = await SELF.fetch('https://example.com/api/push/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        channels: [
          {
            name: '我的服务',
            url: 'http://192.168.1.10:9000/hook?key=supersecret',
            method: 'POST',
            body_type: 'json',
            headers: [{ key: 'Authorization', value: 'Bearer token123' }],
            body_template: '{"msg":"{{text}}"}',
            timeout_ms: 8000,
            events: ['review']
          }
        ]
      })
    })
    expect(save.status).toBe(200)

    const row = await env.DB.prepare(
      "SELECT config_value FROM app_config WHERE config_key='push_settings'"
    ).first<any>()
    expect(String(row.config_value).startsWith('enc$v1$')).toBe(true)
    expect(String(row.config_value)).not.toContain('supersecret')

    const cfgAll = await (await SELF.fetch('https://example.com/api/config', { headers })).json<any>()
    const maskedRow = cfgAll.find((r: any) => r.config_key === 'push_settings')
    expect(maskedRow.config_value).toBe('••••••••')

    const got = await (await SELF.fetch('https://example.com/api/push/settings', { headers })).json<any>()
    expect(got.channels).toHaveLength(1)
    expect(got.channels[0].url).toContain('key=supersecret')
    expect(got.channels[0].headers[0].value).toBe('Bearer token123')

    // 模拟前端启停开关/删除把 GET 返回的完整对象（含 created_at/updated_at）传回 PUT 保存
    const toggleRes = await SELF.fetch('https://example.com/api/push/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ channels: got.channels.map((c: any) => ({ ...c, enabled: false })) })
    })
    expect(toggleRes.status).toBe(200)
    expect((await toggleRes.json<any>()).channels[0].enabled).toBe(false)
  })

  it('免保存测试识别平台 HTTP 200 内的业务错误码，手动推送记录历史并脱敏 query key', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    const fetchCalls: Array<{ url: string; init: any }> = []
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('push-e2e.test')) {
        fetchCalls.push({ url, init })
        if (url.includes('bizfail')) {
          return new Response(JSON.stringify({ errcode: 40001, errmsg: 'invalid secret' }), { status: 200 })
        }
        if (url.includes('httpfail')) {
          return new Response('internal error token=abcdef', { status: 500 })
        }
        return new Response(JSON.stringify({ ok: true, echo: JSON.parse(String(init?.body || '{}')) }), { status: 200 })
      }
      return new Response('not mocked', { status: 404 })
    })

    // 业务错误测试
    const tBiz = await (
      await SELF.fetch('https://example.com/api/push/test', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          channel: {
            name: '企业微信测试',
            url: 'https://push-e2e.test/bizfail',
            method: 'POST',
            body_type: 'json',
            body_template: '{"msgtype":"text","text":{"content":"{{text}}"}}'
          }
        })
      })
    ).json<any>()
    expect(tBiz.ok).toBe(false)
    expect(tBiz.status).toBe(200)
    expect(tBiz.error).toContain('invalid secret')

    // 保存两个渠道做手动发送
    await SELF.fetch('https://example.com/api/push/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        channels: [
          {
            name: '好渠道',
            url: 'https://push-e2e.test/ok?key=topsecret123',
            method: 'POST',
            body_type: 'json',
            body_template: '{"title":"{{title}}","body":"{{body}}"}'
          },
          {
            name: '坏渠道',
            url: 'https://push-e2e.test/httpfail?key=tokensecret',
            method: 'POST',
            body_type: 'json',
            body_template: '{}'
          }
        ]
      })
    })
    const chs = (await (await SELF.fetch('https://example.com/api/push/settings', { headers })).json<any>()).channels
    const send = await (
      await SELF.fetch('https://example.com/api/push/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '手动标题', body: '手动正文\n第二行', channel_ids: chs.map((c: any) => c.id) })
      })
    ).json<any>()
    expect(send.results).toHaveLength(2)
    expect(send.results[0].ok).toBe(true)
    expect(send.results[1].ok).toBe(false)

    const logs = (await (await SELF.fetch('https://example.com/api/push/logs', { headers })).json<any>()).logs
    expect(logs).toHaveLength(2)
    // 失败 HTTP 错误文本中的 token=abcdef 脱敏
    const failedLog = logs.find((l: any) => !l.ok)
    expect(failedLog.error).toContain('HTTP 500')
    expect(JSON.stringify(logs)).not.toContain('abcdef')

    // 确认发给好渠道的 JSON body 包含完整换行正文
    const okCall = fetchCalls.find((c) => c.url.includes('/ok'))
    expect(JSON.parse(String(okCall!.init.body)).body).toBe('手动正文\n第二行')

    await SELF.fetch('https://example.com/api/push/logs', { method: 'DELETE', headers })
    expect((await (await SELF.fetch('https://example.com/api/push/logs', { headers })).json<any>()).logs).toHaveLength(
      0
    )
  })

  it('事件分发按订阅过滤并尊重停用状态，同一 dedupeKey 自动去重不重复推送', async () => {
    const hits: string[] = []
    vi.stubGlobal('fetch', async (input: any) => {
      const url = typeof input === 'string' ? input : input.url
      hits.push(url)
      return new Response('{"ok":true}', { status: 200 })
    })

    await saveChannelsDirect([
      { id: 'ch-review', name: '复盘渠道', enabled: true, url: 'https://push-e2e.test/a', events: ['review'] },
      {
        id: 'ch-off',
        name: '停用渠道',
        enabled: false,
        url: 'https://push-e2e.test/b',
        events: ['review', 'reminder']
      },
      { id: 'ch-rem', name: '提醒渠道', enabled: true, url: 'https://push-e2e.test/c', events: ['reminder'] }
    ])

    const r1 = await dispatchPushEvent(env as any, 'review', { title: '复盘完成', body: '内容' }, { dedupeKey: 'dk-1' })
    expect(r1).toHaveLength(1)
    expect(r1[0].channel_id).toBe('ch-review')
    expect(hits).toEqual(['https://push-e2e.test/a'])

    // 第二次相同 dedupeKey 不重复请求外部接口
    const r2 = await dispatchPushEvent(env as any, 'review', { title: '复盘完成', body: '内容' }, { dedupeKey: 'dk-1' })
    expect(r2[0].skipped).toBe(true)
    expect(hits).toHaveLength(1)

    // 指定 channelIds 时即使渠道未订阅 reminder 也会收到（如定时提醒任务明确指定）
    const r3 = await dispatchPushEvent(
      env as any,
      'reminder',
      { title: '喝水', body: '起身' },
      { channelIds: ['ch-rem', 'ch-review'] }
    )
    expect(r3).toHaveLength(2)
    expect(hits).toHaveLength(3)
  })
})

async function saveChannelsDirect(list: any[]) {
  await savePushChannelsDirectForTest(list)
}

async function savePushChannelsDirectForTest(list: any[]) {
  const { savePushChannels } = await import('../src/services/push')
  const full = list.map((x, i) => ({
    url: x.url,
    method: 'POST',
    body_type: 'json',
    body_template: '{"title":"{{title}}","text":"{{text}}"}',
    headers: [],
    timeout_ms: 5000,
    preset: 'generic_json',
    enabled: true,
    events: [],
    ...x,
    name: x.name || `渠道${i}`
  }))
  await savePushChannels(env as any, { channels: full })
}

describe('复盘完成与定时任务自动推送联动', () => {
  it('normalizeTaskParams 清洗 push_channel_ids，定时提醒执行推送到指定渠道', async () => {
    const cookie = await setupOwner()
    const cleaned = normalizeTaskParams('reminder', '测试提醒', {
      push_channel_ids: ['ch-1', 'ch-1', 'bad id with space', '', 'ch-2']
    })
    expect(cleaned.push_channel_ids).toEqual(['ch-1', 'ch-2'])

    const hits: Array<{ url: string; body: any }> = []
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.startsWith('https://push-e2e.test')) {
        hits.push({ url, body: JSON.parse(String(init?.body || '{}')) })
        return new Response('{"ok":true}', { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })

    await savePushChannelsDirectForTest([
      { id: 'ch-chosen', name: '指定渠道', enabled: true, url: 'https://push-e2e.test/chosen', events: [] },
      {
        id: 'ch-subscribed',
        name: '订阅渠道',
        enabled: true,
        url: 'https://push-e2e.test/subscribed',
        events: ['reminder']
      },
      { id: 'ch-other', name: '不相关渠道', enabled: true, url: 'https://push-e2e.test/other', events: ['review'] }
    ])

    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    const nowSec = Math.floor(Date.now() / 1000)
    // 1) 指定 push_channel_ids：只有指定渠道收到
    const create1 = await SELF.fetch('https://example.com/api/scheduler/tasks', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'reminder',
        name: '指定渠道提醒',
        schedule_type: 'once',
        run_at: nowSec + 600,
        enabled: true,
        params: { title: '指定提醒标题', body: '正文 {{date}}', push_channel_ids: ['ch-chosen'] }
      })
    })
    const task1 = (await create1.json<any>()).task
    await env.DB.prepare(
      "INSERT INTO scheduled_task_runs (id, task_id, task_name, task_type, trigger_kind, scheduled_for, status, run_key, snapshot_json) VALUES ('run-rem-1', ?, ?, 'reminder', 'manual', ?, 'queued', 'rk-rem-1', ?)"
    )
      .bind(task1.id, task1.name, nowSec, JSON.stringify({ type: 'reminder', name: task1.name, params: task1.params }))
      .run()
    const res1 = await executeScheduledTaskRun(env as any, 'run-rem-1')
    expect(res1.status).toBe('completed')
    expect(hits.map((h) => h.url)).toEqual(['https://push-e2e.test/chosen'])
    expect(hits[0].body.title).toBe('指定提醒标题')
    expect(hits[0].body.text).toContain('正文 ')

    // 2) 未指定 push_channel_ids：推给订阅 reminder 的「订阅渠道」
    hits.length = 0
    await env.DB.prepare(
      "INSERT INTO scheduled_task_runs (id, task_id, task_name, task_type, trigger_kind, scheduled_for, status, run_key, snapshot_json) VALUES ('run-rem-2', ?, ?, 'reminder', 'manual', ?, 'queued', 'rk-rem-2', ?)"
    )
      .bind(
        task1.id,
        task1.name,
        nowSec,
        JSON.stringify({
          type: 'reminder',
          name: task1.name,
          params: { title: '订阅提醒', body: 'b', push_channel_ids: [] }
        })
      )
      .run()
    const res2 = await executeScheduledTaskRun(env as any, 'run-rem-2')
    expect(res2.status).toBe('completed')
    expect(hits.map((h) => h.url)).toEqual(['https://push-e2e.test/subscribed'])
  })

  it('AI 日评成功完成后自动向订阅 review 的渠道推送评级与明日规则，兜底与重跑去重正常', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ai_review_enabled: true, auto_upload_note: false })
    })

    await savePushChannelsDirectForTest([
      {
        id: 'ch-review-evt',
        name: '复盘推送群',
        enabled: true,
        url: 'https://push-e2e.test/review-hook',
        events: ['review']
      }
    ])

    const webhookPayloads: any[] = []
    ;(env as any).AI = {
      run: async (_model: string, params: any) => {
        const user = JSON.parse(params.messages[1].content)
        if (user.batch_ids) {
          return {
            response: JSON.stringify({
              trades: user.batch_ids.map((id: number) => ({
                trade_id: id,
                verdict: 'good',
                issues: [],
                comment: '本笔按计划开仓止损止盈，手数平稳，执行合规继续保持。'
              }))
            })
          }
        }
        return {
          response: JSON.stringify({
            summary: '今日按计划执行，未出现冲动交易。',
            verdict: '合规',
            problems: [],
            tomorrow_rules: ['每10分钟最多开2笔，超出暂停20分钟'],
            cooling_line: '稳住节奏。',
            rule_checks: []
          })
        }
      }
    }

    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.startsWith('https://push-e2e.test')) {
        webhookPayloads.push(JSON.parse(String(init?.body || '{}')))
        return new Response('{"errcode":0}', { status: 200 })
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"values":[]}' }] } }),
        { status: 200 }
      )
    })

    const date = '2026-12-22'
    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        direction: '多',
        lots: 0.1,
        entry_time: `${date} 09:00:00`,
        exit_time: `${date} 09:05:00`,
        return_amount: 50
      })
    })

    const res = await SELF.fetch('https://example.com/api/discipline/reviews', {
      method: 'POST',
      headers,
      body: JSON.stringify({ date })
    })
    expect(res.status).toBe(200)
    expect(webhookPayloads).toHaveLength(1)
    expect(webhookPayloads[0].title).toContain(`纪律复盘 ${date}`)
    expect(webhookPayloads[0].text).toContain('明日规则')
    expect(webhookPayloads[0].text).toContain('合规')
  })
})
