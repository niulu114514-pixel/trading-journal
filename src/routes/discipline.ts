import type { Context, Hono } from 'hono'
import type { AppEnv } from '../app-types'
import { isValidDateKey } from '../lib/stats'
import {
  buildFallbackReview,
  buildMarketContext,
  buildMarkdown,
  buildPrompt,
  buildSummary,
  buildTradeMarketContext,
  extractJsonObject,
  normalizeReview,
  type DisciplineReview,
  type ReviewTrade
} from '../lib/discipline'
import { getAllConfig } from '../services/config'
import { fetchKlinesForSymbols } from '../services/market'
import { yafAddMemo } from '../services/yaf'
import { sha256Text } from '../lib/crypto'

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
      `SELECT id,symbol,direction,entry_time,entry_price,exit_price,lots,return_amount,
       risk_reward_ratio,result,timeframe,trade_type,patterns,exit_type,review
       FROM trades WHERE substr(entry_time,1,10)=? ORDER BY entry_time ASC,id ASC LIMIT 200`
    )
    .bind(date)
    .all<Record<string, any>>()
  return rows.results.map((row) => ({
    id: Number(row.id),
    symbol: String(row.symbol || ''),
    direction: String(row.direction || ''),
    entry_time: String(row.entry_time || ''),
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
    review: row.review ?? null
  }))
}

async function readReview(db: D1Database, date: string): Promise<ReviewRow | null> {
  return db.prepare('SELECT * FROM discipline_reviews WHERE trade_date=?').bind(date).first<ReviewRow>()
}

function serializeReview(row: ReviewRow) {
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
    note_uploaded_at: row.note_uploaded_at,
    note_error: row.note_error,
    created_at: row.created_at,
    updated_at: row.updated_at
  }
}

async function requestAiReview(
  env: AppEnv['Bindings'],
  system: string,
  user: string
): Promise<{ raw: unknown; model: string; error?: string }> {
  const models = [env.AI_MODEL_PRIMARY || PRIMARY_MODEL, env.AI_MODEL_FALLBACK || FALLBACK_MODEL, THIRD_MODEL]
  if (!env.AI) return { raw: null, model: '规则降级', error: 'Workers AI 未绑定' }
  let lastError = 'AI 未返回结果'
  for (const model of models) {
    try {
      const result = await Promise.race([
        (env.AI.run as any)(model, {
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
          ],
          temperature: 0.15,
          max_tokens: 2400
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('AI 调用超时')), 32_000))
      ])
      const payload = result as any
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
      if (raw) return { raw, model }
      lastError = `${model} 返回内容无法解析为 JSON`
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'AI 调用失败'
    }
  }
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

export function registerDisciplineRoutes(app: Hono<AppEnv>): void {
  app.get('/api/discipline/context', async (context) => {
    const date = context.req.query('date') || beijingToday()
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    const trades = await readTrades(context.env.DB, date)
    const existing = await readReview(context.env.DB, date)
    const config = await getAllConfig(context.env.DB, context.env.CONFIG_ENCRYPTION_KEY)
    const recentRows = await context.env.DB.prepare(
      'SELECT trade_date,verdict,summary,model,note_memo_id,updated_at FROM discipline_reviews ORDER BY trade_date DESC LIMIT 14'
    ).all()
    return context.json({
      date,
      today: beijingToday(),
      trades,
      summary: buildSummary(trades),
      review: existing ? serializeReview(existing) : null,
      recent: recentRows.results,
      config: {
        twelve_data: Boolean(config.twelve_data_api_key || context.env.TWELVE_DATA_API_KEY),
        yaf_note: Boolean(context.env.YAF_MCP_TOKEN)
      }
    })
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
    if (!row) return context.json({ error: '这一天还没有复盘记录' }, 404)
    return context.json(serializeReview(row))
  })

  app.post('/api/discipline/reviews', async (context) => {
    const body = (await context.req.json().catch(() => ({}))) as { date?: string }
    const date = body.date || beijingToday()
    if (!isValidDateKey(date)) return context.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    if (date > beijingToday()) return context.json({ error: '不能分析未来日期' }, 400)

    const trades = await readTrades(context.env.DB, date)
    if (!trades.length) return context.json({ error: '这一天没有交易记录，无法进行纪律复盘' }, 400)

    const config = await getAllConfig(context.env.DB, context.env.CONFIG_ENCRYPTION_KEY)
    const twelveDataKey = config.twelve_data_api_key || context.env.TWELVE_DATA_API_KEY || ''
    const summary = buildSummary(trades)
    const symbols = [...new Set(trades.map((trade) => trade.symbol))]
    const fetched = await fetchKlinesForSymbols(symbols, date, { twelveDataKey, days: 2 })
    const marketContexts = buildMarketContext(symbols, date, fetched.symbols)
    const tradeContexts = Object.fromEntries(
      trades.map((trade) => {
        const item = fetched.symbols[trade.symbol.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()]
        return [trade.id, buildTradeMarketContext(trade, item?.bars || [])]
      })
    )

    const prompt = buildPrompt(date, trades, summary, marketContexts, tradeContexts, fetched.warnings)
    const ai = await requestAiReview(context.env, prompt.system, prompt.user)
    let review = ai.raw ? normalizeReview(ai.raw, trades) : null
    let model = ai.model
    let aiError = ai.error || ''
    if (!review) {
      review = buildFallbackReview(date, trades, summary, aiError || 'AI 返回格式不可用')
      model = '规则降级'
      aiError = aiError || 'AI 返回格式不可用'
    }

    const dataSource =
      fetched.provider === 'twelve_data'
        ? 'Twelve Data（XAU/USD 等，1 分钟，T-2~T）'
        : fetched.provider === 'yahoo'
          ? 'Yahoo 备用源（1 分钟，T-2~T）'
          : fetched.provider === 'mixed'
            ? 'Twelve Data + Yahoo 备用源（1 分钟，T-2~T）'
            : '无行情数据（仅交易记录）'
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
        trades: trades.map((trade) => [trade.id, trade.return_amount, trade.lots, trade.review]),
        model,
        provider: fetched.provider
      })
    )

    const shouldUpload = !existing?.note_memo_id || existing.markdown !== markdown
    let memoId = existing?.note_memo_id || null
    let noteUploadedAt = existing?.note_uploaded_at || null
    let noteError: string | null = existing?.note_error || null
    if (shouldUpload) {
      const uploaded = await uploadNote(context.env, {
        ...(existing || ({} as ReviewRow)),
        markdown
      } as ReviewRow)
      if (uploaded.memoId) {
        memoId = uploaded.memoId
        noteUploadedAt = new Date().toISOString().replace('T', ' ').slice(0, 19)
        noteError = null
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

    const saved = await readReview(context.env.DB, date)
    return context.json({
      ...(saved ? serializeReview(saved) : {}),
      stats: summary,
      ai_error: aiError || null,
      note_uploaded: Boolean(memoId),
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
}
