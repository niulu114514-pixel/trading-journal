import type { WorkflowStep, WorkflowStepConfig } from 'cloudflare:workers'
import type { Bindings } from '../app-types'
import {
  buildFallbackReview,
  buildKlineFlags,
  buildMarketContext,
  buildMarkdown,
  buildPrompt,
  buildSummary,
  buildTradeMarketContext,
  extractJsonObject,
  formatBeijingTimestamp,
  normalizeReview,
  type DisciplineReview,
  type ReviewTrade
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
  enrichCritiqueComment,
  isQuantifiedRule,
  marketForAi,
  mustKeepRulesFromChecks,
  synthesizeRuleChecks,
  buildSingleCritiqueSystemPrompt
} from '../lib/discipline-rules'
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

export function serializeReview(row: ReviewRow, noteUrl = buildYafReviewTagUrl()) {
  return {
    date: row.trade_date,
    status: row.status,
    summary: row.summary,
    verdict: row.verdict,
    review: parseJson<DisciplineReview | null>(row.review_json, null),
    markdown: row.markdown,
    model: row.model,
    data_source: row.data_source,
    kline_meta: parseJson<Record<string, any>>(row.kline_meta, {}),
    note_memo_id: row.note_memo_id,
    note_url: noteUrl,
    note_uploaded_at: row.note_uploaded_at,
    note_error: row.note_error,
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

export async function requestAiReview(
  env: Bindings,
  system: string,
  user: string,
  options: { maxTokens?: number; timeoutMs?: number } = {}
): Promise<{ raw: unknown; model: string; error?: string }> {
  const models = [env.AI_MODEL_PRIMARY || PRIMARY_MODEL, env.AI_MODEL_FALLBACK || FALLBACK_MODEL, THIRD_MODEL]
  if (!env.AI) {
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
    return { raw: null, model: '规则降级', error: 'Workers AI 未绑定' }
  }
  const maxTokens = options.maxTokens ?? 4096
  const timeoutMs = options.timeoutMs ?? 32_000
  let lastError = 'AI 未返回结果'
  for (const model of models) {
    let payload: any = null
    try {
      const result = await Promise.race([
        (env.AI.run as any)(model, {
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
          ],
          temperature: 0.15,
          max_tokens: maxTokens
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('AI 调用超时')), timeoutMs))
      ])
      payload = result as any
      let raw: unknown = null
      if (payload && typeof payload === 'object' && typeof payload.response === 'object') raw = payload.response
      const text =
        typeof payload === 'string'
          ? payload
          : typeof payload?.response === 'string'
            ? payload.response
            : typeof payload?.choices?.[0]?.message?.content === 'string'
              ? payload.choices[0].message.content
              : typeof payload?.result?.response === 'string'
                ? payload.result.response
                : ''
      if (!raw) raw = extractJsonObject(text)
      const u = extractUsageTokens(payload, system, user)
      await recordAiUsage(env.DB, {
        model,
        tokensIn: u.tokensIn,
        tokensOut: u.tokensOut,
        neurons: computeNeurons(model, u.tokensIn, u.tokensOut),
        success: Boolean(raw),
        estimated: u.estimated
      })
      if (raw) return { raw, model }
      lastError = `${model} 返回内容无法解析为 JSON`
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'AI 调用失败'
      const u = extractUsageTokens(payload, system, user)
      await recordAiUsage(env.DB, {
        model,
        tokensIn: u.tokensIn,
        tokensOut: u.tokensOut,
        neurons: computeNeurons(model, u.tokensIn, u.tokensOut),
        success: false,
        estimated: true
      })
    }
  }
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
  return { raw: null, model: '规则降级', error: lastError }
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

function buildSingleRuleCritique(
  trade: ReviewTrade,
  market: ReturnType<typeof buildTradeMarketContext>,
  flags: string[]
): { verdict: CritiqueVerdict; issues: string[]; comment: string } {
  const ret = Number(trade.return_amount || 0)
  const hold = market.hold_seconds
  const isFastExit = hold !== null && hold <= 120
  let verdict: CritiqueVerdict = 'mixed'
  if (flags.length >= 2 || (hold !== null && hold <= 30)) verdict = 'mistake'
  else if (flags.length === 0 && ret >= 0) verdict = 'good'
  const issues = (flags.length ? flags : [ret < 0 ? '单笔亏损需复盘入场依据' : '关注入场信号一致性']).slice(0, 3)
  const parts: string[] = []
  if (hold !== null) parts.push(`持仓 ${hold} 秒`)
  if (market.range_position_pct !== null) parts.push(`入场处于当日区间 ${market.range_position_pct}% 位置`)
  if (market.mfe_pct_60m !== null && market.mae_pct_60m !== null) {
    parts.push(`入场后60分钟最大浮盈/浮亏约 ${market.mfe_pct_60m}% / ${market.mae_pct_60m}%`)
  }
  const safeMarket = marketForAi(market)
  if (hold !== null && hold > 3600) {
    // 长持仓规则简评只引用持仓全程 MFE/MAE，剔除 60 分钟窗口片段，避免误评
    const idx60 = parts.findIndex((p) => p.includes('60分钟'))
    if (idx60 >= 0) parts.splice(idx60, 1)
    if (market.mfe_pct_hold !== null && market.mae_pct_hold !== null) {
      parts.push(
        `持仓全程最大浮盈/浮亏约 ${market.mfe_pct_hold}% / ${market.mae_pct_hold}%${market.hold_window_complete === false ? '（部分区间参考）' : ''}`
      )
    }
  } else if (safeMarket && safeMarket.mfe_pct_60m === null) {
    const idx60 = parts.findIndex((p) => p.includes('60分钟'))
    if (idx60 >= 0) parts.splice(idx60, 1)
  }
  const summaryEvidence = parts.length
    ? parts.join('，')
    : `盈亏 ${ret.toFixed(2)}，${isFastExit ? '快速离场' : '常规持仓'}`
  const advice =
    verdict === 'mistake'
      ? '建议这类形态下次先列入冷静观察名单，同类信号连续出现两次未改善前暂停该形态开仓'
      : verdict === 'mixed'
        ? '建议下次开仓前把止损位和入场理由先写下来再下单，单笔止损后至少等 3 分钟再决定是否重开'
        : '本次执行较稳，继续保持按既定信号进出场'
  return {
    verdict,
    issues,
    comment: `本笔结果 ${ret >= 0 ? '+' : ''}${ret.toFixed(2)}，${summaryEvidence}（规则简评）。${advice}。`
  }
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
              .filter(Boolean)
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

  await setJobStage(env, hooks, 'day-ai-start', 30, 100, 'AI 正在分析全天纪律与逐笔指正…')
  const analyzed = await runStep(
    hooks.step,
    '复盘2-AI 生成复盘内容',
    { retries: { limit: 1, delay: '5 seconds' }, timeout: '6 minutes' },
    async () => {
      const settingsForRules = await readDisciplineSettings(env.DB)
      const effectivePreviousRules = settingsForRules.rule_check_enabled ? prepared.previousRules : null
      const prompt = buildPrompt(
        date,
        trades,
        prepared.summary,
        prepared.marketContexts,
        prepared.tradeContexts,
        prepared.warnings,
        prepared.promptMemories,
        { previousRules: effectivePreviousRules }
      )
      const ai = await requestAiReview(env, prompt.system, prompt.user, { maxTokens: 6144 })
      let review = ai.raw ? normalizeReview(ai.raw, trades, prepared.tradeContexts) : null
      let model = ai.model
      let aiError = ai.error || ''
      if (!review) {
        review = buildFallbackReview(date, trades, prepared.summary, aiError || 'AI 返回格式不可用')
        model = '规则降级'
        aiError = aiError || 'AI 返回格式不可用'
      }
      // 规则层统一质量兜底：昨日验收对齐、未达标规则优先保留迭代、明日规则 100% 含数字阈值且最多 3 条。
      review.rule_checks = synthesizeRuleChecks(
        effectivePreviousRules,
        review.rule_checks,
        settingsForRules.rule_check_enabled
      )
      if (review.rule_checks.length && effectivePreviousRules)
        review.rule_check_source_date = effectivePreviousRules.date
      review.tomorrow_rules = ensureQuantifiedRules(review.tomorrow_rules, prepared.summary, {
        mustKeepRules: mustKeepRulesFromChecks(review.rule_checks)
      })
      review.trades = review.trades.map((item) => {
        const trade = trades.find((t) => t.id === item.trade_id)
        return trade
          ? {
              ...item,
              comment: enrichCritiqueComment(item.comment, trade, prepared.tradeContexts[item.trade_id], item.verdict)
            }
          : item
      })
      const markdown = buildMarkdown(date, review, prepared.summary, {
        model,
        dataSource: prepared.dataSource,
        warnings: prepared.warnings,
        trades
      })
      return { review, model, aiError, markdown }
    }
  )

  await setJobStage(env, hooks, 'day-save-start', 80, 100, '正在保存复盘并同步 YAF 笔记…')
  const outcome = await runStep(
    hooks.step,
    '复盘3-写入数据库与同步 YAF',
    { retries: { limit: 1, delay: '3 seconds' }, timeout: '3 minutes' },
    async () => {
      const { review, model, aiError, markdown } = analyzed
      const settings = await readDisciplineSettings(env.DB)
      const existing = await readReview(env.DB, date)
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

      const shouldUpload = settings.auto_upload_note && (!existing?.note_memo_id || existing.markdown !== markdown)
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
      }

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
          'completed',
          review.summary,
          review.verdict,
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

      try {
        // 自清洁：只保留置顶承诺、手动记录与量化规则；清掉历史按日期堆积的无数字口号记忆，防止套话喂回 AI。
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

      const saved = await readReview(env.DB, date)
      return {
        full: {
          ...(saved ? serializeReview(saved, buildYafReviewTagUrl(env)) : {}),
          stats: prepared.summary,
          ai_error: aiError || null,
          note_uploaded: Boolean(memoId),
          note_upload_failed: Boolean(shouldUpload && noteError),
          note_warning: noteWarning,
          note_skipped: !settings.auto_upload_note,
          note_tag: NOTE_TAG
        },
        compact: {
          date,
          verdict: review.verdict,
          summary: review.summary,
          model,
          updated_at: saved ? formatBeijingTimestamp(saved.updated_at) : '',
          note_uploaded: Boolean(memoId),
          note_upload_failed: Boolean(shouldUpload && noteError),
          note_warning: noteWarning,
          note_skipped: !settings.auto_upload_note
        }
      }
    }
  )

  await finishJob(env, hooks, outcome.compact)
  return outcome.full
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
    { retries: { limit: 1, delay: '5 seconds' }, timeout: '4 minutes' },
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
          exit_beijing: aligned.exitBeijing
        },
        kline_market: { ...(marketForAi(market) || market), flags, bars_matched: bars.length > 0 }
      }
      const ai = await requestAiReview(env, system, JSON.stringify(userPayload), {
        maxTokens: 1200,
        timeoutMs: 24_000
      })

      const rawObj: any = ai.raw && typeof ai.raw === 'object' ? ai.raw : null
      const itemRaw = Array.isArray(rawObj?.trades) && rawObj.trades.length ? rawObj.trades[0] : rawObj
      let verdict: CritiqueVerdict | '' = (
        ['good', 'mixed', 'mistake', 'unclear'].includes(String(itemRaw?.verdict || '').trim())
          ? String(itemRaw?.verdict).trim()
          : ''
      ) as CritiqueVerdict | ''
      let issues: string[] = []
      if (Array.isArray(itemRaw?.issues)) {
        issues = itemRaw.issues.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      } else if (typeof itemRaw?.issues === 'string' && itemRaw.issues.trim()) {
        issues = itemRaw.issues
          .split(/[,，、]/)
          .map((x: string) => x.trim())
          .filter(Boolean)
      }
      issues = issues.slice(0, 3).map((s) => s.slice(0, 24))
      let comment = typeof itemRaw?.comment === 'string' ? itemRaw.comment.trim().slice(0, 300) : ''

      const usedFallback = !ai.raw || !verdict || !comment
      if (usedFallback) {
        const fb = buildSingleRuleCritique(reviewTrade, market, flags)
        verdict = verdict || fb.verdict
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
          verdict: existing.verdict || '一般',
          problems: [],
          trades: [],
          tomorrow_rules: [],
          cooling_line: ''
        })
        const list = Array.isArray(prevReview.trades) ? [...prevReview.trades] : []
        const idx = list.findIndex((t) => Number(t.trade_id) === id)
        if (idx >= 0) list[idx] = item
        else list.push(item)
        const merged: DisciplineReview = { ...prevReview, trades: list }
        await env.DB.prepare(
          "UPDATE discipline_reviews SET review_json=?, model=CASE WHEN model IS NULL OR model='' THEN ? ELSE model END, updated_at=datetime('now') WHERE trade_date=?"
        )
          .bind(JSON.stringify(merged), aiModel, date)
          .run()
        savedRow = await readReview(env.DB, date)
      } else {
        const verdict = item.verdict
        const dayVerdict = verdict === 'good' ? '合规' : verdict === 'mistake' ? '较差' : '一般'
        const reviewDoc: DisciplineReview = {
          summary: `${date} 单笔 AI 分析（尚未生成整日总结）`,
          verdict: dayVerdict,
          problems: [],
          trades: [item],
          tomorrow_rules: [],
          cooling_line: '单笔分析仅更新当前交易点评，完整日评请在纪律页生成。'
        }
        const md = `## 单笔逐笔指正（交易 ${id}）\n\n- 判定：${item.verdict}\n- 问题：${item.issues.join('、') || '无'}\n- 点评：${item.comment}\n\n#交易日志/纪律复盘`
        await env.DB.prepare(
          `INSERT INTO discipline_reviews (trade_date,status,summary,verdict,review_json,markdown,model,data_source,kline_meta,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`
        )
          .bind(
            date,
            'completed',
            reviewDoc.summary,
            dayVerdict,
            JSON.stringify(reviewDoc),
            md,
            aiModel,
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
