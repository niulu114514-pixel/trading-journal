import { z } from 'zod'
import type { Bindings } from '../app-types'
import { decryptConfigValue, encryptConfigValue, MASKED_CONFIG_VALUE } from './config'
import { estimateTokensFromText } from './ai-usage'

export type CustomAiProviderMode = 'cf_only' | 'custom_only' | 'custom_first' | 'cf_first'

export interface CustomAiSettings {
  /** 模型来源：仅 CF 内置 / 仅自定义 / 自定义优先 CF 兜底 / CF 优先自定义兜底。 */
  provider_mode: CustomAiProviderMode
  /** OpenAI 兼容接口地址：支持 http/https、IP:端口，根地址或 /v1 或完整 .../chat/completions 均可。 */
  base_url: string
  /** 已选模型列表（多选或手动输入），按数组顺序优先尝试。 */
  models: string[]
  /** 自定义接口单次请求超时（毫秒），默认 60s。 */
  timeout_ms: number
}

export const DEFAULT_CUSTOM_AI_SETTINGS: CustomAiSettings = {
  provider_mode: 'cf_only',
  base_url: '',
  models: [],
  timeout_ms: 60_000
}

export const CUSTOM_AI_SETTINGS_KEY = 'custom_ai_settings'
export const CUSTOM_AI_API_KEY_KEY = 'custom_ai_api_key'

const providerModeSchema = z.enum(['cf_only', 'custom_only', 'custom_first', 'cf_first'])

export const customAiSettingsPatchSchema = z
  .object({
    provider_mode: providerModeSchema.optional(),
    base_url: z.string().trim().max(500, '接口地址过长').optional(),
    models: z
      .array(z.string().trim().min(1, '模型名称不能为空').max(200, '模型名称过长'))
      .max(20, '最多选择 20 个模型')
      .optional(),
    timeout_ms: z.number().int().min(10_000, '超时不能小于 10 秒').max(180_000, '超时不能大于 180 秒').optional(),
    api_key: z.string().max(500).optional(),
    clear_api_key: z.boolean().optional()
  })
  .strict()

export function isCustomModeEnabled(mode: CustomAiProviderMode): boolean {
  return mode !== 'cf_only'
}

/** 校验并规范化 OpenAI 兼容地址：支持 IP:端口、HTTP/HTTPS、根地址、/v1 或完整 /chat/completions。 */
export function resolveOpenAiUrls(baseUrlInput: string): { baseUrl: string; chatUrl: string; modelsUrl: string } {
  const trimmed = String(baseUrlInput || '').trim()
  if (!trimmed) throw new Error('请填写自定义模型接口地址（如 http://IP:端口/v1）')
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error('接口地址格式不正确，支持 http://IP:端口/v1 或 https://域名/v1')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('接口协议只支持 http:// 或 https://')
  }
  if (!url.hostname) throw new Error('接口地址缺少主机名或 IP')
  if (url.username || url.password) throw new Error('地址中不要内嵌账号密码，请填入 API Key 输入框')

  const pathname = (url.pathname || '').replace(/\/+$/, '')
  let rootPath: string
  let chatPath: string
  if (pathname.endsWith('/chat/completions')) {
    chatPath = pathname
    rootPath = pathname.slice(0, -'/chat/completions'.length) || ''
  } else if (pathname === '/v1' || pathname.endsWith('/v1')) {
    rootPath = pathname
    chatPath = `${pathname}/chat/completions`
  } else {
    rootPath = pathname ? `${pathname}/v1` : '/v1'
    chatPath = `${pathname}/v1/chat/completions`
  }
  const cleanRoot = rootPath.replace(/\/{2,}/g, '/')
  const cleanChat = chatPath.replace(/\/{2,}/g, '/')
  const modelsPath = `${cleanRoot.replace(/\/+$/, '')}/models`.replace(/\/{2,}/g, '/')
  return {
    baseUrl: `${url.origin}${cleanRoot}`,
    chatUrl: `${url.origin}${cleanChat}`,
    modelsUrl: `${url.origin}${modelsPath}`
  }
}

/** 兼容 OpenAI data:[{id}]、顶层数组、{models:[...]} 以及字符串元素等多种返回结构。 */
export function normalizeModelsList(payload: any): string[] {
  const arr: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : Array.isArray(payload?.result)
          ? payload.result
          : []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of arr) {
    const id =
      typeof item === 'string'
        ? item.trim()
        : String((item as any)?.id ?? (item as any)?.name ?? (item as any)?.model ?? '').trim()
    if (id && !seen.has(id)) {
      seen.add(id)
      out.push(id.slice(0, 200))
      if (out.length >= 500) break
    }
  }
  return out
}

async function readConfigRow(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT config_value FROM app_config WHERE config_key=?')
    .bind(key)
    .first<{ config_value: string }>()
  return row?.config_value ?? null
}

export async function readCustomAiApiKey(env: Pick<Bindings, 'DB' | 'CONFIG_ENCRYPTION_KEY'>): Promise<string> {
  const stored = await readConfigRow(env.DB, CUSTOM_AI_API_KEY_KEY)
  if (!stored) return ''
  try {
    return await decryptConfigValue(env.CONFIG_ENCRYPTION_KEY || '', CUSTOM_AI_API_KEY_KEY, stored)
  } catch {
    return ''
  }
}

export async function readCustomAiSettings(db: D1Database): Promise<CustomAiSettings> {
  const raw = await readConfigRow(db, CUSTOM_AI_SETTINGS_KEY)
  if (!raw) return { ...DEFAULT_CUSTOM_AI_SETTINGS }
  try {
    const parsed = JSON.parse(raw) as Partial<CustomAiSettings>
    const mode = providerModeSchema.safeParse(parsed.provider_mode)
    const models = Array.isArray(parsed.models)
      ? [...new Set(parsed.models.map((m) => String(m || '').trim()).filter(Boolean))].slice(0, 20)
      : []
    const timeoutRaw = Number(parsed.timeout_ms)
    const timeout_ms =
      Number.isFinite(timeoutRaw) && timeoutRaw >= 10_000 && timeoutRaw <= 180_000 ? Math.round(timeoutRaw) : 60_000
    return {
      provider_mode: mode.success ? mode.data : 'cf_only',
      base_url: typeof parsed.base_url === 'string' ? parsed.base_url.slice(0, 500) : '',
      models,
      timeout_ms
    }
  } catch {
    return { ...DEFAULT_CUSTOM_AI_SETTINGS }
  }
}

export async function saveCustomAiSettings(
  env: Pick<Bindings, 'DB' | 'CONFIG_ENCRYPTION_KEY'>,
  patch: unknown
): Promise<{ settings: CustomAiSettings; api_key_set: boolean }> {
  const parsed = customAiSettingsPatchSchema.parse(patch || {})
  const current = await readCustomAiSettings(env.DB)
  const next: CustomAiSettings = {
    provider_mode: parsed.provider_mode ?? current.provider_mode,
    base_url: parsed.base_url !== undefined ? parsed.base_url : current.base_url,
    models: parsed.models
      ? [...new Set(parsed.models.map((m) => m.trim()).filter(Boolean))].slice(0, 20)
      : current.models,
    timeout_ms: parsed.timeout_ms ?? current.timeout_ms
  }

  if (isCustomModeEnabled(next.provider_mode)) {
    if (!next.base_url) throw new Error('启用自定义模型前请填写接口地址')
    resolveOpenAiUrls(next.base_url) // 提前校验格式，格式错误不落库
    if (!next.models.length) throw new Error('请至少选择或输入 1 个自定义模型')
  }

  if (parsed.clear_api_key) {
    await env.DB.prepare('DELETE FROM app_config WHERE config_key=?').bind(CUSTOM_AI_API_KEY_KEY).run()
  } else if (parsed.api_key !== undefined && parsed.api_key !== MASKED_CONFIG_VALUE) {
    const key = parsed.api_key.trim()
    if (key) {
      const encrypted = await encryptConfigValue(env.CONFIG_ENCRYPTION_KEY, CUSTOM_AI_API_KEY_KEY, key)
      await env.DB.prepare(
        `INSERT INTO app_config (config_key, config_value, description) VALUES (?, ?, '自定义 OpenAI 接口 Key（AES-GCM 加密）')
         ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`
      )
        .bind(CUSTOM_AI_API_KEY_KEY, encrypted)
        .run()
    }
  }

  await env.DB.prepare(
    `INSERT INTO app_config (config_key, config_value, description) VALUES (?, ?, '自定义 OpenAI 模型接口设置')
     ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`
  )
    .bind(CUSTOM_AI_SETTINGS_KEY, JSON.stringify(next))
    .run()

  const apiKey = await readCustomAiApiKey(env)
  return { settings: next, api_key_set: Boolean(apiKey) }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function buildAuthHeaders(apiKey: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
}

/**
 * 自动获取模型列表：优先读 KV 缓存（TTL 5 分钟，减少重复请求本地模型服务器与 KV 写次数），
 * 强刷或缓存未命中时请求 GET {base}/models（15 秒超时）。KV 读写异常自动忽略降级。
 */
export async function fetchCustomModels(
  env: Pick<Bindings, 'DB' | 'CONFIG_ENCRYPTION_KEY' | 'APP_KV'>,
  input: { base_url?: string; api_key?: string; refresh?: boolean } = {},
  options: { fetchImpl?: typeof fetch } = {}
) {
  const saved = await readCustomAiSettings(env.DB)
  const baseUrl = input.base_url !== undefined ? input.base_url.trim() : saved.base_url
  const urls = resolveOpenAiUrls(baseUrl)
  const storedKey = await readCustomAiApiKey(env)
  const hasInputKey = input.api_key !== undefined && input.api_key !== MASKED_CONFIG_VALUE
  const apiKey = hasInputKey ? String(input.api_key || '').trim() : storedKey

  const cacheKey = `ai-models:v1:${await sha256Hex(`${urls.modelsUrl}|${apiKey.slice(0, 3)}|${apiKey.length}|${apiKey.slice(-3)}`)}`
  if (!input.refresh && env.APP_KV) {
    try {
      const cached = await env.APP_KV.get<{ models: string[]; fetched_at: string }>(cacheKey, 'json')
      if (cached && Array.isArray(cached.models) && cached.models.length) {
        return {
          ok: true as const,
          models: cached.models,
          count: cached.models.length,
          from_cache: true,
          latency_ms: 0,
          endpoint: urls.modelsUrl,
          warning: null
        }
      }
    } catch {
      /* KV 读异常时直接回源，不影响功能 */
    }
  }

  const fetcher = options.fetchImpl || fetch
  const t0 = Date.now()
  let res: Response
  try {
    res = await fetcher(urls.modelsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', ...buildAuthHeaders(apiKey) },
      signal: AbortSignal.timeout(15_000)
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    const isTimeout = /timeout|abort/i.test(msg) || (error as any)?.name === 'TimeoutError'
    throw new Error(
      isTimeout
        ? `连接模型接口超时（15秒）：${urls.modelsUrl} 不可达，请检查 IP:端口、HTTP/HTTPS 协议与防火墙/安全组放行`
        : `无法连接到 ${urls.modelsUrl}（${msg.slice(0, 120)}），请确认服务已启动并监听外部可访问地址（如 0.0.0.0）`
    )
  }
  const latency_ms = Date.now() - t0
  const bodyText = await res.text()
  if (!res.ok) {
    const snippet = bodyText.replace(/\s+/g, ' ').slice(0, 160)
    const tip = res.status === 401 || res.status === 403 ? '（鉴权失败，请检查 API Key 是否正确）' : ''
    throw new Error(`模型列表接口返回 HTTP ${res.status}${tip}：${snippet}`)
  }

  let payload: any
  try {
    payload = JSON.parse(bodyText)
  } catch {
    throw new Error(`模型列表接口未返回标准 JSON（前 80 字符：${bodyText.slice(0, 80)}）`)
  }
  const models = normalizeModelsList(payload)
  if (models.length && env.APP_KV) {
    try {
      await env.APP_KV.put(cacheKey, JSON.stringify({ models, fetched_at: new Date().toISOString() }), {
        expirationTtl: 300
      })
    } catch {
      /* KV 写失败不影响返回结果 */
    }
  }
  return {
    ok: true as const,
    models,
    count: models.length,
    from_cache: false,
    latency_ms,
    endpoint: urls.modelsUrl,
    warning: models.length ? null : '接口已连通，但未解析到模型列表（data 为空），可在下方手动输入模型名称'
  }
}

export interface CustomChatResult {
  payload: unknown
  text: string
  tokensIn: number
  tokensOut: number
  estimated: boolean
  latency_ms: number
}

/**
 * 调用 OpenAI 兼容 /chat/completions（非流式），使用 AbortController 真正中止超时请求。
 * 兼容 content 字符串或分片数组，剥离 <think> 推理标签，提取 usage 或本地估算 token。
 */
export async function callCustomOpenAiChat(
  env: Pick<Bindings, 'DB' | 'CONFIG_ENCRYPTION_KEY'>,
  model: string,
  system: string,
  user: string,
  options: {
    maxTokens: number
    timeoutMs: number
    baseUrlOverride?: string
    apiKeyOverride?: string
    fetchImpl?: typeof fetch
  }
): Promise<CustomChatResult> {
  const saved = await readCustomAiSettings(env.DB)
  const baseUrl = options.baseUrlOverride !== undefined ? options.baseUrlOverride : saved.base_url
  const urls = resolveOpenAiUrls(baseUrl)
  const storedKey = await readCustomAiApiKey(env)
  const apiKey = options.apiKeyOverride !== undefined ? options.apiKeyOverride : storedKey

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  const fetcher = options.fetchImpl || fetch
  const t0 = Date.now()
  let bodyText = ''
  let status = 0
  try {
    const res = await fetcher(urls.chatUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...buildAuthHeaders(apiKey) },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        temperature: 0.15,
        max_tokens: options.maxTokens,
        stream: false
      }),
      signal: controller.signal
    })
    status = res.status
    bodyText = await res.text()
  } catch (error) {
    if (
      controller.signal.aborted ||
      (error as any)?.name === 'AbortError' ||
      /abort|timeout/i.test(String((error as any)?.message || ''))
    ) {
      throw new Error(`自定义模型接口超时（>${Math.round(options.timeoutMs / 1000)}秒未返回）`)
    }
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(`自定义模型接口连接失败（${urls.chatUrl}）：${msg.slice(0, 120)}`)
  } finally {
    clearTimeout(timer)
  }

  const latency_ms = Date.now() - t0
  if (status < 200 || status >= 300) {
    throw new Error(`自定义接口返回 HTTP ${status}：${bodyText.replace(/\s+/g, ' ').slice(0, 160)}`)
  }

  let data: any
  try {
    data = JSON.parse(bodyText)
  } catch {
    throw new Error(`自定义接口返回非 JSON 响应：${bodyText.slice(0, 120)}`)
  }

  const msg = data?.choices?.[0]?.message
  let content = ''
  if (typeof msg?.content === 'string') content = msg.content
  else if (Array.isArray(msg?.content)) {
    content = msg.content.map((p: any) => (typeof p === 'string' ? p : String(p?.text || ''))).join('')
  } else if (typeof data?.output_text === 'string') content = data.output_text
  else if (typeof data?.response === 'string') content = data.response

  const usage = data?.usage || {}
  const inRaw = Number(usage.prompt_tokens ?? usage.input_tokens)
  const outRaw = Number(usage.completion_tokens ?? usage.output_tokens)
  const hasUsage = Number.isFinite(inRaw) && inRaw > 0 && Number.isFinite(outRaw) && outRaw >= 0

  return {
    payload: data,
    text: content,
    tokensIn: hasUsage ? Math.round(inRaw) : estimateTokensFromText(`${system}\n${user}`),
    tokensOut: hasUsage ? Math.round(outRaw) : estimateTokensFromText(content),
    estimated: !hasUsage,
    latency_ms
  }
}
