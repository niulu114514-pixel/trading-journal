import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../app-types'
import { ZodError } from 'zod'
import { renderPushWebhook } from '../lib/push-template'
import {
  clearPushLogs,
  executePushToChannels,
  normalizePushChannel,
  pushChannelInputSchema,
  readPushChannels,
  readPushLogs,
  savePushChannels,
  sendOnePushChannel
} from '../services/push'

function zodMessage(error: unknown, fallback: string): string {
  if (error instanceof ZodError) return error.issues[0]?.message || fallback
  return error instanceof Error ? error.message : fallback
}

export function registerPushRoutes(app: Hono<AppEnv>): void {
  // 挂在鉴权中间件之后，全部要求登录。

  app.get('/api/push/settings', async (c) => {
    const channels = await readPushChannels(c.env.DB, c.env.CONFIG_ENCRYPTION_KEY || '')
    return c.json({ channels }, 200, { 'Cache-Control': 'no-store' })
  })

  app.put('/api/push/settings', async (c) => {
    const raw = await c.req.json().catch(() => ({}))
    try {
      const channels = await savePushChannels(c.env, raw)
      return c.json({ channels }, 200, { 'Cache-Control': 'no-store' })
    } catch (error) {
      return c.json({ error: zodMessage(error, '推送配置保存失败') }, 400)
    }
  })

  // 免保存测试：直接传编辑器中的渠道草稿（或传 channel_id 测已保存渠道）发一条测试消息
  app.post('/api/push/test', async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, any>
    let channel = null
    try {
      if (raw.channel && typeof raw.channel === 'object') {
        const parsed = pushChannelInputSchema.parse(raw.channel)
        channel = normalizePushChannel(parsed)
      } else if (raw.channel_id) {
        const list = await readPushChannels(c.env.DB, c.env.CONFIG_ENCRYPTION_KEY || '')
        const found = list.find((item) => item.id === String(raw.channel_id))
        if (!found) return c.json({ error: '未找到该推送渠道' }, 404)
        channel = found
      } else {
        return c.json({ error: '请提供要测试的渠道配置' }, 400)
      }

      const sampleTitle = String(raw.title || '交易日志推送测试').slice(0, 200)
      const sampleBody = String(raw.body || '如果你看到这条消息，说明自定义 Webhook 推送配置已生效！').slice(0, 2000)
      const result = await sendOnePushChannel(
        channel,
        { title: sampleTitle, body: sampleBody, level: 'info', event: 'test' },
        'test'
      )

      // 渲染预览（敏感请求头的值打码回显，避免前端展示 Authorization 全量 token 截图外泄）
      let renderedPreview: Record<string, unknown> | null = null
      try {
        const now = new Date(Date.now() + 8 * 3600_000).toISOString().replace('T', ' ').slice(0, 19)
        const rendered = renderPushWebhook(channel, {
          title: sampleTitle,
          body: sampleBody,
          text: `${sampleTitle}\n${sampleBody}`,
          level: 'info',
          event: 'test',
          time: now,
          date: now.slice(0, 10)
        })
        const safeHeaders: Record<string, string> = {}
        for (const [k, v] of Object.entries(rendered.headers)) {
          safeHeaders[k] =
            /authorization|token|key|secret|cookie/i.test(k) && v.length > 8 ? `${v.slice(0, 4)}***（已隐藏）` : v
        }
        renderedPreview = {
          url: rendered.url.replace(/([?&](?:key|token|access_token)=)[^&]+/gi, '$1***'),
          method: rendered.method,
          headers: safeHeaders,
          body: rendered.body ? rendered.body.slice(0, 1500) : ''
        }
      } catch {
        renderedPreview = null
      }

      return c.json(
        {
          ok: result.ok,
          status: result.status,
          latency_ms: result.latency_ms,
          error: result.error || null,
          response_preview: result.response_preview || '',
          rendered: renderedPreview
        },
        200,
        { 'Cache-Control': 'no-store' }
      )
    } catch (error) {
      return c.json({ error: zodMessage(error, '测试失败，请检查渠道配置') }, 400)
    }
  })

  // 手动立即推送：向指定渠道发送用户填写的标题与正文
  app.post('/api/push/send', async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, any>
    const title = String(raw.title || '')
      .trim()
      .slice(0, 200)
    const body = String(raw.body || '').slice(0, 8000)
    const channelIds = Array.isArray(raw.channel_ids) ? raw.channel_ids.map((x) => String(x)) : []
    if (!title && !body) return c.json({ error: '请至少填写标题或正文' }, 400)
    if (!channelIds.length) return c.json({ error: '请至少勾选一个接收渠道' }, 400)

    const all = await readPushChannels(c.env.DB, c.env.CONFIG_ENCRYPTION_KEY || '')
    const targets = all.filter((ch) => ch.enabled && channelIds.includes(ch.id))
    if (!targets.length) return c.json({ error: '所选渠道均不存在或已停用，请先启用渠道' }, 400)

    const results = await executePushToChannels(
      c.env,
      targets,
      { title: title || '手动推送', body, level: 'info', event: 'manual' },
      { eventKey: 'manual' }
    )
    return c.json({ ok: results.every((r) => r.ok), results }, 200, { 'Cache-Control': 'no-store' })
  })

  app.get('/api/push/logs', async (c) => {
    return c.json({ logs: await readPushLogs(c.env.DB) }, 200, { 'Cache-Control': 'no-store' })
  })

  app.delete('/api/push/logs', async (c) => {
    await clearPushLogs(c.env.DB)
    return c.json({ success: true })
  })
}
