/**
 * Workers AI 用量统计（按官方 Neurons 单价换算，存 app_config，近 14 天）。
 * 官方免费额度：10,000 Neurons / 天（UTC 00:00 重置，即北京时间 08:00）。
 * 官方单价来源：https://developers.cloudflare.com/workers-ai/platform/pricing/
 */

export const FREE_DAILY_NEURONS = 10_000
const USAGE_CONFIG_KEY = 'discipline_ai_usage'
const KEEP_DAYS = 14

export const NEURONS_PER_MILLION_TOKENS: Record<string, { input: number; output: number }> = {
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { input: 26_668, output: 204_805 },
  '@cf/openai/gpt-oss-20b': { input: 18_182, output: 27_273 },
  '@cf/zai-org/glm-4.7-flash': { input: 5_500, output: 36_400 }
}

export function estimateTokensFromText(text: string): number {
  // 中文/英文混合经验估算：约 3.2 字符 1 token（仅用于上游未返回 usage 时的兜底估算）。
  return Math.max(1, Math.ceil(String(text || '').length / 3.2))
}

export function computeNeurons(model: string, tokensIn: number, tokensOut: number): number {
  const rate =
    NEURONS_PER_MILLION_TOKENS[model] || NEURONS_PER_MILLION_TOKENS['@cf/meta/llama-3.3-70b-instruct-fp8-fast']
  const raw = (Math.max(0, tokensIn) * rate.input + Math.max(0, tokensOut) * rate.output) / 1_000_000
  return Math.max(1, Math.round(raw))
}

export function extractUsageTokens(
  payload: any,
  systemText: string,
  userText: string
): {
  tokensIn: number
  tokensOut: number
  estimated: boolean
} {
  const usage = payload?.usage || payload?.result?.usage || payload?.response?.usage
  const inRaw = Number(usage?.prompt_tokens ?? usage?.input_tokens)
  const outRaw = Number(usage?.completion_tokens ?? usage?.output_tokens)
  const tokensIn =
    Number.isFinite(inRaw) && inRaw > 0 ? Math.round(inRaw) : estimateTokensFromText(`${systemText}\n${userText}`)
  const outRawText =
    typeof payload?.response === 'string'
      ? payload.response
      : typeof payload?.choices?.[0]?.message?.content === 'string'
        ? payload.choices[0].message.content
        : JSON.stringify(payload?.response ?? '')
  const tokensOut = Number.isFinite(outRaw) && outRaw >= 0 ? Math.round(outRaw) : estimateTokensFromText(outRawText)
  const estimated = !(Number.isFinite(inRaw) && inRaw > 0 && Number.isFinite(outRaw) && outRaw >= 0)
  return { tokensIn, tokensOut, estimated }
}

export interface UsageDayRecord {
  calls: number
  success_calls: number
  failed_calls: number
  rule_fallbacks: number
  tokens_in: number
  tokens_out: number
  neurons: number
  has_estimated: boolean
  by_model: Record<string, number>
}

interface UsageStore {
  days: Record<string, UsageDayRecord>
}

function emptyDay(): UsageDayRecord {
  return {
    calls: 0,
    success_calls: 0,
    failed_calls: 0,
    rule_fallbacks: 0,
    tokens_in: 0,
    tokens_out: 0,
    neurons: 0,
    has_estimated: false,
    by_model: {}
  }
}

function normalizeDay(raw: any): UsageDayRecord {
  const base = emptyDay()
  if (!raw || typeof raw !== 'object') return base
  return {
    calls: Number(raw.calls) || 0,
    success_calls: Number(raw.success_calls) || 0,
    failed_calls: Number(raw.failed_calls) || 0,
    rule_fallbacks: Number(raw.rule_fallbacks) || 0,
    tokens_in: Number(raw.tokens_in) || 0,
    tokens_out: Number(raw.tokens_out) || 0,
    neurons: Number(raw.neurons) || 0,
    has_estimated: Boolean(raw.has_estimated),
    by_model: raw.by_model && typeof raw.by_model === 'object' ? { ...raw.by_model } : {}
  }
}

async function readStore(db: D1Database): Promise<UsageStore> {
  const row = await db
    .prepare('SELECT config_value FROM app_config WHERE config_key=?')
    .bind(USAGE_CONFIG_KEY)
    .first<{ config_value: string }>()
  if (!row?.config_value) return { days: {} }
  try {
    const parsed = JSON.parse(row.config_value)
    const days: Record<string, UsageDayRecord> = {}
    for (const [k, v] of Object.entries(parsed?.days || {})) days[k] = normalizeDay(v)
    return { days }
  } catch {
    return { days: {} }
  }
}

function pruneDays(store: UsageStore): UsageStore {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10)
  const days: Record<string, UsageDayRecord> = {}
  for (const [k, v] of Object.entries(store.days)) {
    if (k >= cutoff) days[k] = v
  }
  return { days }
}

async function writeStore(db: D1Database, store: UsageStore): Promise<void> {
  const clean = pruneDays(store)
  await db
    .prepare(
      `INSERT INTO app_config (config_key, config_value, description) VALUES (?, ?, 'Workers AI 用量统计（纪律复盘）')
       ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`
    )
    .bind(USAGE_CONFIG_KEY, JSON.stringify(clean))
    .run()
}

export interface AiUsageRecordInput {
  model: string
  tokensIn: number
  tokensOut: number
  neurons: number
  success: boolean
  estimated: boolean
  usedRuleFallback?: boolean
  countCall?: boolean
}

export async function recordAiUsage(db: D1Database, entry: AiUsageRecordInput): Promise<void> {
  try {
    const store = await readStore(db)
    const todayKey = new Date().toISOString().slice(0, 10)
    const day = store.days[todayKey] ? normalizeDay(store.days[todayKey]) : emptyDay()
    if (entry.countCall !== false) {
      day.calls += 1
      if (entry.success) day.success_calls += 1
      else day.failed_calls += 1
      day.tokens_in += entry.tokensIn
      day.tokens_out += entry.tokensOut
      day.neurons += entry.neurons
      day.by_model[entry.model] = (day.by_model[entry.model] || 0) + 1
    }
    if (entry.usedRuleFallback) day.rule_fallbacks += 1
    if (entry.estimated) day.has_estimated = true
    store.days[todayKey] = day
    await writeStore(db, store)
  } catch {
    // 统计失败绝不影响主流程
  }
}

export async function readAiUsageSummary(db: D1Database) {
  const store = await readStore(db)
  const todayKey = new Date().toISOString().slice(0, 10)
  const today = normalizeDay(store.days[todayKey])
  const days: Array<{ date: string } & UsageDayRecord> = []
  const now = Date.now()
  for (let i = 6; i >= 0; i -= 1) {
    const key = new Date(now - i * 86_400_000).toISOString().slice(0, 10)
    days.push({ date: key, ...normalizeDay(store.days[key]) })
  }
  const remaining = Math.max(0, FREE_DAILY_NEURONS - today.neurons)
  const usedPct = Math.min(100, Math.round((today.neurons / FREE_DAILY_NEURONS) * 1000) / 10)
  let totalCalls = 0
  for (const d of Object.values(store.days)) totalCalls += d.calls
  return {
    period: 'utc_day',
    today_key: todayKey,
    free_quota_neurons: FREE_DAILY_NEURONS,
    today,
    remaining_neurons: remaining,
    used_percent: usedPct,
    total_calls_14d: totalCalls,
    days_7: days,
    note: '按 Workers AI 官方模型 Neurons 单价与实际 token 用量换算估算（部分未返回 usage 时按字符估算），仅供参考；Cloudflare 控制台账单为最终准。免费额度每天 UTC 00:00（北京时间 08:00）重置。'
  }
}
