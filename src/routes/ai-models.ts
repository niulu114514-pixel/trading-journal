import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../app-types'
import { MASKED_CONFIG_VALUE } from '../services/config'
import {
  callCustomOpenAiChat,
  fetchCustomModels,
  readCustomAiApiKey,
  readCustomAiSettings,
  resolveOpenAiUrls,
  saveCustomAiSettings
} from '../services/custom-ai'
import { FALLBACK_MODEL, PRIMARY_MODEL, THIRD_MODEL } from '../services/discipline-jobs'

const fetchModelsSchema = z
  .object({
    base_url: z.string().max(500).optional(),
    api_key: z.string().max(500).optional(),
    refresh: z.boolean().optional()
  })
  .strict()

const testChatSchema = z
  .object({
    base_url: z.string().max(500).optional(),
    api_key: z.string().max(500).optional(),
    model: z.string().trim().min(1, '请指定要测试的模型').max(200)
  })
  .strict()

export function registerAiModelRoutes(app: Hono<AppEnv>): void {
  // 挂在 registerAuthRoutes 的 /api/* 鉴权之后，需登录访问。

  app.get('/api/ai-models/settings', async (c) => {
    const settings = await readCustomAiSettings(c.env.DB)
    const apiKey = await readCustomAiApiKey(c.env)
    return c.json(
      {
        settings,
        api_key_set: Boolean(apiKey),
        api_key_masked: apiKey ? MASKED_CONFIG_VALUE : '',
        cf_models: [c.env.AI_MODEL_PRIMARY || PRIMARY_MODEL, c.env.AI_MODEL_FALLBACK || FALLBACK_MODEL, THIRD_MODEL],
        provider_mode_options: [
          { value: 'cf_only', label: '仅用 Cloudflare 内置模型', hint: '默认模式，走 Workers AI 与 Neurons 免费额度' },
          { value: 'custom_only', label: '仅用自定义模型', hint: '只调用下方 OpenAI 兼容接口，不消耗 CF Neurons' },
          {
            value: 'custom_first',
            label: '自定义优先 · CF 兜底',
            hint: '先按顺序尝试自定义模型，全部失败再回退 CF 内置模型'
          },
          { value: 'cf_first', label: 'CF 优先 · 自定义兜底', hint: '优先用 CF 内置模型，失败时再尝试自定义模型' }
        ]
      },
      200,
      { 'Cache-Control': 'no-store' }
    )
  })

  app.put('/api/ai-models/settings', async (c) => {
    const raw = await c.req.json().catch(() => null)
    try {
      const { settings, api_key_set } = await saveCustomAiSettings(c.env, raw || {})
      return c.json({
        settings,
        api_key_set,
        api_key_masked: api_key_set ? MASKED_CONFIG_VALUE : ''
      })
    } catch (error) {
      const msg =
        error instanceof z.ZodError
          ? error.issues[0]?.message || '参数格式不正确'
          : error instanceof Error
            ? error.message
            : '保存失败'
      return c.json({ error: msg }, 400)
    }
  })

  app.post('/api/ai-models/fetch-models', async (c) => {
    const parsed = fetchModelsSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return c.json({ error: '拉取模型参数格式不正确' }, 400)
    try {
      const result = await fetchCustomModels(c.env, parsed.data)
      return c.json(result)
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '拉取模型失败' }, 400)
    }
  })

  // 用固定小提示词做一次真实最小对话，验证 /chat/completions 可用性与延迟；不发送任何用户交易数据。
  app.post('/api/ai-models/test-chat', async (c) => {
    const parsed = testChatSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message || '测试参数不正确' }, 400)
    try {
      const baseUrl =
        parsed.data.base_url !== undefined ? parsed.data.base_url : (await readCustomAiSettings(c.env.DB)).base_url
      resolveOpenAiUrls(baseUrl) // 先校验地址格式
      const res = await callCustomOpenAiChat(
        c.env,
        parsed.data.model,
        '你是接口连通性测试助手，严格只回复两个字：正常',
        '只回复两个字：正常',
        {
          maxTokens: 256,
          timeoutMs: 45_000,
          ...(parsed.data.base_url !== undefined ? { baseUrlOverride: parsed.data.base_url } : {}),
          ...(parsed.data.api_key !== undefined && parsed.data.api_key !== MASKED_CONFIG_VALUE
            ? { apiKeyOverride: parsed.data.api_key.trim() }
            : {})
        }
      )
      const reply = (res.text || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim()
        .slice(0, 200)
      if (!reply) {
        return c.json(
          { error: '接口已连通但未返回正文内容（可能是推理模型把 token 用在思考上），请换一个模型或检查 max_tokens' },
          400
        )
      }
      return c.json({ ok: true, model: parsed.data.model, reply, latency_ms: res.latency_ms })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '测试对话失败' }, 400)
    }
  })
}
