import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../app-types'
import {
  effectiveRiskRewardSql,
  finalizeTradeSummary,
  isValidDateKey,
  monthBounds,
  statsPeriodBounds,
  statsPeriodSql,
  tradeSummarySql
} from '../lib/stats'
import { deriveTradeResult } from '../lib/trades'
import {
  ALLOWED_IMAGE_TYPES,
  absoluteUrl,
  base64ToArrayBuffer,
  imageCategoryExists,
  imageFolderExists,
  normalizeExternalUrl,
  storeImageBuffer
} from '../routes/images'
import { normalizeMistakeTags } from '../lib/trades'
import { appendDailyChartLink, replaceDailyChartLinks, tradeFieldsSchema } from '../routes/trades'
import { queryDisciplineReview } from '../routes/discipline'
import { queryDisciplineOverview } from '../services/discipline-overview'
import { rebuildMonth, updateMonthlyStats } from '../services/monthly-stats'
import { authenticateMcpRequest } from './auth'
import { computeMcpInsights } from './insights'
import { MCP_TOOLS, MCP_WRITE_METHODS } from './catalog'
import {
  jsonRpcError,
  jsonRpcResult,
  MCP_INSTRUCTIONS,
  MCP_LEGACY_VERSIONS,
  MCP_MODERN_VERSION,
  MCP_SERVER_INFO,
  MCP_SUPPORTED_VERSIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpPermission
} from './protocol'

// ===================== MCP JSON-RPC 端点 =====================

// 从 MIME 或文件名推断类型
function inferMime(filename: string, provided?: string): string {
  if (provided && ALLOWED_IMAGE_TYPES.includes(provided)) return provided
  const ext = (filename.split('.').pop() || '').toLowerCase()
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp'
  }
  return map[ext] || 'image/png'
}

export function registerMcpRoutes(app: Hono<AppEnv>): void {
  app.get('/api/mcp', (c) =>
    c.json(
      {
        error: 'MCP 端点仅接受 POST JSON-RPC 请求'
      },
      405,
      { Allow: 'POST, OPTIONS' }
    )
  )

  app.post('/api/mcp', async (c) => {
    const db = c.env.DB

    const enabled = await db
      .prepare("SELECT config_value FROM app_config WHERE config_key = 'mcp_enabled'")
      .first<{ config_value: string | null }>()
    if (enabled?.config_value === 'false') {
      return c.json(jsonRpcError(-32004, 'MCP service is disabled', null), 503)
    }

    // 验证身份
    const auth = await authenticateMcpRequest(c)
    if (!auth.authorized) {
      return c.json(auth.error, 401)
    }
    const permissions: McpPermission = auth.permissions ?? 'read'

    // 写权限校验
    let body: JsonRpcRequest
    try {
      body = await c.req.json()
    } catch {
      return c.json(jsonRpcError(-32700, 'Parse error: invalid JSON', null), 400)
    }

    // 校验 JSON-RPC 2.0
    if (body.jsonrpc !== '2.0' || !body.method) {
      return c.json(jsonRpcError(-32600, 'Invalid Request: must be valid JSON-RPC 2.0', body.id ?? null), 400)
    }

    const { method: rawMethod, params, id } = body
    if (id === undefined || id === null) {
      // 通知类请求，无需响应
      return new Response(null, { status: 204 })
    }

    const headerVersion = c.req.header('MCP-Protocol-Version')
    const metaVersion = params?._meta?.['io.modelcontextprotocol/protocolVersion']
    const requestedProtocolVersion = String(metaVersion || headerVersion || '')
    if (requestedProtocolVersion && !MCP_SUPPORTED_VERSIONS.includes(requestedProtocolVersion)) {
      return c.json(
        jsonRpcError(-32022, `Unsupported protocol version: ${requestedProtocolVersion}`, id, {
          supportedVersions: MCP_SUPPORTED_VERSIONS
        }),
        400
      )
    }
    if (headerVersion && metaVersion && headerVersion !== metaVersion) {
      return c.json(jsonRpcError(-32020, 'MCP protocol version header does not match request metadata', id), 400)
    }

    // 标准 MCP 协议方法名兼容（斜杠风格 → 下划线风格）
    const METHOD_ALIASES: Record<string, string> = {
      'tools/list': 'tools_list'
    }
    const method = METHOD_ALIASES[rawMethod] || rawMethod

    // 2026-07-28 无状态发现；旧客户端继续使用 initialize。
    if (method === 'server/discover') {
      return c.json(
        jsonRpcResult(
          {
            supportedVersions: [MCP_MODERN_VERSION],
            capabilities: { tools: { listChanged: false } },
            instructions: MCP_INSTRUCTIONS,
            resultType: 'complete',
            _meta: { 'io.modelcontextprotocol/serverInfo': MCP_SERVER_INFO }
          },
          id
        )
      )
    }

    // 标准 MCP 协议方法（initialize / ping / tools/call）
    if (method === 'initialize') {
      const requestedVersion = String(params?.protocolVersion || '')
      const protocolVersion = MCP_LEGACY_VERSIONS.includes(requestedVersion) ? requestedVersion : MCP_LEGACY_VERSIONS[0]
      return c.json(
        jsonRpcResult(
          {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: MCP_SERVER_INFO,
            instructions: MCP_INSTRUCTIONS
          },
          id
        )
      )
    }
    if (method === 'ping') {
      return c.json(jsonRpcResult({ resultType: 'complete' }, id))
    }
    if (method === 'tools/call') {
      const toolName = String(params?.name || '')
      const toolArgs = params?.arguments || {}
      const tool = MCP_TOOLS.find((item) => item.name === toolName)
      if (!toolName || !tool) {
        return c.json(jsonRpcError(-32602, `Invalid params: unknown tool "${toolName}"`, id), 400)
      }
      // 只读密钥调用写工具：按 MCP 规范返回 isError 结果（而不是 JSON-RPC error），让客户端把错误交给模型处理。
      if (tool.write && permissions === 'read') {
        return c.json(
          jsonRpcResult(
            {
              content: [
                { type: 'text', text: 'Error: Forbidden: this tool requires write permission (token is read-only)' }
              ],
              isError: true,
              resultType: 'complete'
            },
            id
          )
        )
      }
      // 直接调用工具实现：不再向自身转发一次 HTTP（会重复鉴权、重复写库）。
      const inner = (await (await executeMcpMethod(c, toolName, toolArgs, id, permissions)).json()) as JsonRpcResponse
      if (inner.error) {
        return c.json(
          jsonRpcResult(
            {
              content: [{ type: 'text', text: `Error: ${inner.error.message}` }],
              isError: true,
              resultType: 'complete'
            },
            id
          )
        )
      }
      return c.json(
        jsonRpcResult(
          {
            content: [{ type: 'text', text: JSON.stringify(inner.result, null, 2) }],
            structuredContent: inner.result,
            isError: false,
            resultType: 'complete'
          },
          id
        )
      )
    }

    if (method !== 'tools_list' && !MCP_TOOLS.some((tool) => tool.name === method)) {
      return c.json(jsonRpcError(-32601, `Method not found: ${method}`, id), 404)
    }

    // 写方法需要 write / admin 权限
    if (MCP_WRITE_METHODS.has(method) && permissions === 'read') {
      return c.json(
        jsonRpcError(-32002, 'Forbidden: this method requires write permission (token is read-only)', id),
        403
      )
    }

    return executeMcpMethod(c, method, params, id, permissions)
  })
}

/**
 * 执行一个 MCP 工具方法（不含鉴权与协议版本检查），返回 JSON-RPC 响应体。
 * 两条路径共用：
 *  - 旧式直调：POST /api/mcp { method: 'add_trade', params } —— 只读密钥越权时返回 HTTP 403 + -32002；
 *  - 标准 tools/call：POST /api/mcp { method: 'tools/call', params: { name, arguments } } —— 越权时返回 isError 结果。
 * 这里只做参数校验、读写库，不再向自身转发 HTTP（那会重复鉴权并重复执行写操作）。
 */
async function executeMcpMethod(
  c: Context<AppEnv>,
  method: string,
  params: any,
  id: string | number | null,
  permissions: McpPermission
): Promise<Response> {
  const db = c.env.DB
  try {
    switch (method) {
      // ---------- meta ----------
      case 'tools_list': {
        // 同时提供 description（标准 MCP）与 desc（兼容旧客户端），附 inputSchema 与 annotations
        const tools = MCP_TOOLS.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.desc,
          desc: t.desc,
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          annotations: {
            readOnlyHint: !t.write,
            destructiveHint: Boolean(t.destructive),
            idempotentHint: Boolean(t.idempotent),
            openWorldHint: false
          }
        }))
        return c.json(jsonRpcResult({ tools, permissions, resultType: 'complete' }, id))
      }

      // ---------- trades ----------
      case 'list_trades': {
        const p = params || {}
        const page = boundedInteger(p.page, 1, 1, 1_000_000)
        const limit = boundedInteger(p.limit, 50, 1, 200)
        const offset = (page - 1) * limit

        const where: string[] = ['1=1']
        const queryParams: (string | number)[] = []
        if (p.symbol) {
          where.push('t.symbol = ?')
          queryParams.push(String(p.symbol).trim())
        }
        if (p.result) {
          where.push('t.result = ?')
          queryParams.push(String(p.result))
        }
        if (p.direction) {
          where.push('t.direction = ?')
          queryParams.push(String(p.direction))
        }
        if (p.month) {
          if (!/^\\d{4}-(0[1-9]|1[0-2])$/.test(String(p.month))) {
            return c.json(jsonRpcError(-32602, 'Invalid params: month must be YYYY-MM', id), 400)
          }
          const b = monthBounds(String(p.month))
          where.push('t.entry_time >= ?', 't.entry_time < ?')
          queryParams.push(b.start, b.end)
        }
        if (p.from || p.to) {
          if (p.from && !isValidDateKey(p.from))
            return c.json(jsonRpcError(-32602, 'Invalid params: from must be YYYY-MM-DD', id), 400)
          if (p.to && !isValidDateKey(p.to))
            return c.json(jsonRpcError(-32602, 'Invalid params: to must be YYYY-MM-DD', id), 400)
          if (p.from) {
            where.push('t.entry_time >= ?')
            queryParams.push(p.from)
          }
          if (p.to) {
            where.push('t.entry_time < ?')
            queryParams.push(p.to)
          }
        }
        const whereSql = `WHERE ${where.join(' AND ')}`

        const countResult = await db
          .prepare(`SELECT COUNT(*) as total FROM trades t ${whereSql}`)
          .bind(...queryParams)
          .first<{ total: number }>()
        const total = countResult?.total || 0
        const trades = await db
          .prepare(
            `SELECT t.*,
          ${effectiveRiskRewardSql('t')} AS effective_rr,
          dc.image_url AS daily_chart_image
         FROM trades t
         LEFT JOIN daily_chart_images dc ON dc.trade_date=substr(t.entry_time,1,10)
         ${whereSql} ORDER BY t.entry_time DESC, t.id DESC LIMIT ? OFFSET ?`
          )
          .bind(...queryParams, limit, offset)
          .all()

        const tradeRows = (trades.results as any[]).map((trade) => ({
          ...trade,
          daily_chart_image: absoluteUrl(c.req.url, trade.daily_chart_image)
        }))
        return c.json(jsonRpcResult({ trades: tradeRows, total, page, limit }, id))
      }

      case 'get_trade': {
        if (!params || !params.id) {
          return c.json(jsonRpcError(-32602, 'Invalid params: id is required', id), 400)
        }
        const trade = await db
          .prepare(
            `SELECT t.*,
          ${effectiveRiskRewardSql('t')} AS effective_rr,
          dc.image_url AS daily_chart_image
         FROM trades t
         LEFT JOIN daily_chart_images dc ON dc.trade_date=substr(t.entry_time,1,10) WHERE t.id = ?`
          )
          .bind(Number(params.id))
          .first()
        if (!trade) {
          return c.json(jsonRpcError(-32000, 'Trade not found', id), 404)
        }
        return c.json(
          jsonRpcResult(
            {
              ...(trade as any),
              daily_chart_image: absoluteUrl(c.req.url, (trade as any).daily_chart_image)
            },
            id
          )
        )
      }

      case 'add_trade': {
        // notes 是 MCP 侧的字段名，review 是数据库字段名。
        const input = { ...(params || {}) }
        if (input.notes !== undefined && input.review === undefined) {
          input.review = input.notes
          delete input.notes
        }
        const parsed = tradeFieldsSchema.safeParse(input)
        if (!parsed.success) {
          return c.json(jsonRpcError(-32602, `Invalid params: ${formatZodIssues(parsed.error)}`, id), 400)
        }
        if (!parsed.data.symbol || !parsed.data.entry_time) {
          return c.json(jsonRpcError(-32602, 'Invalid params: symbol and entry_time are required', id), 400)
        }
        const trade = parsed.data
        if (trade.entry_time && trade.exit_time && trade.exit_time < trade.entry_time) {
          return c.json(jsonRpcError(-32602, 'Invalid params: exit_time must not be earlier than entry_time', id), 400)
        }
        const derived = deriveTradeResult(trade.return_amount, trade.result)
        const result = await db
          .prepare(
            `INSERT INTO trades (symbol, code, entry_time, exit_time, lots, entry_price, exit_price, direction, timeframe,
          trade_type, market_cycle, patterns, trade_logic, exit_type, return_amount,
          risk_reward_ratio, result, review, mistake_tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            trade.symbol,
            trade.code ?? null,
            trade.entry_time,
            trade.exit_time ?? null,
            trade.lots ?? 1,
            trade.entry_price ?? null,
            trade.exit_price ?? null,
            trade.direction || '多',
            trade.timeframe || '5M',
            trade.trade_type ?? null,
            trade.market_cycle ?? null,
            trade.patterns ?? null,
            trade.trade_logic ?? null,
            trade.exit_type ?? null,
            trade.return_amount ?? null,
            trade.risk_reward_ratio ?? null,
            derived.result,
            trade.review ?? null,
            normalizeMistakeTags(trade.mistake_tags)
          )
          .run()

        const tradeId = Number(result.meta.last_row_id)
        await updateMonthlyStats(db, trade.entry_time ?? null)
        return c.json(
          jsonRpcResult(
            {
              id: tradeId,
              success: true,
              result: derived.result,
              ...(derived.overridden
                ? { warning: `传入的 result 与 return_amount 符号矛盾，已按金额记为「${derived.result}」` }
                : {})
            },
            id
          )
        )
      }

      case 'update_trade': {
        if (!params || !params.id) {
          return c.json(jsonRpcError(-32602, 'Invalid params: id is required', id), 400)
        }
        const tradeId = Number(params.id)
        if (!Number.isInteger(tradeId) || tradeId <= 0)
          return c.json(jsonRpcError(-32602, 'Invalid params: id must be a positive integer', id), 400)
        const { id: _ignored, notes, ...rest } = params
        const input = { ...rest }
        if (notes !== undefined && input.review === undefined) {
          input.review = notes
        }
        const parsed = tradeFieldsSchema.safeParse(input)
        if (!parsed.success) {
          return c.json(jsonRpcError(-32602, `Invalid params: ${formatZodIssues(parsed.error)}`, id), 400)
        }
        const trade = parsed.data
        const before = await db
          .prepare('SELECT entry_time, exit_time FROM trades WHERE id = ?')
          .bind(tradeId)
          .first<{ entry_time: string | null; exit_time: string | null }>()
        if (!before) return c.json(jsonRpcError(-32000, 'Trade not found', id), 404)
        const nextEntry = trade.entry_time !== undefined ? trade.entry_time : before.entry_time
        const nextExit = trade.exit_time !== undefined ? trade.exit_time : before.exit_time
        if (nextEntry && nextExit && nextExit < nextEntry) {
          return c.json(jsonRpcError(-32602, 'Invalid params: exit_time must not be earlier than entry_time', id), 400)
        }

        const updatable = [
          'symbol',
          'code',
          'entry_time',
          'exit_time',
          'lots',
          'entry_price',
          'exit_price',
          'direction',
          'timeframe',
          'trade_type',
          'market_cycle',
          'patterns',
          'trade_logic',
          'exit_type',
          'return_amount',
          'risk_reward_ratio',
          'result',
          'review',
          'mistake_tags'
        ] as const
        const fields: string[] = []
        const values: unknown[] = []
        let warning: string | undefined
        for (const field of updatable) {
          if (trade[field] === undefined) continue
          if (field === 'result' && trade.return_amount !== undefined) {
            // 同时传了金额：以金额为准
            const derived = deriveTradeResult(trade.return_amount, trade[field])
            if (derived.overridden)
              warning = `传入的 result 与 return_amount 符号矛盾，已按金额记为「${derived.result}」`
            fields.push('result = ?')
            values.push(derived.result)
            continue
          }
          fields.push(`${field} = ?`)
          values.push(field === 'mistake_tags' ? normalizeMistakeTags(trade[field]) : trade[field])
        }
        if (trade.return_amount !== undefined && !fields.some((f) => f.startsWith('result'))) {
          // 只改了金额：同步刷新 result，保持与网页行为一致
          const current = await db
            .prepare('SELECT result FROM trades WHERE id = ?')
            .bind(tradeId)
            .first<{ result: string | null }>()
          const derived = deriveTradeResult(trade.return_amount, current?.result)
          fields.push('result = ?')
          values.push(derived.result)
        }
        if (!fields.length) return c.json(jsonRpcError(-32602, 'No fields to update', id), 400)
        fields.push("updated_at = datetime('now')")
        values.push(tradeId)
        await db
          .prepare(`UPDATE trades SET ${fields.join(', ')} WHERE id = ?`)
          .bind(...values)
          .run()

        const after = await db
          .prepare('SELECT entry_time FROM trades WHERE id = ?')
          .bind(tradeId)
          .first<{ entry_time: string | null }>()
        const months = new Set<string>()
        if (before.entry_time) months.add(before.entry_time.substring(0, 7))
        if (after?.entry_time) months.add(after.entry_time.substring(0, 7))
        for (const month of months) await rebuildMonth(db, month)
        return c.json(jsonRpcResult({ success: true, id: tradeId, ...(warning ? { warning } : {}) }, id))
      }

      case 'delete_trade': {
        if (!params || !params.id) {
          return c.json(jsonRpcError(-32602, 'Invalid params: id is required', id), 400)
        }
        const tradeDel = await db
          .prepare('SELECT entry_time FROM trades WHERE id = ?')
          .bind(Number(params.id))
          .first<{ entry_time: string }>()
        if (!tradeDel) {
          return c.json(jsonRpcError(-32000, 'Trade not found', id), 404)
        }
        await db.prepare('DELETE FROM trades WHERE id = ?').bind(Number(params.id)).run()
        if (tradeDel.entry_time) {
          await updateMonthlyStats(db, tradeDel.entry_time)
        }
        return c.json(jsonRpcResult({ success: true, id: Number(params.id) }, id))
      }

      // ---------- images ----------
      case 'upload_chart_image': {
        if (!params || !params.image_base64 || !params.trade_date) {
          return c.json(jsonRpcError(-32602, 'Invalid params: image_base64 and trade_date are required', id), 400)
        }
        const tradeDate = String(params.trade_date)
        if (!isValidDateKey(tradeDate))
          return c.json(jsonRpcError(-32602, 'Invalid params: trade_date must be a valid YYYY-MM-DD date', id), 400)
        const filename = params.filename || `mcp-chart-${Date.now()}.png`
        const mime = inferMime(filename, params.mime_type)

        let buffer: ArrayBuffer
        try {
          buffer = base64ToArrayBuffer(String(params.image_base64))
        } catch (err: any) {
          return c.json(jsonRpcError(-32000, `Invalid base64: ${err.message}`, id), 400)
        }

        const imageCategory = String(params.category || '').trim()
        if (!(await imageCategoryExists(db, imageCategory))) {
          return c.json(jsonRpcError(-32602, 'Invalid params: image category does not exist', id), 400)
        }
        let imageResourceUrl: string | null
        try {
          imageResourceUrl = normalizeExternalUrl(params.resource_url)
        } catch (error) {
          return c.json(jsonRpcError(-32602, error instanceof Error ? error.message : 'Invalid resource URL', id), 400)
        }

        const stored = await storeImageBuffer(
          c.env,
          buffer,
          filename,
          mime,
          buffer.byteLength,
          params.caption || 'MCP K线图',
          {
            displayName: params.display_name ? String(params.display_name).trim() : undefined,
            category: imageCategory || undefined,
            tags: params.tags ? String(params.tags).trim() : undefined,
            resourceUrl: imageResourceUrl || undefined
          }
        )
        if (!stored.ok) {
          return c.json(jsonRpcError(-32000, `Upload failed: ${stored.error}`, id), 400)
        }
        const label = params.label ? String(params.label).slice(0, 40) : null
        const linked =
          params.append === true
            ? await appendDailyChartLink(db, tradeDate, Number(stored.id), label)
            : await replaceDailyChartLinks(db, tradeDate, Number(stored.id), label)
        if (!linked.ok) {
          return c.json(jsonRpcError(-32000, linked.error, id), 400)
        }
        const charts = linked.charts.map((item) => ({
          id: item.id,
          image_id: item.image_id,
          image_url: item.image_url,
          label: item.label
        }))

        return c.json(
          jsonRpcResult(
            {
              success: true,
              id: stored.id,
              key: stored.key,
              url: absoluteUrl(c.req.url, stored.url),
              public_id: stored.public_id,
              storage: stored.storage,
              tg_uploaded: stored.tg_uploaded || false,
              tg_error: stored.tg_error || null,
              trade_date: tradeDate,
              append: params.append === true,
              count: charts.length,
              charts,
              note:
                params.append === true
                  ? `已追加为 ${tradeDate} 的第 ${charts.length} 张关联 K 线图；当日全部交易共用这些图`
                  : `已覆盖关联到 ${tradeDate}；如需保留多张请传 append: true`
            },
            id
          )
        )
      }

      case 'list_images': {
        const p = params || {}
        const page = parseInt(p.page) || 1
        const limit = Math.min(parseInt(p.limit) || 20, 100)
        const offset = (page - 1) * limit

        const where: string[] = []
        const values: any[] = []
        if (p.uncategorized === true) {
          where.push("(category IS NULL OR TRIM(category) = '')")
        } else if (p.category) {
          where.push('category = ?')
          values.push(String(p.category))
        }
        if (p.q) {
          where.push('(filename LIKE ? OR display_name LIKE ? OR caption LIKE ? OR tags LIKE ?)')
          const like = `%${String(p.q)}%`
          values.push(like, like, like, like)
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
        const countResult = await db
          .prepare(`SELECT COUNT(*) as total FROM images ${whereSql}`)
          .bind(...values)
          .first<{ total: number }>()
        const total = countResult?.total || 0
        const images = await db
          .prepare(
            `SELECT id, key, public_id, storage, filename, display_name, category, tags, caption, resource_url, mime_type, size, tg_file_id, created_at FROM images ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`
          )
          .bind(...values, limit, offset)
          .all()

        const results = (images.results as any[]).map((img) => ({
          ...img,
          url: absoluteUrl(
            c.req.url,
            img.public_id
              ? `/i/${img.public_id}`
              : img.storage === 'r2'
                ? `/api/image/r2/${encodeURIComponent(img.key)}`
                : `/api/image/tg/${encodeURIComponent(img.tg_file_id || img.key)}`
          )
        }))

        return c.json(jsonRpcResult({ images: results, total, page, limit }, id))
      }

      case 'get_image': {
        if (!params || (!params.id && !params.key)) {
          return c.json(jsonRpcError(-32602, 'Invalid params: id or key is required', id), 400)
        }
        const img = params.id
          ? await db
              .prepare(
                'SELECT id, key, public_id, storage, filename, display_name, category, tags, caption, resource_url, mime_type, size, tg_file_id, created_at FROM images WHERE id = ?'
              )
              .bind(String(params.id))
              .first<any>()
          : await db
              .prepare(
                'SELECT id, key, public_id, storage, filename, display_name, category, tags, caption, resource_url, mime_type, size, tg_file_id, created_at FROM images WHERE key = ?'
              )
              .bind(String(params.key))
              .first<any>()
        if (!img) {
          return c.json(jsonRpcError(-32000, 'Image not found', id), 404)
        }
        const url = absoluteUrl(
          c.req.url,
          img.public_id
            ? `/i/${img.public_id}`
            : img.storage === 'r2'
              ? `/api/image/r2/${encodeURIComponent(img.key)}`
              : `/api/image/tg/${encodeURIComponent(img.tg_file_id || img.key)}`
        )
        return c.json(jsonRpcResult({ ...img, url }, id))
      }

      case 'get_insights': {
        const p = params || {}
        const where = ['return_amount IS NOT NULL', 'entry_time IS NOT NULL', "entry_time != ''"]
        const bindings: string[] = []
        if (p.from) {
          if (!isValidDateKey(p.from)) {
            return c.json(jsonRpcError(-32602, 'Invalid params: from must be YYYY-MM-DD', id), 400)
          }
          where.push('entry_time >= ?')
          bindings.push(String(p.from))
        }
        if (p.to) {
          if (!isValidDateKey(p.to)) {
            return c.json(jsonRpcError(-32602, 'Invalid params: to must be YYYY-MM-DD', id), 400)
          }
          where.push('entry_time < ?')
          bindings.push(String(p.to))
        }
        const top = boundedInteger(p.top, 10, 1, 50)
        const rows = await db
          .prepare(
            `SELECT id,direction,entry_time,return_amount,timeframe,patterns,trade_type,market_cycle,exit_type
             FROM trades WHERE ${where.join(' AND ')} ORDER BY entry_time ASC, id ASC LIMIT 50000`
          )
          .bind(...bindings)
          .all()
        const insights = computeMcpInsights(rows.results as any[], top)
        return c.json(
          jsonRpcResult(
            {
              ...(p.from ? { from: String(p.from) } : {}),
              ...(p.to ? { to: String(p.to) } : {}),
              ...insights
            },
            id
          )
        )
      }

      case 'get_discipline_review': {
        const p = params || {}
        const date = p.date ? String(p.date) : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
        if (!isValidDateKey(date)) {
          return c.json(jsonRpcError(-32602, 'Invalid params: date must be YYYY-MM-DD', id), 400)
        }
        const review = await queryDisciplineReview(db, date, c.env)
        if (!review) {
          return c.json(jsonRpcResult({ date, exists: false, review: null, message: '这一天还没有纪律复盘记录' }, id))
        }
        return c.json(
          jsonRpcResult(
            {
              exists: true,
              date: review.date,
              verdict: review.verdict,
              summary: review.summary,
              model: review.model,
              data_source: review.data_source,
              updated_at: review.updated_at,
              note_memo_id: review.note_memo_id,
              note_url: review.note_url,
              review: review.review
            },
            id
          )
        )
      }

      case 'get_discipline_overview': {
        const p = params || {}
        const window = p.window === undefined || p.window === null || p.window === '' ? '30d' : String(p.window)
        if (!['30d', '90d', 'all'].includes(window)) {
          return c.json(jsonRpcError(-32602, 'Invalid params: window must be 30d, 90d or all', id), 400)
        }
        const overview = await queryDisciplineOverview(db, window)
        const { label_trades: _labelTrades, ...result } = overview
        return c.json(jsonRpcResult(result, id))
      }

      case 'get_stats': {
        const p = params || {}
        const period = p.period || 'all'
        const where: string[] = []
        const sParams: string[] = []
        if (period !== 'all') {
          const bounds = statsPeriodBounds(period, typeof p.anchor === 'string' ? p.anchor : undefined)
          if (!bounds) {
            return c.json(
              jsonRpcError(-32602, 'Invalid params: period must be day/week/month/year, anchor must be YYYY-MM-DD', id),
              400
            )
          }
          where.push('entry_time >= ?', 'entry_time < ?')
          sParams.push(bounds.start, bounds.end)
        }
        const row = await db
          .prepare(`SELECT ${tradeSummarySql()} FROM trades ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`)
          .bind(...sParams)
          .first<Record<string, any>>()
        return c.json(
          jsonRpcResult(
            { period, ...(where.length ? { from: sParams[0], to: sParams[1] } : {}), ...finalizeTradeSummary(row) },
            id
          )
        )
      }

      case 'get_trend': {
        const p = params || {}
        const granularity = p.granularity || 'month'
        const limit = boundedInteger(p.limit, 30, 1, 120)
        const period = statsPeriodSql(granularity)
        if (!period) {
          return c.json(jsonRpcError(-32602, 'Invalid params: granularity must be day/week/month/year', id), 400)
        }
        const where: string[] = ["entry_time IS NOT NULL AND entry_time != ''"]
        const range: string[] = []
        if (p.from || p.to) {
          if (p.from && !isValidDateKey(p.from))
            return c.json(jsonRpcError(-32602, 'Invalid params: from must be YYYY-MM-DD', id), 400)
          if (p.to && !isValidDateKey(p.to))
            return c.json(jsonRpcError(-32602, 'Invalid params: to must be YYYY-MM-DD', id), 400)
          if (p.from) {
            where.push('entry_time >= ?')
            range.push(p.from)
          }
          if (p.to) {
            where.push('entry_time < ?')
            range.push(p.to)
          }
        }
        // 每期字段与 get_stats / 网页看板同口径（tradeSummarySql），再由 finalizeTradeSummary 补派生指标。
        const seriesSql = `SELECT ${period.expression} as period, ${tradeSummarySql()}
         FROM trades WHERE ${where.join(' AND ')} GROUP BY period ORDER BY period DESC LIMIT ?`
        const statement = db.prepare(seriesSql)
        const series = period.format
          ? await statement.bind(period.format, ...range, limit).all<Record<string, any>>()
          : await statement.bind(...range, limit).all<Record<string, any>>()
        return c.json(
          jsonRpcResult(
            {
              granularity,
              ...(p.from ? { from: p.from } : {}),
              ...(p.to ? { to: p.to } : {}),
              series: series.results.map((row) => ({ period: row.period, ...finalizeTradeSummary(row) }))
            },
            id
          )
        )
      }

      default:
        return c.json(jsonRpcError(-32601, `Method not found: ${method}`, id), 404)
    }
  } catch (err: any) {
    return c.json(jsonRpcError(-32603, `Internal error: ${err.message}`, id), 500)
  }
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, minimum), maximum) : fallback
}

/** 把 zod 的 issues 压成一行可读文本，放进 JSON-RPC error message，方便 MCP 客户端的模型自行修正参数。 */
function formatZodIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')
}
