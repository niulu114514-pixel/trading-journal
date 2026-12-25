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

export async function yafAddMemo(
  content: string,
  options: { token?: string; url?: string; timeoutMs?: number } = {}
): Promise<YafAddResult> {
  const token = options.token
  if (!token) throw new Error('未配置 YAF_MCP_TOKEN，无法上传到笔记')
  const url = options.url || DEFAULT_YAF_MCP_URL
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000)
  try {
    const response = await fetch(url, {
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
        params: { name: 'add_memo', arguments: { content } }
      })
    })
    const raw = await response.text()
    if (!response.ok) throw new Error(`笔记服务 HTTP ${response.status}: ${raw.slice(0, 160)}`)
    const message = parseMcpResponse(raw)
    if (message?.error) throw new Error(message.error.message || '笔记服务返回错误')
    const result = message?.result
    if (result?.isError) {
      const text = result?.content?.map((item: any) => item?.text || '').join(' ') || '笔记写入失败'
      throw new Error(text.slice(0, 300))
    }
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
  } finally {
    clearTimeout(timer)
  }
}
