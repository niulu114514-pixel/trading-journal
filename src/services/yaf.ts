/** YAF 笔记 MCP 客户端：仅服务端使用，token 通过 Worker secret 注入，不下发前端。 */

const DEFAULT_YAF_MCP_URL = 'https://yaf.benttey.de5.net/mcp'

export interface YafAddResult {
  memoId: string | null
  text: string
}

function parseMcpResponse(raw: string): any {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('笔记服务返回空响应')
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  let last: any = null
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      last = JSON.parse(payload)
    } catch {
      /* 忽略不完整的心跳行 */
    }
  }
  if (!last) throw new Error('无法解析笔记服务响应')
  return last
}

interface YafRequestOptions {
  token?: string
  url?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

async function callYafTool(name: string, args: Record<string, unknown>, options: YafRequestOptions): Promise<any> {
  const token = options.token
  if (!token) throw new Error('未配置 YAF_MCP_TOKEN，无法上传到笔记')
  const url = options.url || DEFAULT_YAF_MCP_URL
  const fetcher = options.fetchImpl || fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000)
  try {
    const response = await fetcher(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-11-25'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args }
      })
    })
    const raw = await response.text()
    if (!response.ok) throw new Error(`笔记服务 HTTP ${response.status}: ${raw.slice(0, 160)}`)
    const message = parseMcpResponse(raw)
    if (message?.error) throw new Error(message.error.message || '笔记服务返回错误')
    const result = message?.result
    if (result?.isError) {
      const text = result?.content?.map((item: any) => item?.text || '').join(' ') || '笔记工具调用失败'
      throw new Error(text.slice(0, 300))
    }
    return result
  } finally {
    clearTimeout(timer)
  }
}

export async function yafAddMemo(
  content: string,
  options: { token?: string; url?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<YafAddResult> {
  try {
    const result = await callYafTool('add_memo', { content }, options)
    const text =
      result?.content
        ?.map((item: any) => (typeof item?.text === 'string' ? item.text : ''))
        .join('\n')
        .trim() || JSON.stringify(result ?? {})
    const structuredId = result?.structuredContent?.id || result?.structuredContent?.memo_id
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(`${structuredId || ''} ${text}`)
    return { memoId: structuredId ? String(structuredId) : uuid ? uuid[0] : null, text }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('上传笔记超时，请稍后重试')
    throw error
  }
}

/**
 * 通过 YAF MCP delete_memo 删除指定笔记（需要 Token 具备 memos:write 权限）。
 * 注意：刚 add_memo 完立刻删同一 id 可能遇到 D1 只读副本延迟报「memo 不存在」，调用方应尽量避免刚建即删或做幂等重试。
 */
export async function yafDeleteMemo(
  memoId: string,
  options: { token?: string; url?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<{ ok: true; text: string }> {
  if (!options.token) throw new Error('未配置 YAF_MCP_TOKEN，无法删除笔记')
  if (!memoId) throw new Error('缺少笔记 memo id，无法删除')
  try {
    const result = await callYafTool(
      'delete_memo',
      { id: memoId },
      { ...options, timeoutMs: options.timeoutMs ?? 15_000 }
    )
    const text =
      result?.content
        ?.map((item: any) => (typeof item?.text === 'string' ? item.text : ''))
        .join(' ')
        .trim() || '已删除'
    return { ok: true, text }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('删除笔记超时，请稍后重试')
    throw error
  }
}

export interface ServiceHealthResult {
  ok: boolean
  configured: boolean
  detail: string
  latency_ms: number
}

/** 真实连接检测：实际调用 YAF list_tags 验证网络、Token 鉴权与读权限，而不是只看环境变量是否存在。 */
export async function checkYafConnection(
  options: { token?: string; url?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<ServiceHealthResult> {
  if (!options.token) return { ok: false, configured: false, detail: '未配置 YAF_MCP_TOKEN', latency_ms: 0 }
  const startedAt = Date.now()
  try {
    const result = await callYafTool('list_tags', {}, { ...options, timeoutMs: options.timeoutMs ?? 8_000 })
    const latency = Date.now() - startedAt
    if (!Array.isArray(result?.content)) {
      return { ok: false, configured: true, detail: '笔记服务返回格式异常', latency_ms: latency }
    }
    return { ok: true, configured: true, detail: `真实读取正常（${latency} ms）`, latency_ms: latency }
  } catch (error) {
    const latency = Date.now() - startedAt
    const message =
      error instanceof Error && error.name === 'AbortError'
        ? '笔记服务连接超时'
        : error instanceof Error
          ? error.message
          : '笔记服务连接失败'
    return { ok: false, configured: true, detail: message.slice(0, 200), latency_ms: latency }
  }
}
