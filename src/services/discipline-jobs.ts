import type { WorkflowStep, WorkflowStepConfig } from 'cloudflare:workers'
import type { Bindings } from '../app-types'
import {
  beautifyHoldDurationInText,
  buildFallbackReview,
  buildKlineFlags,
  buildMarketContext,
  buildMarkdown,
  buildSummary,
  buildTradeMarketContext,
  computeHoldSeconds,
  extractJsonObject,
  formatBeijingTimestamp,
  formatHoldDuration,
  normalizeReview,
  type DisciplineReview,
  type ReviewTrade,
  type ReviewTradeItem
} from '../lib/discipline'
import { fetchKlinesForSymbols } from './market'
import { yafAddMemo, yafDeleteMemo } from './yaf'
import { sha256Text } from '../lib/crypto'
import { resolveBeijingTimes } from '../lib/market-time'
import { readDisciplineSettings } from './discipline-settings'
import { computeNeurons, extractUsageTokens, recordAiUsage } from './ai-usage'
import { updateMaintenanceJob } from './maintenance-jobs'
import {
  ensureQuantifiedRules,
  isQuantifiedRule,
  marketForAi,
  mustKeepRulesFromChecks,
  synthesizeRuleChecks,
  buildSingleCritiqueSystemPrompt
} from '../lib/discipline-rules'
import { callCustomOpenAiChat, DEFAULT_CUSTOM_AI_SETTINGS, readCustomAiSettings } from './custom-ai'
import { estimateTokensFromText } from './ai-usage'
import { dispatchPushEvent } from './push'
import {
  buildDaySummaryPrompt,
  buildTradeBatchPrompt,
  buildTradeRuleCritique,
  buildTradeSequenceFacts,
  calibrateDayVerdict,
  normalizeDaySummaryPart,
  normalizeTradeCritiqueItem
} from '../lib/discipline-critique'
import type { BackupWorkflowParams } from '../workflows/types'

interface ReviewRow {
  trade_date: string
  status: string
  summary: string
  verdict: string
  review_json: string
  markdown: string
  model: string | null
  data_source: string | null
  kline_meta: string
  input_fingerprint: string | null
  note_memo_id: string | null
  note_uploaded_at: string | null
  note_error: string | null
  created_at: string
  updated_at: string
}

type CritiqueVerdict = 'good' | 'mixed' | 'mistake' | 'unclear'

export const PRIMARY_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
export const FALLBACK_MODEL = '@cf/openai/gpt-oss-20b'
export const THIRD_MODEL = '@cf/zai-org/glm-4.7-flash'
export const NOTE_TAG = '交易日志/纪律复盘'

export interface DisciplineJobHooks {
  jobId?: string
  step?: WorkflowStep
}

export function beijingToday(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  try {
    return text ? (JSON.parse(text) as T) : fallback
  } catch {
    return fallback
  }
}

async function runStep<T>(
  step: WorkflowStep | undefined,
  name: string,
  config: WorkflowStepConfig,
  fn: () => Promise<T>
): Promise<T> {
  if (step) return (await step.do(name, config as never, fn as never)) as unknown as T
  return fn()
}

async function setJobStage(
  env: Bindings,
  hooks: DisciplineJobHooks,
  key: string,
  progress: number,
  total: number,
  stage: string
): Promise<void> {
  if (!hooks.jobId) return
  await runStep(hooks.step, `进度-${key}`, { retries: { limit: 2, delay: '1 second' } }, () =>
    updateMaintenanceJob(env, hooks.jobId!, 'running', { progress, total, stage })
  )
}

async function finishJob(env: Bindings, hooks: DisciplineJobHooks, result: unknown): Promise<void> {
  if (!hooks.jobId) return
  await runStep(hooks.step, '任务标记完成', { retries: { limit: 2, delay: '1 second' } }, () =>
    updateMaintenanceJob(env, hooks.jobId!, 'completed', {
      progress: 100,
      total: 100,
      stage: '已完成',
      result
    })
  )
}

export async function readTrades(db: D1Database, date: string): Promise<ReviewTrade[]> {
  const rows = await db
    .prepare(
      `SELECT id,symbol,direction,entry_time,exit_time,entry_price,exit_price,lots,return_amount,
       risk_reward_ratio,result,timeframe,trade_type,patterns,exit_type,review,mistake_tags
       FROM trades WHERE substr(entry_time,1,10)=? ORDER BY entry_time ASC,id ASC LIMIT 200`
    )
    .bind(date)
    .all<Record<string, any>>()
  return rows.results.map((row) => ({
    id: Number(row.id),
    symbol: String(row.symbol || ''),
    direction: String(row.direction || ''),
    entry_time: String(row.entry_time || ''),
    exit_time: row.exit_time ? String(row.exit_time) : null,
    entry_price: row.entry_price === null || row.entry_price === undefined ? null : Number(row.entry_price),
    exit_price: row.exit_price === null || row.exit_price === undefined ? null : Number(row.exit_price),
    lots: row.lots === null || row.lots === undefined ? null : Number(row.lots),
    return_amount: row.return_amount === null || row.return_amount === undefined ? null : Number(row.return_amount),
    risk_reward_ratio:
      row.risk_reward_ratio === null || row.risk_reward_ratio === undefined ? null : Number(row.risk_reward_ratio),
    result: row.result ?? null,
    timeframe: row.timeframe ?? null,
    trade_type: row.trade_type ?? null,
    patterns: row.patterns ?? null,
    exit_type: row.exit_type ?? null,
    review: row.review ?? null,
    mistake_tags: row.mistake_tags ?? null
  }))
}

export async function readReview(db: D1Database, date: string): Promise<ReviewRow | null> {
  return db.prepare('SELECT * FROM discipline_reviews WHERE trade_date=?').bind(date).first<ReviewRow>()
}

/**
 * YAF 网页端没有单条 memo 的固定路由，原生支持 #tag=... 直达标签视图（按创建时间倒序，最新复盘排在最前）。
 * 点击复盘标题即可跳到 YAF 中该次纪律复盘所在的笔记列表。
 */
export function buildYafReviewTagUrl(env?: { YAF_MCP_URL?: string }): string {
  let origin = 'https://yaf.benttey.de5.net'
  try {
    if (env?.YAF_MCP_URL) origin = new URL(env.YAF_MCP_URL).origin
  } catch {
    /* 配置异常时回退默认域名 */
  }
  return `${origin}/#tag=${encodeURIComponent(NOTE_TAG)}`
}

/** 判断一行是否已保存了真正由 AI 生成的完整复盘（空 JSON 或规则兜底不算，保护时只保护真复盘）。 */
export function hasRealAiReview(row: ReviewRow): boolean {
  if (!row.model || row.model === '规则降级' || row.model === '规则兜底') return false
  const doc = parseJson<Partial<DisciplineReview>>(row.review_json, {})
  if (
    isPartialReviewLike({
      status: row.status,
      summary: row.summary,
      kline_meta: row.kline_meta,
      review: doc
    })
  ) {
    return false
  }
  return Boolean(
    String(row.summary || '').trim() && (String(doc.summary || '').trim() || doc.problems?.length || doc.trades?.length)
  )
}

/** 判断一行是否为「仅单笔分析占位」记录（兼容历史已存在的占位行，不把它当成整日 AI 评级）。 */
export function isPartialReviewLike(input: {
  status?: string
  summary?: string | null
  kline_meta?: string | null
  review?: any
}): boolean {
  if (input.status === 'partial' || input.review?.partial_day === true) return true
  if (String(input.summary || '').includes('尚未生成整日总结')) return true
  const meta =
    typeof input.kline_meta === 'string' ? parseJson<Record<string, any>>(input.kline_meta, {}) : input.kline_meta || {}
  return Boolean(meta?.single_trade_id)
}

export function summarizeVerdictCounts(items: Array<{ verdict?: string }> | undefined) {
  const counts = { good: 0, mixed: 0, mistake: 0, unclear: 0 }
  for (const item of items || []) {
    if (item.verdict === 'good') counts.good += 1
    else if (item.verdict === 'mixed') counts.mixed += 1
    else if (item.verdict === 'mistake') counts.mistake += 1
    else counts.unclear += 1
  }
  return counts
}

/** 列表/日历用的轻量序列化：标记部分指正与规则兜底，避免历史占位或兜底行在日历上显示成「一般」。 */
export function serializeReviewListItem(row: {
  trade_date: string
  verdict: string
  summary: string
  model: string | null
  kline_meta?: string | null
  updated_at: string
}) {
  const isPartial = isPartialReviewLike({ summary: row.summary, kline_meta: row.kline_meta })
  const isFallback = row.model === '规则降级'
  return {
    trade_date: row.trade_date,
    verdict: isPartial ? '部分指正' : isFallback ? '规则兜底' : row.verdict,
    summary: beautifyHoldDurationInText(row.summary || ''),
    model: row.model,
    is_partial: isPartial,
    is_fallback: isFallback,
    updated_at: row.updated_at
  }
}

export function serializeReview(row: ReviewRow, noteUrl = buildYafReviewTagUrl()) {
  const rawReview = parseJson<DisciplineReview | null>(row.review_json, null)
  const klineMeta = parseJson<Record<string, any>>(row.kline_meta, {})
  const isPartial = isPartialReviewLike({
    status: row.status,
    summary: row.summary,
    kline_meta: row.kline_meta,
    review: rawReview
  })
  const isFallback = row.model === '规则降级'
  const review: DisciplineReview | null = rawReview
    ? {
        ...rawReview,
        summary: beautifyHoldDurationInText(rawReview.summary || row.summary || ''),
        trades: (rawReview.trades || []).map((item) => ({
          ...item,
          comment: beautifyHoldDurationInText(item.comment || '')
        }))
      }
    : null
  const aiError = isFallback
    ? rawReview?.ai_error ||
      String(row.summary || '').match(/(?:AI [^。，]*超时|AI [^。，]*不可用|AI [^。，]*失败)/)?.[0] ||
      'AI 未成功完成本次分析'
    : rawReview?.ai_error || null

  return {
    date: row.trade_date,
    status: row.status,
    summary: review?.summary || beautifyHoldDurationInText(row.summary || ''),
    verdict: isPartial ? '部分指正' : isFallback ? '无法判断' : row.verdict,
    review,
    markdown: row.markdown,
    model: row.model,
    data_source: row.data_source,
    kline_meta: klineMeta,
    note_memo_id: row.note_memo_id,
    note_url: noteUrl,
    note_uploaded_at: row.note_uploaded_at,
    note_error: row.note_error,
    is_partial: isPartial,
    is_fallback: isFallback,
    ai_error: aiError,
    verdict_counts: review?.verdict_counts || summarizeVerdictCounts(review?.trades),
    created_at: formatBeijingTimestamp(row.created_at),
    updated_at: formatBeijingTimestamp(row.updated_at)
  }
}

/** 按日期读取已保存的纪律复盘（供路由与 MCP get_discipline_review 共用）。 */
export async function queryDisciplineReview(db: D1Database, date: string, env?: { YAF_MCP_URL?: string }) {
  const row = await db.prepare('SELECT * FROM discipline_reviews WHERE trade_date=?').bind(date).first<ReviewRow>()
  if (!row) return null
  return serializeReview(row, buildYafReviewTagUrl(env))
}

function shortModelLabel(model: string): string {
  return model.split('/').pop() || model
}

/** 从 Workers AI 各种返回结构中稳健提取文本与 JSON 对象（兼容字符串/对象 response、OpenAI content 数组、think 标签）。 */
function extractAiPayloadContent(payload: any): unknown {
  if (payload === null || payload === undefined) return null
  if (typeof payload === 'string') return extractJsonObject(payload)
  if (typeof payload !== 'object') return null
  if (payload.response && typeof payload.response === 'object') return payload.response

  const texts: string[] = []
  if (typeof payload.response === 'string') texts.push(payload.response)
  const msgContent = payload?.choices?.[0]?.message?.content
  if (typeof msgContent === 'string') texts.push(msgContent)
  else if (Array.isArray(msgContent)) {
    const joined = msgContent.map((part: any) => (typeof part === 'string' ? part : String(part?.text || ''))).join('')
    if (joined.trim()) texts.push(joined)
  }
  if (typeof payload?.result?.response === 'string') texts.push(payload.result.response)
  if (typeof payload?.output_text === 'string') texts.push(payload.output_text)

  for (const text of texts) {
    if (!text.trim()) continue
    const parsed = extractJsonObject(text)
    if (parsed) return parsed
  }
  if (payload.summary !== undefined || payload.trades !== undefined || payload.comment !== undefined) {
    return payload
  }
  return null
}

async function runAiBindingOnce(
  env: Bindings,
  model: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<any> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      (env.AI.run as any)(model, params),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`AI 响应超时（>${Math.round(timeoutMs / 1000)}秒未返回）`)),
          timeoutMs
        )
      })
    ])
  } finally {
    // 无论成功、报错还是超时都必须清掉计时器，避免悬挂定时器误触发。
    if (timer) clearTimeout(timer)
  }
}

export async function requestAiReview(
  env: Bindings,
  system: string,
  user: string,
  options: { maxTokens?: number; timeoutMs?: number; models?: string[]; isValid?: (raw: unknown) => boolean } = {}
): Promise<{ raw: unknown; model: string; error?: string }> {
  const cfModels = [
    ...new Set(
      options.models?.length
        ? options.models
        : [env.AI_MODEL_PRIMARY || PRIMARY_MODEL, env.AI_MODEL_FALLBACK || FALLBACK_MODEL, THIRD_MODEL]
    )
  ]
  const customSettings = await readCustomAiSettings(env.DB).catch(() => ({ ...DEFAULT_CUSTOM_AI_SETTINGS }))
  const customTargets = customSettings.models.slice(0, 8).map((model) => ({ kind: 'custom' as const, model }))
  const cfTargets = cfModels.map((model) => ({ kind: 'cf' as const, model }))

  let targets: Array<{ kind: 'cf' | 'custom'; model: string }>
  switch (customSettings.provider_mode) {
    case 'custom_only':
      targets = customTargets
      break
    case 'custom_first':
      targets = [...customTargets, ...cfTargets]
      break
    case 'cf_first':
      targets = [...cfTargets, ...customTargets]
      break
    default:
      targets = cfTargets
  }

  const errors: string[] = []
  if (!targets.length) {
    errors.push('未配置任何可用模型（自定义模式已开启但未填写接口或模型）')
  }

  const maxTokens = options.maxTokens ?? 4096
  const timeoutMs = options.timeoutMs ?? 45_000
  let cfSeen = 0

  for (const target of targets) {
    if (target.kind === 'custom') {
      if (!customSettings.base_url) {
        errors.push('自定义接口地址未填写')
        continue
      }
      const customTimeout = Math.min(150_000, Math.max(timeoutMs, customSettings.timeout_ms || 60_000))
      try {
        const res = await callCustomOpenAiChat(env, target.model, system, user, {
          maxTokens,
          timeoutMs: customTimeout
        })
        const raw = extractAiPayloadContent({ response: res.text || undefined })
        const valid = Boolean(raw) && (!options.isValid || options.isValid(raw))
        await recordAiUsage(env.DB, {
          model: `[自定义] ${target.model}`,
          tokensIn: res.tokensIn,
          tokensOut: res.tokensOut,
          neurons: 0, // 自定义接口不消耗 Cloudflare Neurons 额度
          success: valid,
          estimated: res.estimated
        })
        if (valid) return { raw, model: `${target.model}（自定义）` }
        errors.push(`[自定义]${target.model}：返回内容为空或缺少必需字段`)
      } catch (error) {
        const msg = error instanceof Error ? error.message : '自定义模型调用失败'
        await recordAiUsage(env.DB, {
          model: `[自定义] ${target.model}`,
          tokensIn: estimateTokensFromText(`${system}\n${user}`),
          tokensOut: 0,
          neurons: 0,
          success: false,
          estimated: true
        })
        errors.push(`[自定义]${target.model}：${msg.slice(0, 90)}`)
      }
      continue
    }

    // Cloudflare Workers AI 内置模型目标
    if (!env.AI) {
      if (!errors.includes('Workers AI 未绑定')) errors.push('Workers AI 未绑定')
      continue
    }
    const model = target.model
    cfSeen += 1
    const maxAttemptsForModel = cfSeen === 1 ? 2 : 1
    for (let attempt = 0; attempt < maxAttemptsForModel; attempt += 1) {
      let payload: any = null
      try {
        const params: Record<string, unknown> = {
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
          ],
          temperature: 0.15,
          max_tokens: maxTokens
        }
        payload = await runAiBindingOnce(env, model, params, timeoutMs)
        const raw = extractAiPayloadContent(payload)
        const valid = Boolean(raw) && (!options.isValid || options.isValid(raw))
        const u = extractUsageTokens(payload, system, user)
        await recordAiUsage(env.DB, {
          model,
          tokensIn: u.tokensIn,
          tokensOut: u.tokensOut,
          neurons: computeNeurons(model, u.tokensIn, u.tokensOut),
          success: valid,
          estimated: u.estimated
        })
        if (valid) return { raw, model }
        const invalidMsg = '返回内容为空或缺少必需字段（非有效业务 JSON）'
        if (attempt + 1 < maxAttemptsForModel) {
          await new Promise((r) => setTimeout(r, 500))
          continue
        }
        errors.push(`${shortModelLabel(model)}：${invalidMsg}`)
        break
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'AI 调用失败'
        const isTimeout = /超时|timeout/i.test(msg)
        const u = extractUsageTokens(payload, system, user)
        await recordAiUsage(env.DB, {
          model,
          tokensIn: u.tokensIn,
          tokensOut: u.tokensOut,
          neurons: computeNeurons(model, u.tokensIn, u.tokensOut),
          success: false,
          estimated: true
        })
        if (!isTimeout && attempt + 1 < maxAttemptsForModel) {
          await new Promise((r) => setTimeout(r, 600))
          continue
        }
        errors.push(`${shortModelLabel(model)}：${msg.slice(0, 80)}`)
        break
      }
    }
  }

  const error = errors.join('；') || 'AI 未返回结果'
  await recordAiUsage(env.DB, {
    model: '规则降级',
    tokensIn: 0,
    tokensOut: 0,
    neurons: 0,
    success: false,
    estimated: true,
    countCall: false,
    usedRuleFallback: true
  })
  return { raw: null, model: '规则降级', error }
}

async function uploadNote(env: Bindings, review: ReviewRow): Promise<{ memoId: string | null; error: string | null }> {
  if (!env.YAF_MCP_TOKEN) return { memoId: null, error: '未配置 YAF_MCP_TOKEN，暂未上传到笔记' }
  try {
    const result = await yafAddMemo(review.markdown, { token: env.YAF_MCP_TOKEN, url: env.YAF_MCP_URL })
    return { memoId: result.memoId, error: null }
  } catch (error) {
    return { memoId: null, error: error instanceof Error ? error.message : '上传笔记失败' }
  }
}

/** 删除旧版复盘笔记：最多尝试 2 次；「memo 不存在」视为已删除（幂等），避免 D1 副本延迟造成误报。 */
async function deleteOldNote(env: Bindings, memoId: string): Promise<{ ok: boolean; error: string | null }> {
  if (!env.YAF_MCP_TOKEN) return { ok: false, error: '未配置 YAF_MCP_TOKEN' }
  let lastError = '删除旧笔记失败'
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 700))
    try {
      await yafDeleteMemo(memoId, { token: env.YAF_MCP_TOKEN, url: env.YAF_MCP_URL, timeoutMs: 12_000 })
      return { ok: true, error: null }
    } catch (error) {
      lastError = error instanceof Error ? error.message : '删除旧笔记失败'
      if (attempt === 1 && lastError.includes('memo 不存在')) return { ok: true, error: null }
    }
  }
  return { ok: false, error: lastError.slice(0, 200) }
}

/** 从批次模型返回中提取原始逐笔数组（支持 {trades:[...]}、纯数组、单条对象）。 */
function extractRawBatchItems(raw: unknown): any[] {
  if (!raw || typeof raw !== 'object') return Array.isArray(raw) ? raw : []
  if (Array.isArray(raw)) return raw
  const obj = raw as Record<string, any>
  if (Array.isArray(obj.trades)) return obj.trades
  if (obj.verdict || obj.comment) return [obj]
  return []
}

/** 均衡切分批次：n=39 切为 [10,10,10,9] 而非 [10,10,10,9] 以外的 10+1 尾巴批，充分利用并发又不留 1 笔小批。 */
export function splitBalancedBatches<T>(list: T[], batchSize = 10): T[][] {
  if (!list.length) return []
  const batchCount = Math.ceil(list.length / batchSize)
  const base = Math.floor(list.length / batchCount)
  let remainder = list.length % batchCount
  const out: T[][] = []
  let cursor = 0
  for (let i = 0; i < batchCount; i += 1) {
    const size = base + (remainder > 0 ? 1 : 0)
    if (remainder > 0) remainder -= 1
    out.push(list.slice(cursor, cursor + size))
    cursor += size
  }
  return out
}

/** 有限并发池：默认最多 4 个逐笔批次同时请求 AI，避免瞬时并发过高触发限流。 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await fn(items[current], current)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * 生成某日纪律复盘（日评 + 逐笔指正 + 记忆候选 + 可选 YAF 上传）。
 * 同步路由与 Workflow 后台任务共用；传 step 时按「行情上下文 → AI 分析 → 落库与 YAF」三段持久化执行。
 */
export async function runDayReview(
  env: Bindings,
  date: string,
  hooks: DisciplineJobHooks = {}
): Promise<Record<string, any>> {
  const settings = await readDisciplineSettings(env.DB)
  if (!settings.ai_review_enabled) throw new Error('AI 纪律复盘已在「设置 → 纪律复盘」中关闭')

  await setJobStage(env, hooks, 'day-market-start', 5, 100, '正在拉取行情 K 线…')
  const prepared = await runStep(
    hooks.step,
    '复盘1-拉取行情与构建上下文',
    { retries: { limit: 2, delay: '3 seconds' }, timeout: '4 minutes' },
    async () => {
      const trades = await readTrades(env.DB, date)
      if (!trades.length) throw new Error('这一天没有交易记录，无法进行纪律复盘')
      const summary = buildSummary(trades)
      const symbols = [...new Set(trades.map((trade) => trade.symbol))]
      const fetched = await fetchKlinesForSymbols(symbols, date, {
        auth: env.FX_MCP_AUTH,
        url: env.FX_MCP_URL,
        days: 2,
        includeNextDayTail: true
      })
      const summarySymbols = Object.fromEntries(
        Object.entries(fetched.symbols).map(([key, val]) => [
          key,
          { ...val, bars: val.bars.filter((bar) => bar.time.slice(0, 10) <= date) }
        ])
      )
      const marketContexts = buildMarketContext(symbols, date, summarySymbols)
      const tradeContexts = Object.fromEntries(
        trades.map((trade) => {
          const item = fetched.symbols[trade.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()]
          return [trade.id, buildTradeMarketContext(trade, item?.bars || [], { alignMt5: true })]
        })
      )
      const memoryRows = await env.DB.prepare(
        "SELECT kind, content, trigger_text, pinned FROM discipline_memories WHERE pinned = 1 OR source = 'manual' OR content GLOB '*[0-9]*' ORDER BY pinned DESC, updated_at DESC LIMIT 30"
      ).all()
      // 取最近一个更早、且定了非空明日规则的交易日作为「昨日规则」基准（跳过周末/未复盘日）
      const prevRows = await env.DB.prepare(
        'SELECT trade_date, review_json FROM discipline_reviews WHERE trade_date < ? ORDER BY trade_date DESC LIMIT 6'
      )
        .bind(date)
        .all<{ trade_date: string; review_json: string }>()
      let previousRules: { date: string; rules: string[] } | null = null
      for (const row of prevRows.results || []) {
        const doc = parseJson<Partial<DisciplineReview>>(row.review_json, {})
        const rules = Array.isArray(doc.tomorrow_rules)
          ? doc.tomorrow_rules
              .map((r) => String(r || '').trim())
              .filter((r) => Boolean(r) && isQuantifiedRule(r))
              .slice(0, 3)
          : []
        if (rules.length) {
          previousRules = { date: String(row.trade_date), rules }
          break
        }
      }
      const promptMemories = (memoryRows.results || []).map((row: any) => ({
        kind: String(row.kind || 'insight'),
        content: String(row.content || ''),
        trigger_text: row.trigger_text ? String(row.trigger_text) : null,
        pinned: Boolean(row.pinned)
      }))
      const dataSource = fetched.provider === 'fx_mcp' ? '行情 MCP（1 分钟，T-2~T）' : '无行情数据（仅交易记录）'
      const klineMeta = {
        provider: fetched.provider,
        requests: fetched.requests,
        warnings: fetched.warnings.slice(0, 6),
        symbols: Object.fromEntries(
          Object.entries(fetched.symbols).map(([symbol, item]) => [
            symbol,
            {
              provider: item.provider,
              source_symbol: item.sourceSymbol,
              bars: item.bars.length,
              days: [...new Set(item.bars.map((bar) => bar.time.slice(0, 10)))],
              ...(item.warning ? { warning: item.warning } : {})
            }
          ])
        )
      }
      return {
        trades,
        summary,
        marketContexts,
        tradeContexts,
        promptMemories,
        previousRules,
        warnings: fetched.warnings,
        provider: fetched.provider,
        dataSource,
        klineMeta
      }
    }
  )
  const trades = prepared.trades

  await setJobStage(env, hooks, 'day-ai-start', 30, 100, 'AI 并行生成日评总评与分批逐笔指正…')
  const analyzed = await runStep(
    hooks.step,
    '复盘2-AI 生成复盘内容',
    { retries: { limit: 1, delay: '5 seconds' }, timeout: '12 minutes' },
    async () => {
      const settingsForRules = await readDisciplineSettings(env.DB)
      const effectivePreviousRules = settingsForRules.rule_check_enabled ? prepared.previousRules : null
      const contextTrades = trades.slice(0, 100)
      const factsMap = buildTradeSequenceFacts(contextTrades)
      const validIds = new Set(contextTrades.map((t) => t.id))

      // 1) 总评 Prompt（输出 ~1000-1400 token）与 2) 分批逐笔 Prompt（每批 ~10 笔、输出 ~900 token）同时并行发起。
      //    单个模型单次超时上限分别为 50s / 42s，远小于 Workflow 步骤 6 分钟超时；批次之间互不拖累。
      const dayPrompt = buildDaySummaryPrompt(
        date,
        contextTrades,
        prepared.summary,
        prepared.marketContexts,
        prepared.tradeContexts,
        prepared.warnings,
        prepared.promptMemories,
        { previousRules: effectivePreviousRules }
      )
      const batches = splitBalancedBatches(contextTrades, 10)
      const memoriesBrief = prepared.promptMemories.map((m) => ({ content: m.content, pinned: m.pinned }))

      const [dayAi, batchAiResults] = await Promise.all([
        requestAiReview(env, dayPrompt.system, dayPrompt.user, {
          maxTokens: 2400,
          timeoutMs: 50_000,
          isValid: (raw) =>
            Boolean(raw && typeof (raw as any).summary === 'string' && (raw as any).summary.trim().length > 0)
        }),
        mapWithConcurrency(batches, 4, async (batch) => {
          const batchPrompt = buildTradeBatchPrompt(date, batch, prepared.tradeContexts, factsMap, {
            previousRules: effectivePreviousRules,
            memories: memoriesBrief
          })
          const res = await requestAiReview(env, batchPrompt.system, batchPrompt.user, {
            maxTokens: 1800,
            timeoutMs: 42_000,
            isValid: (raw) => extractRawBatchItems(raw).length >= Math.max(1, Math.ceil(batch.length * 0.6))
          })
          return { batch, res }
        })
      ])

      const tradeItemMap = new Map<number, ReviewTradeItem>()
      for (const { batch, res } of batchAiResults) {
        if (!res.raw) continue
        const batchIds = new Set(batch.map((t) => t.id))
        const rawList: any[] = Array.isArray(res.raw)
          ? res.raw
          : Array.isArray((res.raw as any)?.trades)
            ? (res.raw as any).trades
            : (res.raw as any)?.verdict || (res.raw as any)?.comment
              ? [res.raw]
              : []
        for (const rawItem of rawList) {
          let tradeId = Number(rawItem?.trade_id ?? rawItem?.id)
          // 模型偶尔漏写 trade_id：仅在单元素批次中可唯一归属时回填，严禁按位置硬塞多笔。
          if (!batchIds.has(tradeId) && batch.length === 1 && rawList.length === 1) tradeId = batch[0].id
          if (!batchIds.has(tradeId)) continue
          const trade = batch.find((t) => t.id === tradeId)!
          const item = normalizeTradeCritiqueItem(rawItem, trade, prepared.tradeContexts[tradeId])
          if (item) tradeItemMap.set(tradeId, item)
        }
      }

      // 只有真正缺失（或解析无效）的逐笔槽位用本地规则补全；其他批次成功仍保留 AI 点评。
      let localFallbackCount = 0
      const orderedItems: ReviewTradeItem[] = contextTrades.map((trade) => {
        const found = tradeItemMap.get(trade.id)
        if (found) return found
        localFallbackCount += 1
        return buildTradeRuleCritique(trade, prepared.tradeContexts[trade.id], factsMap.get(trade.id))
      })

      const dayPart = normalizeDaySummaryPart(dayAi.raw, validIds)
      if (dayPart) {
        const review = normalizeReview(
          {
            summary: dayPart.summary,
            verdict: dayPart.verdict,
            problems: dayPart.problems,
            trades: orderedItems,
            tomorrow_rules: dayPart.tomorrow_rules,
            cooling_line: dayPart.cooling_line,
            rule_checks: dayPart.rule_checks
          },
          contextTrades,
          prepared.tradeContexts
        )
        if (!review) throw new Error('日评总评规整失败')

        review.rule_checks = synthesizeRuleChecks(
          effectivePreviousRules,
          review.rule_checks,
          settingsForRules.rule_check_enabled
        )
        if (review.rule_checks.length && effectivePreviousRules) {
          review.rule_check_source_date = effectivePreviousRules.date
        }
        review.tomorrow_rules = ensureQuantifiedRules(review.tomorrow_rules, prepared.summary, {
          mustKeepRules: mustKeepRulesFromChecks(review.rule_checks)
        })
        review.trades = orderedItems.map((item) => ({
          ...item,
          comment: beautifyHoldDurationInText(item.comment)
        }))
        // 日评级由逐笔分布 + 硬性行为红线确定性校准，保证与逐笔判定一致、不再清一色「一般」。
        const calibrated = calibrateDayVerdict(review.trades, prepared.summary, review.problems)
        review.verdict = calibrated.verdict
        review.verdict_counts = calibrated.counts
        if (localFallbackCount > 0) review.partial_fallback_count = localFallbackCount
        review.ai_error = null

        const model = dayAi.model
        const aiError = localFallbackCount > 0 ? `其中 ${localFallbackCount} 笔逐笔由本地规则补全` : ''
        const markdown = buildMarkdown(date, review, prepared.summary, {
          model,
          dataSource: prepared.dataSource,
          warnings: prepared.warnings,
          trades
        })
        return { review, model, aiError, isFallback: false, markdown }
      }

      // 日评总评三模型全失败：用本地规则总评 + 已成功的 AI 逐笔（若有）形成参考结果，明确标注规则兜底。
      const reason = dayAi.error || 'AI 日评总评未返回有效结果'
      const ruleItems = contextTrades.map(
        (trade) =>
          tradeItemMap.get(trade.id) ||
          buildTradeRuleCritique(trade, prepared.tradeContexts[trade.id], factsMap.get(trade.id))
      )
      const fallback = buildFallbackReview(date, contextTrades, prepared.summary, reason, { tradeItems: ruleItems })
      fallback.rule_checks = synthesizeRuleChecks(
        effectivePreviousRules,
        undefined,
        settingsForRules.rule_check_enabled
      )
      if (fallback.rule_checks.length && effectivePreviousRules)
        fallback.rule_check_source_date = effectivePreviousRules.date
      fallback.verdict_counts = summarizeVerdictCounts(ruleItems)
      const model = '规则降级'
      const markdown = buildMarkdown(date, fallback, prepared.summary, {
        model,
        dataSource: prepared.dataSource,
        warnings: prepared.warnings,
        trades
      })
      return { review: fallback, model, aiError: reason, isFallback: true, markdown }
    }
  )

  await setJobStage(env, hooks, 'day-save-start', 80, 100, '正在保存复盘并同步 YAF 笔记…')
  const outcome = await runStep(
    hooks.step,
    '复盘3-写入数据库与同步 YAF',
    { retries: { limit: 1, delay: '3 seconds' }, timeout: '3 minutes' },
    async () => {
      const { review, model, aiError, isFallback, markdown } = analyzed
      const settings = await readDisciplineSettings(env.DB)
      const existing = await readReview(env.DB, date)

      // 已有真实完整 AI 复盘时，本次 AI 彻底失败绝不用规则兜底覆盖；直接报错保留原结果。
      if (isFallback && existing && hasRealAiReview(existing)) {
        throw new Error(`本次 AI 未成功完成（${aiError}），已保留原有 AI 复盘不被覆盖，请稍后点击重新分析`)
      }

      const fingerprint = await sha256Text(
        JSON.stringify({
          date,
          trades: trades.map((trade) => [
            trade.id,
            trade.entry_time,
            trade.exit_time,
            trade.return_amount,
            trade.lots,
            trade.review
          ]),
          model,
          provider: prepared.provider
        })
      )

      // 规则兜底结果只存本地供参考，绝不自动上传/覆盖 YAF 笔记；AI 成功后自动先传新版再删旧版。
      const shouldUpload =
        settings.auto_upload_note && !isFallback && (!existing?.note_memo_id || existing.markdown !== markdown)
      let memoId = existing?.note_memo_id || null
      let noteUploadedAt = existing?.note_uploaded_at || null
      let noteError: string | null = existing?.note_error || null
      let noteWarning: string | null = null
      if (shouldUpload) {
        const uploaded = await uploadNote(env, {
          ...(existing || ({} as ReviewRow)),
          markdown
        } as ReviewRow)
        if (uploaded.memoId) {
          const previousMemoId = existing?.note_memo_id || null
          memoId = uploaded.memoId
          noteUploadedAt = new Date().toISOString().replace('T', ' ').slice(0, 19)
          noteError = null
          // 先确保新版上传成功，再删除旧版，任何失败都不会两头丢笔记。
          if (previousMemoId && previousMemoId !== uploaded.memoId) {
            const removed = await deleteOldNote(env, previousMemoId)
            if (!removed.ok) {
              noteWarning = `新版笔记已上传，但旧版笔记删除失败（可在 YAF 手动清理）：${removed.error}`
            }
          }
        } else {
          noteError = uploaded.error
        }
      } else if (isFallback && settings.auto_upload_note) {
        noteWarning = '本次 AI 未成功，已保存本地规则统计参考，不自动上传或覆盖 YAF 笔记'
      }

      const rowStatus = 'completed'
      const rowVerdict = isFallback ? '无法判断' : review.verdict
      await env.DB.prepare(
        `INSERT INTO discipline_reviews
         (trade_date,status,summary,verdict,review_json,markdown,model,data_source,kline_meta,input_fingerprint,note_memo_id,note_uploaded_at,note_error,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))
         ON CONFLICT(trade_date) DO UPDATE SET
           status=excluded.status, summary=excluded.summary, verdict=excluded.verdict,
           review_json=excluded.review_json, markdown=excluded.markdown, model=excluded.model,
           data_source=excluded.data_source, kline_meta=excluded.kline_meta,
           input_fingerprint=excluded.input_fingerprint, note_memo_id=excluded.note_memo_id,
           note_uploaded_at=excluded.note_uploaded_at, note_error=excluded.note_error,
           updated_at=datetime('now')`
      )
        .bind(
          date,
          rowStatus,
          review.summary,
          rowVerdict,
          JSON.stringify(review),
          markdown,
          model,
          prepared.dataSource,
          JSON.stringify(prepared.klineMeta),
          fingerprint,
          memoId,
          noteUploadedAt,
          noteError
        )
        .run()

      if (!isFallback) {
        try {
          // 自清洁：只保留置顶承诺、手动记录与量化规则；规则兜底不写记忆库，避免非 AI 结论污染后续复盘。
          await env.DB.prepare(
            "DELETE FROM discipline_memories WHERE pinned = 0 AND (source = 'auto-rule' OR (source LIKE 'review:%' AND content NOT GLOB '*[0-9]*'))"
          ).run()
          const quantifiedRules = review.tomorrow_rules.filter((r) => isQuantifiedRule(r)).slice(0, 3)
          const evidenceIds = [...new Set(review.problems.flatMap((p) => p.trade_ids || []))].slice(0, 10)
          for (const rule of quantifiedRules) {
            await env.DB.prepare(
              `INSERT INTO discipline_memories (kind, content, trigger_text, pinned, source, evidence_trade_ids)
               VALUES ('rule', ?, ?, 0, 'auto-rule', ?)`
            )
              .bind(rule.slice(0, 200), `${date} 明日规则`, JSON.stringify(evidenceIds))
              .run()
          }
        } catch {
          /* 记忆候选写入失败不影响复盘本身 */
        }
      }

      const saved = await readReview(env.DB, date)
      return {
        full: {
          ...(saved ? serializeReview(saved, buildYafReviewTagUrl(env)) : {}),
          stats: prepared.summary,
          ai_error: aiError || null,
          note_uploaded: Boolean(!isFallback && memoId),
          note_upload_failed: Boolean(shouldUpload && noteError),
          note_warning: noteWarning,
          note_skipped: !settings.auto_upload_note || isFallback,
          note_tag: NOTE_TAG
        },
        compact: {
          date,
          verdict: rowVerdict,
          summary: review.summary,
          model,
          is_fallback: isFallback,
          ai_error: aiError || null,
          updated_at: saved ? formatBeijingTimestamp(saved.updated_at) : '',
          note_uploaded: Boolean(!isFallback && (memoId || saved?.note_memo_id)),
          note_upload_failed: Boolean(shouldUpload && noteError),
          note_warning: noteWarning,
          note_skipped: !settings.auto_upload_note || isFallback
        }
      }
    }
  )

  await finishJob(env, hooks, outcome.compact)
  // 推送复盘结果到订阅了「AI 复盘完成」的自定义 Webhook 渠道（独立 Workflow step，失败不影响复盘结果）
  await runStep(
    hooks.step,
    '复盘4-推送结果到Webhook渠道',
    { retries: { limit: 1, delay: '2 seconds' }, timeout: '1 minute' },
    async () => {
      await sendReviewCompletedPush(env, date, outcome.full, prepared.summary)
      return true
    }
  )
  return outcome.full
}

/** AI 日评完成自动推送（内部完全容错，绝不影响复盘落库与返回；dedupeKey 防 Workflow 重试重复推送）。 */
export async function sendReviewCompletedPush(
  env: Bindings,
  date: string,
  full: Record<string, any>,
  stats: { net?: number; win_rate?: number; total?: number }
): Promise<void> {
  try {
    const verdictLabel = full.is_fallback
      ? '规则兜底（非 AI 评级）'
      : String(full.verdict || full.review?.verdict || '—')
    const items: Array<{ verdict?: string }> = Array.isArray(full.review?.trades) ? full.review.trades : []
    const cnt = (v: string) => items.filter((t) => t.verdict === v).length
    const lines: string[] = []
    if (typeof stats?.net === 'number') {
      lines.push(
        `净盈亏：${stats.net >= 0 ? '+' : ''}${Number(stats.net).toFixed(2)} USD ｜ 胜率 ${Number(stats.win_rate ?? 0).toFixed(1)}% ｜ ${stats.total ?? 0} 笔`
      )
    }
    if (items.length) {
      lines.push(
        `逐笔判定：合规 ${cnt('good')} · 有瑕疵 ${cnt('mixed')} · 失误 ${cnt('mistake')} · 数据不足 ${cnt('unclear')}`
      )
    }
    const summaryText = String(full.review?.summary || full.summary || '').trim()
    if (summaryText) lines.push(`今日结论：${summaryText.slice(0, 220)}`)
    const rules = Array.isArray(full.review?.tomorrow_rules) ? full.review.tomorrow_rules.slice(0, 3) : []
    if (rules.length) {
      lines.push('明日规则：')
      rules.forEach((r: unknown, i: number) => lines.push(`${i + 1}. ${String(r).slice(0, 100)}`))
    }
    await dispatchPushEvent(
      env,
      'review',
      {
        title: `纪律复盘 ${date}：${verdictLabel}`,
        body: lines.join('\n'),
        level: full.is_fallback || verdictLabel === '较差' ? 'warning' : verdictLabel === '合规' ? 'success' : 'info',
        event: 'review'
      },
      {
        dedupeKey: `review:${date}:${String(full.updated_at || '')}:${items.length}:${full.model || ''}`
      }
    )
  } catch (e) {
    console.error('[review-push-error]', String((e as Error)?.message || e))
  }
}

/** 单笔交易 AI 立即分析：只更新该笔逐笔指正，不触碰 YAF 笔记。 */
export async function runSingleTradeAnalysis(
  env: Bindings,
  id: number,
  hooks: DisciplineJobHooks = {}
): Promise<Record<string, any>> {
  const settings = await readDisciplineSettings(env.DB)
  if (!settings.single_analysis_enabled) throw new Error('单笔立即分析已在「设置 → 纪律复盘」中关闭')

  await setJobStage(env, hooks, 'single-start', 15, 100, '正在拉取本笔行情并请求 AI…')
  const analyzed = await runStep(
    hooks.step,
    '单笔1-拉取行情与 AI 分析',
    { retries: { limit: 1, delay: '5 seconds' }, timeout: '8 minutes' },
    async () => {
      const trade = await env.DB.prepare(
        `SELECT id,symbol,direction,entry_time,exit_time,entry_price,exit_price,lots,return_amount,
                risk_reward_ratio,result,timeframe,trade_type,patterns,exit_type,review,mistake_tags
         FROM trades WHERE id=?`
      )
        .bind(id)
        .first<Record<string, any>>()
      if (!trade) throw new Error('交易不存在')

      const entryTime = String(trade.entry_time || '')
      const date = entryTime.slice(0, 10)
      const reviewTrade: ReviewTrade = {
        id: Number(trade.id),
        symbol: String(trade.symbol || ''),
        direction: String(trade.direction || ''),
        entry_time: entryTime,
        exit_time: trade.exit_time ? String(trade.exit_time) : null,
        entry_price: trade.entry_price == null ? null : Number(trade.entry_price),
        exit_price: trade.exit_price == null ? null : Number(trade.exit_price),
        lots: trade.lots == null ? null : Number(trade.lots),
        return_amount: trade.return_amount == null ? null : Number(trade.return_amount),
        risk_reward_ratio: trade.risk_reward_ratio == null ? null : Number(trade.risk_reward_ratio),
        result: trade.result ? String(trade.result) : null,
        timeframe: trade.timeframe ? String(trade.timeframe) : null,
        trade_type: trade.trade_type ? String(trade.trade_type) : null,
        patterns: trade.patterns ? String(trade.patterns) : null,
        exit_type: trade.exit_type ? String(trade.exit_type) : null,
        review: trade.review ? String(trade.review) : null,
        mistake_tags: trade.mistake_tags ? String(trade.mistake_tags) : null
      }

      const fetched = await fetchKlinesForSymbols([reviewTrade.symbol], date, {
        auth: env.FX_MCP_AUTH,
        url: env.FX_MCP_URL,
        days: 1,
        includeNextDayTail: true
      })
      const bars = fetched.symbols[reviewTrade.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()]?.bars || []
      const market = buildTradeMarketContext(reviewTrade, bars, { alignMt5: true })
      const flags = buildKlineFlags(reviewTrade, market)
      const aligned = resolveBeijingTimes(reviewTrade, 'mt5_auto')
      const dayTrades = await readTrades(env.DB, date)
      const factsMap = buildTradeSequenceFacts(dayTrades)
      const seqFacts = factsMap.get(id)

      const memoryRows = await env.DB.prepare(
        "SELECT kind, content, pinned FROM discipline_memories WHERE pinned = 1 OR source = 'manual' OR content GLOB '*[0-9]*' ORDER BY pinned DESC, updated_at DESC LIMIT 15"
      ).all()

      const system = buildSingleCritiqueSystemPrompt()
      const userPayload = {
        trade: {
          trade_id: reviewTrade.id,
          symbol: reviewTrade.symbol,
          direction: reviewTrade.direction,
          entry_price: reviewTrade.entry_price,
          exit_price: reviewTrade.exit_price,
          lots: reviewTrade.lots,
          return_amount: reviewTrade.return_amount,
          risk_reward_ratio: reviewTrade.risk_reward_ratio,
          result: reviewTrade.result,
          exit_type: reviewTrade.exit_type,
          mistake_tags: reviewTrade.mistake_tags,
          review_note: reviewTrade.review,
          entry_time_recorded: reviewTrade.entry_time,
          exit_time_recorded: reviewTrade.exit_time,
          entry_beijing: aligned.entryBeijing,
          exit_beijing: aligned.exitBeijing,
          hold_duration: formatHoldDuration(computeHoldSeconds(reviewTrade))
        },
        sequence_notes: seqFacts?.notes || [],
        kline_market: { ...(marketForAi(market) || market), flags, bars_matched: bars.length > 0 },
        bars_note: bars.length
          ? '已匹配行情K线'
          : '未取到该时段K线（周末/休市/时区差均有可能），请基于成交数据与sequence_notes判定，不要判unclear'
      }
      const ai = await requestAiReview(env, system, JSON.stringify(userPayload), {
        maxTokens: 1600,
        timeoutMs: 40_000,
        isValid: (raw) => {
          const obj: any = raw && typeof raw === 'object' ? raw : null
          const item = Array.isArray(obj?.trades) && obj.trades.length ? obj.trades[0] : obj
          return Boolean(item && typeof item.comment === 'string' && item.comment.trim())
        }
      })

      const rawObj: any = ai.raw && typeof ai.raw === 'object' ? ai.raw : null
      const itemRaw = Array.isArray(rawObj?.trades) && rawObj.trades.length ? rawObj.trades[0] : rawObj
      const verdictMap: Record<string, CritiqueVerdict> = {
        good: 'good',
        mixed: 'mixed',
        mistake: 'mistake',
        unclear: 'unclear',
        合规: 'good',
        有瑕疵: 'mixed',
        错误: 'mistake',
        数据不足: 'unclear'
      }
      let verdict: CritiqueVerdict | '' = verdictMap[String(itemRaw?.verdict || '').trim()] || ''
      let issues: string[] = []
      if (Array.isArray(itemRaw?.issues)) {
        issues = itemRaw.issues.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      } else if (typeof itemRaw?.issues === 'string' && itemRaw.issues.trim()) {
        issues = itemRaw.issues
          .split(/[,，、]/)
          .map((x: string) => x.trim())
          .filter(Boolean)
      }
      issues = issues
        .filter((s) => s !== '无问题' && s !== '无')
        .slice(0, 3)
        .map((s) => s.slice(0, 20))
      let comment =
        typeof itemRaw?.comment === 'string' ? beautifyHoldDurationInText(itemRaw.comment.trim()).slice(0, 300) : ''

      const usedFallback = !ai.raw || !verdict || !comment
      if (usedFallback) {
        const fb = buildTradeRuleCritique(reviewTrade, market, seqFacts)
        verdict = fb.verdict
        if (!issues.length) issues = fb.issues
        if (!comment) comment = fb.comment
      }
      const finalVerdict: CritiqueVerdict = verdict || 'unclear'
      return {
        date,
        aiModel: ai.model,
        usedFallback,
        barsMatched: bars.length > 0,
        item: { trade_id: id, verdict: finalVerdict, issues, comment }
      }
    }
  )

  await setJobStage(env, hooks, 'single-save', 85, 100, '正在写入该笔逐笔指正…')
  const savedPayload = await runStep(
    hooks.step,
    '单笔2-合并写入复盘记录',
    { retries: { limit: 2, delay: '1 second' }, timeout: '1 minute' },
    async () => {
      const { item, date, aiModel, usedFallback, barsMatched } = analyzed
      const existing = await readReview(env.DB, date)
      let savedRow: ReviewRow | null = null
      if (existing) {
        const prevReview = parseJson<DisciplineReview>(existing.review_json, {
          summary: existing.summary || '',
          verdict: existing.verdict || '无法判断',
          problems: [],
          trades: [],
          tomorrow_rules: [],
          cooling_line: ''
        })
        const list = Array.isArray(prevReview.trades) ? [...prevReview.trades] : []
        const idx = list.findIndex((t) => Number(t.trade_id) === id)
        if (idx >= 0) list[idx] = item
        else list.push(item)
        const partialDay = isPartialReviewLike({
          status: existing.status,
          summary: existing.summary,
          kline_meta: existing.kline_meta,
          review: prevReview
        })
        const merged: DisciplineReview = {
          ...prevReview,
          trades: list,
          partial_day: partialDay || undefined,
          verdict_counts: summarizeVerdictCounts(list)
        }
        const nextVerdict = partialDay ? '无法判断' : existing.verdict
        await env.DB.prepare(
          "UPDATE discipline_reviews SET verdict=?, review_json=?, model=CASE WHEN model IS NULL OR model='' OR model='规则降级' THEN ? ELSE model END, updated_at=datetime('now') WHERE trade_date=?"
        )
          .bind(
            nextVerdict,
            JSON.stringify(merged),
            usedFallback && existing.model === '规则降级' ? '规则降级' : aiModel,
            date
          )
          .run()
        savedRow = await readReview(env.DB, date)
      } else {
        const reviewDoc: DisciplineReview = {
          summary: `${date} 单笔 AI 分析（尚未生成整日总结）`,
          verdict: '无法判断',
          problems: [],
          trades: [item],
          tomorrow_rules: [],
          cooling_line: '单笔分析仅更新当前交易点评，完整日评请在纪律页生成。',
          partial_day: true,
          verdict_counts: summarizeVerdictCounts([item])
        }
        const md = `## 单笔逐笔指正（交易 ${id}）\n\n- 判定：${item.verdict}\n- 问题：${item.issues.join('、') || '无'}\n- 点评：${item.comment}\n\n（单笔点评，非整日评级）`
        await env.DB.prepare(
          `INSERT INTO discipline_reviews (trade_date,status,summary,verdict,review_json,markdown,model,data_source,kline_meta,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`
        )
          .bind(
            date,
            'partial',
            reviewDoc.summary,
            '无法判断',
            JSON.stringify(reviewDoc),
            md,
            usedFallback ? '规则兜底' : aiModel,
            barsMatched ? '行情 MCP（1 分钟）' : '仅交易记录',
            JSON.stringify({ single_trade_id: id })
          )
          .run()
        savedRow = await readReview(env.DB, date)
      }
      const updatedAt = formatBeijingTimestamp(savedRow?.updated_at || '')
      const model = usedFallback ? '规则兜底' : aiModel
      return {
        response: { critique: item, updated_at: updatedAt, model, used_fallback: usedFallback },
        compact: { critique: item, updated_at: updatedAt, model, used_fallback: usedFallback, date, trade_id: id }
      }
    }
  )

  await finishJob(env, hooks, savedPayload.compact)
  return savedPayload.response
}

/** 手动重新上传已有复盘到 YAF 笔记（后台任务）。 */
export async function runUploadNoteTask(
  env: Bindings,
  date: string,
  hooks: DisciplineJobHooks = {}
): Promise<Record<string, any>> {
  await setJobStage(env, hooks, 'note-upload', 30, 100, '正在上传到 YAF 笔记…')
  const result = await runStep(
    hooks.step,
    '笔记1-上传并更新记录',
    { retries: { limit: 1, delay: '5 seconds' }, timeout: '2 minutes' },
    async () => {
      const existing = await readReview(env.DB, date)
      if (!existing) return { ok: false as const, error: '请先生成这一天的复盘' }
      if (existing.note_memo_id) {
        return {
          ok: true as const,
          response: { success: true, already: true, note_memo_id: existing.note_memo_id },
          compact: { date, already: true, note_memo_id: existing.note_memo_id }
        }
      }
      const uploaded = await uploadNote(env, existing)
      if (!uploaded.memoId) {
        const err = uploaded.error || '上传笔记失败'
        await env.DB.prepare(
          "UPDATE discipline_reviews SET note_error=?, updated_at=datetime('now') WHERE trade_date=?"
        )
          .bind(err, date)
          .run()
        // 在 step 内返回失败结果而不抛异常，防止 Workflow 自动重试再次上传重复笔记。
        return { ok: false as const, error: err }
      }
      const uploadedAt = new Date().toISOString().replace('T', ' ').slice(0, 19)
      await env.DB.prepare(
        "UPDATE discipline_reviews SET note_memo_id=?, note_uploaded_at=?, note_error=NULL, updated_at=datetime('now') WHERE trade_date=?"
      )
        .bind(uploaded.memoId, uploadedAt, date)
        .run()
      return {
        ok: true as const,
        response: { success: true, note_memo_id: uploaded.memoId, note_uploaded_at: uploadedAt },
        compact: { date, note_memo_id: uploaded.memoId, note_uploaded_at: uploadedAt }
      }
    }
  )
  if (!result.ok) throw new Error(result.error)
  await finishJob(env, hooks, result.compact)
  return result.response
}

/** BackupWorkflow 中执行纪律类后台任务的统一入口：异常时落 failed 状态供任务中心展示，不抛出空重试。 */
export async function runDisciplineWorkflowAction(env: Bindings, step: WorkflowStep, params: BackupWorkflowParams) {
  const hooks: DisciplineJobHooks = { jobId: params.jobId, step }
  try {
    if (params.action === 'discipline_review') {
      return { ok: true, result: await runDayReview(env, params.date || '', hooks) }
    }
    if (params.action === 'discipline_single_analysis') {
      return { ok: true, result: await runSingleTradeAnalysis(env, Number(params.tradeId), hooks) }
    }
    if (params.action === 'discipline_upload_note') {
      return { ok: true, result: await runUploadNoteTask(env, params.date || '', hooks) }
    }
    throw new Error('未知的纪律后台任务类型')
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 500)
    if (params.jobId) {
      await step.do('记录纪律任务失败', { retries: { limit: 3, delay: '1 second' } }, () =>
        updateMaintenanceJob(env, params.jobId!, 'failed', { stage: '失败', error: message })
      )
    }
    return { ok: false, error: message }
  }
}
