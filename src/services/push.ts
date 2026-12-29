import { z } from 'zod'
import type { Bindings } from '../app-types'
import { formatBeijingTimestamp } from '../lib/discipline'
import {
  getPushPreset,
  PUSH_EVENT_VALUES,
  type PushChannelConfig,
  type PushEventType,
  type PushHeaderItem
} from '../lib/push-presets'
import { renderPushWebhook, type PushTemplateContext } from '../lib/push-template'
import { decryptConfigValue, encryptConfigValue } from './config'

export const PUSH_SETTINGS_CONFIG_KEY = 'push_settings'
export const PUSH_LOGS_CONFIG_KEY = 'push_logs'
const MAX_CHANNELS = 20
const MAX_LOGS = 80

const headerItemSchema = z.object({
  key: z.string().max(120),
  value: z.string().max(1000)
})

export const pushChannelInputSchema = z
  .object({
    id: z.string().max(80).optional(),
    name: z.string().trim().min(1, '请填写渠道名称').max(60, '渠道名称最长 60 字'),
    enabled: z.boolean().optional(),
    url: z.string().trim().min(1, '请填写 Webhook 地址').max(1500, 'Webhook 地址过长'),
    method: z.enum(['POST', 'GET', 'PUT']),
    body_type: z.enum(['json', 'form', 'text']),
    headers: z.array(headerItemSchema).max(20, '请求头最多 20 条').optional(),
    body_template: z.string().max(8000, 'Body 模板最长 8000 字符').default(''),
    timeout_ms: z.number().int().min(3000).max(30_000).optional(),
    events: z
      .array(z.enum(['reminder', 'review', 'backup', 'task_failed']))
      .max(4)
      .optional(),
    preset: z.string().max(40).optional(),
    created_at: z.string().max(40).optional(),
    updated_at: z.string().max(40).optional()
  })
  .strict()

export const pushChannelsSaveSchema = z.object({
  channels: z.array(pushChannelInputSchema).max(MAX_CHANNELS, `最多创建 ${MAX_CHANNELS} 个推送渠道`)
})

export interface PushLogItem {
  id: string
  channel_id: string
  channel_name: string
  event: string
  title: string
  ok: boolean
  status: number
  latency_ms: number
  response_preview: string
  error: string
  dedupe_key?: string
  created_at: string
}

export interface PushDeliveryResult {
  channel_id: string
  channel_name: string
  ok: boolean
  skipped?: boolean
  status: number
  latency_ms: number
  error?: string
  response_preview?: string
}

export interface PushMessage {
  title: string
  body: string
  level?: 'info' | 'success' | 'warning' | 'error'
  event?: string
  origin?: string
}

function nowBeijing(): string {
  return formatBeijingTimestamp(new Date().toISOString())
}

/** 日志与错误信息脱敏：抹掉 URL query（常含 key/token）与超长响应体，不记录请求头值。 */
export function sanitizePushText(text: string, maxLen = 240): string {
  return String(text || '')
    .replace(/(https?:\/\/[^\s?]+)\?[^\s"'<>]+/gi, '$1?***')
    .replace(/([?&](?:key|token|access_token|secret)=)[^&\s]+/gi, '$1***')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*["']?)[^\s"',}]+/gi, '$1***')
    .replace(/((?:authorization)\s*[=:]\s*["']?(?:Bearer\s+)?)[^\s"',}]+/gi, '$1***')
    .slice(0, maxLen)
}

export function validateWebhookBaseUrl(url: string): string {
  const clean = String(url || '').trim()
  if (!clean) throw new Error('请填写 Webhook 地址')
  // 模板渲染前校验：把 {{...}} 变量占位符临时替换成合法字符，确认协议与主机合法
  const probe = clean.replace(/\{\{[^}]*\}\}/g, 'probe')
  let u: URL
  try {
    u = new URL(probe)
  } catch {
    throw new Error('Webhook 地址格式不正确，需为完整 URL')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Webhook 地址需以 http:// 或 https:// 开头（支持 IP:端口）')
  }
  return clean.slice(0, 1500)
}

export function normalizePushChannel(
  input: z.infer<typeof pushChannelInputSchema>,
  existing?: PushChannelConfig | null
): PushChannelConfig {
  const now = new Date().toISOString()
  const url = validateWebhookBaseUrl(input.url)
  const headers: PushHeaderItem[] = []
  const seenHeader = new Set<string>()
  for (const h of input.headers || []) {
    const key = String(h.key || '').trim()
    if (!key) continue
    if (!/^[!-~]+$/.test(key)) throw new Error(`请求头名称「${key.slice(0, 20)}」含有非法字符`)
    const lk = key.toLowerCase()
    if (seenHeader.has(lk)) continue
    seenHeader.add(lk)
    headers.push({ key: key.slice(0, 120), value: String(h.value ?? '').slice(0, 1000) })
  }
  const events = [...new Set(input.events || [])].filter((e): e is PushEventType =>
    (PUSH_EVENT_VALUES as string[]).includes(e)
  )
  return {
    id: existing?.id || input.id || crypto.randomUUID(),
    name: input.name.trim().slice(0, 60),
    enabled: input.enabled !== undefined ? input.enabled : (existing?.enabled ?? true),
    url,
    method: input.method,
    body_type: input.body_type,
    headers,
    body_template: String(input.body_template ?? ''),
    timeout_ms: input.timeout_ms ?? existing?.timeout_ms ?? 10_000,
    events,
    preset: input.preset || existing?.preset || getPushPreset('generic_json').key,
    created_at: existing?.created_at || now,
    updated_at: now
  }
}

async function readRawConfigValue(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT config_value FROM app_config WHERE config_key=?')
    .bind(key)
    .first<{ config_value: string }>()
  return row?.config_value ?? null
}

async function writeRawConfigValue(db: D1Database, key: string, value: string, description: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO app_config (config_key, config_value, description, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, description=excluded.description, updated_at=datetime('now')`
    )
    .bind(key, value, description)
    .run()
}

export async function readPushChannels(db: D1Database, encryptionKey: string): Promise<PushChannelConfig[]> {
  const raw = await readRawConfigValue(db, PUSH_SETTINGS_CONFIG_KEY)
  if (!raw) return []
  let plain = raw
  if (raw.startsWith('enc$v1$')) {
    try {
      plain = await decryptConfigValue(encryptionKey, PUSH_SETTINGS_CONFIG_KEY, raw)
    } catch {
      return []
    }
  }
  try {
    const parsed = JSON.parse(plain)
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.channels) ? parsed.channels : []
    return list.filter((x: any) => x && typeof x === 'object' && typeof x.url === 'string')
  } catch {
    return []
  }
}

export async function savePushChannels(
  env: Pick<Bindings, 'DB' | 'CONFIG_ENCRYPTION_KEY'>,
  input: unknown
): Promise<PushChannelConfig[]> {
  const parsed = pushChannelsSaveSchema.parse(input)
  const current = await readPushChannels(env.DB, env.CONFIG_ENCRYPTION_KEY || '')
  const seenIds = new Set<string>()
  const next: PushChannelConfig[] = []
  for (const item of parsed.channels) {
    const existing = item.id ? current.find((c) => c.id === item.id) || null : null
    const normalized = normalizePushChannel(item, existing)
    if (seenIds.has(normalized.id)) normalized.id = crypto.randomUUID()
    seenIds.add(normalized.id)
    next.push(normalized)
  }
  const json = JSON.stringify(next)
  const stored = env.CONFIG_ENCRYPTION_KEY
    ? await encryptConfigValue(env.CONFIG_ENCRYPTION_KEY, PUSH_SETTINGS_CONFIG_KEY, json)
    : json
  await writeRawConfigValue(env.DB, PUSH_SETTINGS_CONFIG_KEY, stored, '消息推送渠道配置（AES-GCM 加密）')
  return next
}

export async function readPushLogs(db: D1Database): Promise<PushLogItem[]> {
  const raw = await readRawConfigValue(db, PUSH_LOGS_CONFIG_KEY)
  if (!raw) return []
  try {
    const list = JSON.parse(raw)
    return Array.isArray(list) ? list.slice(0, MAX_LOGS) : []
  } catch {
    return []
  }
}

export async function clearPushLogs(db: D1Database): Promise<void> {
  await writeRawConfigValue(db, PUSH_LOGS_CONFIG_KEY, '[]', '消息推送历史记录（最多保留 80 条）')
}

/** 部分平台（企业微信/钉钉/飞书/Telegram）HTTP 200 也会在 JSON 里返回业务错误码，需一并识别。 */
export function detectPlatformBusinessError(responseText: string): string | null {
  const text = String(responseText || '').trim()
  if (!text || (!text.startsWith('{') && !text.startsWith('['))) return null
  try {
    const obj = JSON.parse(text)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    if ('errcode' in obj && Number(obj.errcode) !== 0) {
      return String(obj.errmsg || obj.error_message || `平台错误码 ${obj.errcode}`)
    }
    if (obj.ok === false) {
      return String(obj.description || '接口返回 ok=false')
    }
    return null
  } catch {
    return null
  }
}

export async function sendOnePushChannel(
  channel: PushChannelConfig,
  message: PushMessage,
  eventKey: string
): Promise<PushDeliveryResult> {
  const start = Date.now()
  const beijingNow = nowBeijing()
  const title = String(message.title || '通知').slice(0, 300)
  const body = String(message.body || '').slice(0, 8000)
  const text = body ? `${title}\n${body}` : title
  const ctx: PushTemplateContext = {
    title,
    body: body || title,
    text,
    level: message.level || 'info',
    event: message.event || eventKey,
    time: beijingNow,
    date: beijingNow.slice(0, 10)
  }

  try {
    const rendered = renderPushWebhook(channel, ctx)
    const res = await fetch(rendered.url, {
      method: rendered.method,
      headers: rendered.headers,
      ...(rendered.body !== undefined ? { body: rendered.body } : {}),
      signal: AbortSignal.timeout(channel.timeout_ms || 10_000)
    })
    const textBody = (await res.text().catch(() => '')).slice(0, 1500)
    const latency = Date.now() - start
    const bizError = detectPlatformBusinessError(textBody)
    const ok = res.ok && !bizError
    const error = !res.ok
      ? `HTTP ${res.status}${textBody ? `：${sanitizePushText(textBody, 140)}` : ''}`
      : bizError
        ? `平台返回错误：${sanitizePushText(bizError, 140)}`
        : ''
    return {
      channel_id: channel.id,
      channel_name: channel.name,
      ok,
      status: res.status,
      latency_ms: latency,
      ...(error ? { error } : {}),
      response_preview: sanitizePushText(textBody, 200)
    }
  } catch (e) {
    const rawMsg = e instanceof Error ? e.message : String(e || '网络异常')
    const isTimeout = /timeout|timed out|aborted|abort/i.test(rawMsg)
    return {
      channel_id: channel.id,
      channel_name: channel.name,
      ok: false,
      status: 0,
      latency_ms: Date.now() - start,
      error: sanitizePushText(
        isTimeout ? `请求超时（>${Math.round((channel.timeout_ms || 10_000) / 1000)}秒未响应）` : rawMsg,
        180
      )
    }
  }
}

/**
 * 对一组渠道执行推送并写入历史记录（单次调用只汇总写一次 push_logs，避免并发覆盖）。
 * dedupeKey 非空时：同一 dedupeKey + channel_id 已有成功记录则跳过重复发送（防 Workflow 重试重复推送）。
 */
export async function executePushToChannels(
  env: Pick<Bindings, 'DB' | 'CONFIG_ENCRYPTION_KEY'>,
  channels: PushChannelConfig[],
  message: PushMessage,
  options: { eventKey: string; dedupeKey?: string } = { eventKey: 'manual' }
): Promise<PushDeliveryResult[]> {
  if (!channels.length) return []
  const existingLogs = await readPushLogs(env.DB)
  const results: PushDeliveryResult[] = []
  const toSend: PushChannelConfig[] = []

  for (const ch of channels) {
    if (options.dedupeKey) {
      const already = existingLogs.some((l) => l.ok && l.dedupe_key === options.dedupeKey && l.channel_id === ch.id)
      if (already) {
        results.push({
          channel_id: ch.id,
          channel_name: ch.name,
          ok: true,
          skipped: true,
          status: 200,
          latency_ms: 0,
          response_preview: '相同推送已送达，自动去重跳过'
        })
        continue
      }
    }
    toSend.push(ch)
  }

  const delivered = await Promise.all(toSend.map((ch) => sendOnePushChannel(ch, message, options.eventKey)))
  results.push(...delivered)

  const newLogs: PushLogItem[] = results
    .filter((r) => !r.skipped)
    .map((r) => ({
      id: crypto.randomUUID(),
      channel_id: r.channel_id,
      channel_name: r.channel_name,
      event: options.eventKey,
      title: String(message.title || '通知').slice(0, 100),
      ok: r.ok,
      status: r.status,
      latency_ms: r.latency_ms,
      response_preview: r.response_preview || '',
      error: r.error || '',
      ...(options.dedupeKey ? { dedupe_key: options.dedupeKey } : {}),
      created_at: nowBeijing()
    }))

  if (newLogs.length) {
    const merged = [...newLogs, ...existingLogs].slice(0, MAX_LOGS)
    try {
      await writeRawConfigValue(
        env.DB,
        PUSH_LOGS_CONFIG_KEY,
        JSON.stringify(merged),
        '消息推送历史记录（最多保留 80 条）'
      )
    } catch (e) {
      console.error('[push-log-write-error]', String((e as Error)?.message || e))
    }
  }

  // 保持与传入渠道顺序一致
  const order = new Map(channels.map((c, i) => [c.id, i]))
  return results.sort((a, b) => (order.get(a.channel_id) ?? 99) - (order.get(b.channel_id) ?? 99))
}

/**
 * 事件自动分发：
 * - 传 channelIds（数组）时：只发给列表中「已启用」的渠道（用于定时提醒指定渠道）；
 * - 未传 channelIds 时：发给所有「已启用且订阅了该事件」的渠道。
 * 所有异常在内部吞掉，绝不影响复盘、备份等主流程。
 */
export async function dispatchPushEvent(
  env: Pick<Bindings, 'DB' | 'CONFIG_ENCRYPTION_KEY'>,
  event: PushEventType,
  message: PushMessage,
  options: { channelIds?: string[]; dedupeKey?: string; fallbackToSubscribedWhenNoIdsMatch?: boolean } = {}
): Promise<PushDeliveryResult[]> {
  try {
    const all = await readPushChannels(env.DB, env.CONFIG_ENCRYPTION_KEY || '')
    const enabled = all.filter((c) => c.enabled)
    let targets: PushChannelConfig[] = []
    if (options.channelIds) {
      const wanted = new Set(options.channelIds)
      targets = enabled.filter((c) => wanted.has(c.id))
    } else {
      targets = enabled.filter((c) => (c.events || []).includes(event))
    }
    if (!targets.length) return []

    return await executePushToChannels(
      env,
      targets,
      { ...message, event },
      { eventKey: event, dedupeKey: options.dedupeKey }
    )
  } catch (e) {
    console.error('[push-dispatch-error]', String((e as Error)?.message || e))
    return []
  }
}

/** 把推送结果格式化为简短可读的一行（供定时任务运行详情展示）。 */
export function summarizeDeliveryResults(results: PushDeliveryResult[]): string {
  if (!results.length) return ''
  const okCount = results.filter((r) => r.ok).length
  return `Webhook 推送 ${okCount}/${results.length} 成功`
}
