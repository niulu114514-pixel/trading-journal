import type { Context, Hono } from 'hono'
import type { AppEnv } from '../app-types'
import { isValidDateKey } from '../lib/stats'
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
import { fetchKlinesForSymbols, checkFxMarketConnection, type MarketHealthResult } from '../services/market'
import { yafAddMemo, yafDeleteMemo, checkYafConnection, type ServiceHealthResult } from '../services/yaf'
import { sha256Text } from '../lib/crypto'
import { z } from 'zod'
import { normalizeMistakeTags } from '../lib/trades'
type CritiqueVerdict = 'good' | 'mixed' | 'mistake' | 'unclear'
import { queryDisciplineOverview } from '../services/discipline-overview'
import { readDisciplineSettings, saveDisciplineSettings } from '../services/discipline-settings'
import { computeNeurons, extractUsageTokens, recordAiUsage, readAiUsageSummary } from '../services/ai-usage'
import { resolveBeijingTimes } from '../lib/market-time'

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

const PRIMARY_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
const FALLBACK_MODEL = '@cf/openai/gpt-oss-20b'
const THIRD_MODEL = '@cf/zai-org/glm-4.7-flash'
const NOTE_TAG = '交易日志/纪律复盘'

function beijingToday(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  try {
    return text ? (JSON.parse(text) as T) : fallback
  } catch {
    return fallback
  }
}

async function readTrades(db: D1Database, date: string): Promise<ReviewTrade[]> {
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

async function readReview(db: D1Database, date: string): Promise<ReviewRow | null> {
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

function serializeReview(row: ReviewRow, noteUrl = buildYafReviewTagUrl()) {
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

interface CachedServiceStatus {
  key: string
  at: number
  market: MarketHealthResult
  yaf_note: ServiceHealthResult
  checked_at: string
}

const SERVICE_STATUS_TTL_MS = 90_000
let serviceStatusCache: CachedServiceStatus | null = null

/** 供测试隔离缓存使用。 */
export function resetDisciplineServiceStatusCache(): void {
  serviceStatusCache = null
}

async function requestAiReview(
  env: AppEnv['Bindings'],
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

async function uploadNote(
  env: AppEnv['Bindings'],
  review: ReviewRow
): Promise<{ memoId: string | null; error: string | null }> {
  if (!env.YAF_MCP_TOKEN) return { memoId: null, error: '未配置 YAF_MCP_TOKEN，暂未上传到笔记' }
  try {
    const result = await yafAddMemo(review.markdown, { token: env.YAF_MCP_TOKEN, url: env.YAF_MCP_URL })
    return { memoId: result.memoId, error: null }
  } catch (error) {
    return { memoId: null, error: error instanceof Error ? error.message : '上传笔记失败' }
  }
}

/** 删除旧版复盘笔记：最多尝试 2 次；「memo 不存在」视为已删除（幂等），避免 D1 副本延迟造成误报。 */
async function deleteOldNote(env: AppEnv['Bindings'], memoId: string): Promise<{ ok: boolean; error: string | null }> {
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
  const summaryEvidence = parts.length
    ? parts.join('，')
    : `盈亏 ${ret.toFixed(2)}，${isFastExit ? '快速离场' : '常规持仓'}`
  const advice =
    verdict === 'mistake'
      ? '建议这类形态下次先列入冷静观察名单，连续出现两次前不再开仓'
      : verdict === 'mixed'
        ? '建议下次开仓前把止损位和入场理由先写下来再下单'
        : '本次执行较稳，继续保持按既定信号进出场'
  return {
    verdict,
    issues,
    comment: `${summaryEvidence}；本笔结果 ${ret >= 0 ? '+' : ''}${ret.toFixed(2)}（AI 暂不可用，规则简评），${advice}。`
  }
}

export function registerDisciplineRoutes(app: Hono<AppEnv>): void {
  app.get('/api/discipline/settings', async (context) => {
    const settings = await readDisciplineSettings(context.env.DB)
    const ai_usage = await readAiUsageSummary(context.env.DB)
    return context.json(
      {
        settings,
        ai_usage,
        models: [
          context.env.AI_MODEL_PRIMARY || PRIMARY_MODEL,
          context.env.AI_MODEL_FALLBACK || FALLBACK_MODEL,
          THIRD_MODEL
        ]
      },
      200,
      { 'Cache-Control': 'no-store' }
    )
  })

  app.put('/api/discipline/settings', async (context) => {
    const raw = await context.req.json().catch(() => ({}))
    try {
      const settings = await saveDisciplineSettings(context.env.DB, raw)
      return context.json({ settings })
    } catch (error) {
      const msg = error instanceof z.ZodError ? '开关参数格式不正确（仅接受布尔值字段）' : '保存设置失败'
      return context.json({ error: msg }, 400)
    }
  })

  // 单笔交易 AI 立即分析：只针对这一笔交易出逐笔指正，合并回当天复盘记录，不改写 YAF 笔记。
  app.post('/api/discipline/trades/:id/analyze', async (context) => {
    const id = Number(context.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return context.json({ error: '交易 ID 无效' }, 400)
    const settings = await readDisciplineSettings(context.env.DB)
    if (!settings.single_analysis_enabled) {
      return context.json({ error: '单笔立即分析已在「设置 → 纪律复盘」中关闭' }, 403)
    }

    const trade = await context.env.DB.prepare(
      `SELECT id,symbol,direction,entry_time,exit_time,entry_price,exit_price,lots,return_amount,
              risk_reward_ratio,result,timeframe,trade_type,patterns,exit_type,review,mistake_tags
       FROM trades WHERE id=?`
    )
      .bind(id)
      .first<Record<string, any>>()
    if (!trade) return context.json({ error: '交易不存在' }, 404)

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

    const symbols = [reviewTrade.symbol]
    const fetched = await fetchKlinesForSymbols(symbols, date, {
      auth: context.env.FX_MCP_AUTH,
      url: context.env.FX_MCP_URL,
      days: 1,
      includeNextDayTail: true
    })
    const bars = fetched.symbols[reviewTrade.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()]?.bars || []
    const market = buildTradeMarketContext(reviewTrade, bars, { alignMt5: true })
    const flags = buildKlineFlags(reviewTrade, market)
    const aligned = resolveBeijingTimes(reviewTrade, 'mt5_auto')

    const memoryRows = await context.env.DB.prepare(
      'SELECT kind, content, pinned FROM discipline_memories ORDER BY pinned DESC, updated_at DESC LIMIT 15'
    ).all()

    const system = [
      '你是一名严格、简洁的交易纪律复盘教练，只针对这一笔交易做具体逐笔指正。',
      '只根据提供的成交数据、对齐后的 K 线特征和历史记忆分析，严禁编造行情点位或指标，不预测下一笔涨跌。',
      'verdict 只能是 good（执行合规）、mixed（有瑕疵）、mistake（纪律失误）、unclear（证据不足）。',
      '只输出一个 JSON 对象：{"verdict":"good|mixed|mistake|unclear","issues":["不超过3个简短问题标签，每个12字内"],"comment":"40-80字具体点评，至少引用一个真实数据（如持仓秒数、当日区间位置、MFE/MAE、价格/盈亏或复盘反馈），并给一条可执行改进"}'
    ].join('\n')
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
      kline_market: { ...market, flags, bars_matched: bars.length > 0 }
    }
    const ai = await requestAiReview(context.env, system, JSON.stringify(userPayload), {
      maxTokens: 800,
      timeoutMs: 22_000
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

    const item = { trade_id: id, verdict: finalVerdict, issues, comment }
    const existing = await readReview(context.env.DB, date)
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
      await context.env.DB.prepare(
        "UPDATE discipline_reviews SET review_json=?, model=CASE WHEN model IS NULL OR model='' THEN ? ELSE model END, updated_at=datetime('now') WHERE trade_date=?"
      )
        .bind(JSON.stringify(merged), ai.model, date)
        .run()
      savedRow = await readReview(context.env.DB, date)
    } else {
      const dayVerdict = verdict === 'good' ? '合规' : verdict === 'mistake' ? '较差' : '一般'
      const reviewDoc: DisciplineReview = {
        summary: `${date} 单笔 AI 分析（尚未生成整日总结）`,
        verdict: dayVerdict,
        problems: [],
        trades: [item],
        tomorrow_rules: [],
        cooling_line: '单笔分析仅更新当前交易点评，完整日评请在纪律页生成。'
      }
      const md = `## 单笔逐笔指正（交易 ${id}）\n\n- 判定：${verdict}\n- 问题：${issues.join('、') || '无'}\n- 点评：${comment}\n\n#交易日志/纪律复盘`
      await context.env.DB.prepare(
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
          ai.model,
          bars.length ? '行情 MCP（1 分钟）' : '仅交易记录',
          JSON.stringify({ single_trade_id: id })
        )
        .run()
      savedRow = await readReview(context.env.DB, date)
    }

    return context.json({
      critique: item,
      updated_at: formatBeijingTimestamp(savedRow?.updated_at || ''),
      model: usedFallback ? '规则兜底' : ai.model,
      used_fallback: usedFallback
    })
  })
  app.get('/api/discipline/context', async (context) => {
    const date = context.req.query('date') || beijingToday()
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    const trades = await readTrades(context.env.DB, date)
    const existing = await readReview(context.env.DB, date)
    const recentRows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,note_memo_id,updated_at FROM discipline_reviews ORDER BY trade_date DESC LIMIT 14'
    ).all()
    return context.json({
      date,
      today: beijingToday(),
      trades,
      summary: buildSummary(trades),
      review: existing ? serializeReview(existing, buildYafReviewTagUrl(context.env)) : null,
      recent: recentRows.results,
      config: {
        market: Boolean(context.env.FX_MCP_AUTH),
        yaf_note: Boolean(context.env.YAF_MCP_TOKEN)
      }
    })
  })

  // 按月返回纪律复盘摘要，供「逐笔指正日历」标记哪些日期已有复盘；不含大段正文。
  app.get('/api/discipline/calendar', async (context) => {
    const month = context.req.query('month') || beijingToday().slice(0, 7)
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return context.json({ error: 'month 必须是 YYYY-MM 格式' }, 400)
    const [year, monthNumber] = month.split('-').map(Number)
    const nextMonth = monthNumber === 12 ? 1 : monthNumber + 1
    const nextYear = monthNumber === 12 ? year + 1 : year
    const start = `${month}-01`
    const end = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`
    const rows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,updated_at FROM discipline_reviews WHERE trade_date >= ? AND trade_date < ? ORDER BY trade_date ASC'
    )
      .bind(start, end)
      .all()
    return context.json({ month, reviews: rows.results })
  })

  app.get('/api/discipline/reviews', async (context) => {
    const limit = Math.max(1, Math.min(60, Number.parseInt(context.req.query('limit') || '20', 10) || 20))
    const rows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,note_memo_id,updated_at FROM discipline_reviews ORDER BY trade_date DESC LIMIT ?'
    )
      .bind(limit)
      .all()
    return context.json(rows.results)
  })

  app.get('/api/discipline/reviews/:date', async (context) => {
    const date = context.req.param('date')
    if (!isValidDateKey(date)) return context.json({ error: '日期格式无效' }, 400)
    const row = await readReview(context.env.DB, date)
    if (!row) {
      if (context.req.query('optional') === '1') {
        return context.json({ date, summary: '', verdict: '', review: null, model: null, updated_at: null })
      }
      return context.json({ error: '这一天还没有复盘记录' }, 404)
    }
    return context.json(serializeReview(row, buildYafReviewTagUrl(context.env)))
  })

  // 真实连接状态检测：实际请求 YAF 与行情 MCP 验证连通与鉴权；90 秒内走内存缓存避免频繁切换日期时拖慢页面。
  app.get('/api/discipline/service-status', async (context) => {
    const env = context.env
    const refresh = context.req.query('refresh') === '1'
    const key = `${env.YAF_MCP_URL || ''}|${env.YAF_MCP_TOKEN || ''}|${env.FX_MCP_URL || ''}|${env.FX_MCP_AUTH || ''}`
    const now = Date.now()
    if (
      !refresh &&
      serviceStatusCache &&
      serviceStatusCache.key === key &&
      now - serviceStatusCache.at < SERVICE_STATUS_TTL_MS
    ) {
      const { key: _key, at: _at, ...rest } = serviceStatusCache
      return context.json({ ...rest, cached: true }, 200, { 'Cache-Control': 'no-store' })
    }

    const [market, yafNote] = await Promise.all([
      checkFxMarketConnection({ auth: env.FX_MCP_AUTH, url: env.FX_MCP_URL, timeoutMs: 8_000 }),
      checkYafConnection({ token: env.YAF_MCP_TOKEN, url: env.YAF_MCP_URL, timeoutMs: 8_000 })
    ])
    const checked_at = new Date().toISOString()
    serviceStatusCache = { key, at: now, market, yaf_note: yafNote, checked_at }
    return context.json({ market, yaf_note: yafNote, checked_at, cached: false }, 200, { 'Cache-Control': 'no-store' })
  })

  app.post('/api/discipline/reviews', async (context) => {
    const settings = await readDisciplineSettings(context.env.DB)
    if (!settings.ai_review_enabled) {
      return context.json({ error: 'AI 纪律复盘已在「设置 → 纪律复盘」中关闭' }, 403)
    }
    const body = (await context.req.json().catch(() => ({}))) as { date?: string }
    const date = body.date || beijingToday()
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    if (date > beijingToday()) return context.json({ error: '不能分析未来日期' }, 400)

    const trades = await readTrades(context.env.DB, date)
    if (!trades.length) return context.json({ error: '这一天没有交易记录，无法进行纪律复盘' }, 400)

    const summary = buildSummary(trades)
    const symbols = [...new Set(trades.map((trade) => trade.symbol))]
    const fetched = await fetchKlinesForSymbols(symbols, date, {
      auth: context.env.FX_MCP_AUTH,
      url: context.env.FX_MCP_URL,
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

    const memoryRows = await context.env.DB.prepare(
      'SELECT kind, content, trigger_text, pinned FROM discipline_memories ORDER BY pinned DESC, updated_at DESC LIMIT 30'
    ).all()
    const promptMemories = (memoryRows.results || []).map((row: any) => ({
      kind: String(row.kind || 'insight'),
      content: String(row.content || ''),
      trigger_text: row.trigger_text ? String(row.trigger_text) : null,
      pinned: Boolean(row.pinned)
    }))
    const prompt = buildPrompt(date, trades, summary, marketContexts, tradeContexts, fetched.warnings, promptMemories)
    const ai = await requestAiReview(context.env, prompt.system, prompt.user)
    let review = ai.raw ? normalizeReview(ai.raw, trades) : null
    let model = ai.model
    let aiError = ai.error || ''
    if (!review) {
      review = buildFallbackReview(date, trades, summary, aiError || 'AI 返回格式不可用')
      model = '规则降级'
      aiError = aiError || 'AI 返回格式不可用'
    }

    const dataSource = fetched.provider === 'fx_mcp' ? '行情 MCP（1 分钟，T-2~T）' : '无行情数据（仅交易记录）'
    const meta = {
      model,
      dataSource,
      warnings: fetched.warnings,
      trades
    }
    const markdown = buildMarkdown(date, review, summary, meta)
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
    const existing = await readReview(context.env.DB, date)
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
        provider: fetched.provider
      })
    )

    const shouldUpload = settings.auto_upload_note && (!existing?.note_memo_id || existing.markdown !== markdown)
    let memoId = existing?.note_memo_id || null
    let noteUploadedAt = existing?.note_uploaded_at || null
    let noteError: string | null = existing?.note_error || null
    let noteWarning: string | null = null
    if (shouldUpload) {
      const uploaded = await uploadNote(context.env, {
        ...(existing || ({} as ReviewRow)),
        markdown
      } as ReviewRow)
      if (uploaded.memoId) {
        const previousMemoId = existing?.note_memo_id || null
        memoId = uploaded.memoId
        noteUploadedAt = new Date().toISOString().replace('T', ' ').slice(0, 19)
        noteError = null
        // YAF MCP 已支持 delete_memo：先确保新版上传成功，再删除旧版，任何失败都不会两头丢笔记。
        if (previousMemoId && previousMemoId !== uploaded.memoId) {
          const removed = await deleteOldNote(context.env, previousMemoId)
          if (!removed.ok) {
            noteWarning = `新版笔记已上传，但旧版笔记删除失败（可在 YAF 手动清理）：${removed.error}`
          }
        }
      } else {
        noteError = uploaded.error
      }
    }

    await context.env.DB.prepare(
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
        dataSource,
        JSON.stringify(klineMeta),
        fingerprint,
        memoId,
        noteUploadedAt,
        noteError
      )
      .run()

    // 将本次 AI 问题转成非置顶的候选长期记忆；同一日期重新分析时只替换未置顶的自动记忆。
    try {
      const source = `review:${date}`
      await context.env.DB.prepare('DELETE FROM discipline_memories WHERE source = ? AND pinned = 0').bind(source).run()
      for (const problem of review.problems.slice(0, 4)) {
        const content = `${problem.title}：${problem.fix || problem.detail}`.slice(0, 400)
        await context.env.DB.prepare(
          `INSERT INTO discipline_memories (kind, content, trigger_text, pinned, source, evidence_trade_ids)
           VALUES ('insight', ?, ?, 0, ?, ?)`
        )
          .bind(content, `${date} 复盘`, source, JSON.stringify(problem.trade_ids || []))
          .run()
      }
    } catch {
      /* 记忆候选写入失败不影响复盘本身 */
    }

    const saved = await readReview(context.env.DB, date)
    return context.json({
      ...(saved ? serializeReview(saved, buildYafReviewTagUrl(context.env)) : {}),
      stats: summary,
      ai_error: aiError || null,
      note_uploaded: Boolean(memoId),
      note_upload_failed: Boolean(shouldUpload && noteError),
      note_warning: noteWarning,
      note_skipped: !settings.auto_upload_note,
      note_tag: NOTE_TAG
    })
  })

  app.post('/api/discipline/reviews/:date/upload-note', async (context) => {
    const date = context.req.param('date')
    if (!isValidDateKey(date)) return context.json({ error: '日期格式无效' }, 400)
    const existing = await readReview(context.env.DB, date)
    if (!existing) return context.json({ error: '请先生成这一天的复盘' }, 404)
    if (existing.note_memo_id) {
      return context.json({ success: true, already: true, note_memo_id: existing.note_memo_id })
    }
    const uploaded = await uploadNote(context.env, existing)
    if (!uploaded.memoId && uploaded.error) {
      await context.env.DB.prepare(
        "UPDATE discipline_reviews SET note_error=?, updated_at=datetime('now') WHERE trade_date=?"
      )
        .bind(uploaded.error, date)
        .run()
      return context.json({ error: uploaded.error }, 502)
    }
    const uploadedAt = new Date().toISOString().replace('T', ' ').slice(0, 19)
    await context.env.DB.prepare(
      "UPDATE discipline_reviews SET note_memo_id=?, note_uploaded_at=?, note_error=NULL, updated_at=datetime('now') WHERE trade_date=?"
    )
      .bind(uploaded.memoId, uploadedAt, date)
      .run()
    return context.json({ success: true, note_memo_id: uploaded.memoId, note_uploaded_at: uploadedAt })
  })

  // ===================== 纪律总览：历史错误、近期最严重错误、AI 记忆库、历史补标 =====================

  const memoryCreateSchema = z.object({
    content: z.string().trim().min(1, '记忆内容不能为空').max(500, '记忆内容最多 500 字'),
    trigger_text: z.string().trim().max(200).nullable().optional(),
    kind: z.enum(['insight', 'pattern', 'commitment']).optional(),
    pinned: z.boolean().optional()
  })
  const memoryUpdateSchema = memoryCreateSchema.partial()

  app.get('/api/discipline/overview', async (context) => {
    return context.json(await queryDisciplineOverview(context.env.DB, context.req.query('window')))
  })

  app.post('/api/discipline/memories', async (context) => {
    const parsed = memoryCreateSchema.safeParse(await context.req.json().catch(() => null))
    if (!parsed.success) return context.json({ error: parsed.error.issues[0]?.message || '记忆参数无效' }, 400)
    const body = parsed.data
    const result = await context.env.DB.prepare(
      `INSERT INTO discipline_memories (kind, content, trigger_text, pinned, source, evidence_trade_ids)
       VALUES (?, ?, ?, ?, 'manual', '[]')`
    )
      .bind(body.kind || 'insight', body.content, body.trigger_text || null, body.pinned ? 1 : 0)
      .run()
    const row = await context.env.DB.prepare('SELECT * FROM discipline_memories WHERE id = ?')
      .bind(Number(result.meta.last_row_id))
      .first<any>()
    return context.json({ success: true, memory: row }, 201)
  })

  app.put('/api/discipline/memories/:id', async (context) => {
    const id = Number(context.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return context.json({ error: '记忆 ID 无效' }, 400)
    const parsed = memoryUpdateSchema.safeParse(await context.req.json().catch(() => null))
    if (!parsed.success) return context.json({ error: parsed.error.issues[0]?.message || '记忆参数无效' }, 400)
    const body = parsed.data
    const current = await context.env.DB.prepare('SELECT * FROM discipline_memories WHERE id = ?').bind(id).first<any>()
    if (!current) return context.json({ error: '记忆不存在' }, 404)
    const nextContent = body.content !== undefined ? body.content : current.content
    const nextTrigger = body.trigger_text !== undefined ? body.trigger_text : current.trigger_text
    const nextKind = body.kind !== undefined ? body.kind : current.kind
    const nextPinned = body.pinned !== undefined ? (body.pinned ? 1 : 0) : current.pinned
    await context.env.DB.prepare(
      `UPDATE discipline_memories SET kind=?, content=?, trigger_text=?, pinned=?, updated_at=datetime('now') WHERE id=?`
    )
      .bind(nextKind, nextContent, nextTrigger, nextPinned, id)
      .run()
    return context.json({ success: true })
  })

  app.delete('/api/discipline/memories/:id', async (context) => {
    const id = Number(context.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return context.json({ error: '记忆 ID 无效' }, 400)
    const result = await context.env.DB.prepare('DELETE FROM discipline_memories WHERE id = ?').bind(id).run()
    return context.json({ success: true, deleted: result.meta.changes || 0 })
  })

  app.post('/api/discipline/trades/tags', async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      updates?: Array<{ trade_id?: number; mistake_tags?: string | string[] | null }>
    } | null
    if (!body || !Array.isArray(body.updates) || !body.updates.length || body.updates.length > 50) {
      return context.json({ error: 'updates 必须是 1–50 条记录' }, 400)
    }
    let updated = 0
    for (const item of body.updates) {
      const id = Number(item?.trade_id)
      if (!Number.isInteger(id) || id <= 0) return context.json({ error: 'trade_id 无效' }, 400)
      const tags = normalizeMistakeTags(item.mistake_tags)
      const result = await context.env.DB.prepare(
        "UPDATE trades SET mistake_tags = ?, updated_at = datetime('now') WHERE id = ?"
      )
        .bind(tags, id)
        .run()
      updated += Number(result.meta.changes || 0)
    }
    return context.json({ success: true, updated })
  })
}
