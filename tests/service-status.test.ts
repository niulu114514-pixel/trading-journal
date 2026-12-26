import { describe, expect, it, vi } from 'vitest'
import { checkYafConnection, yafDeleteMemo } from '../src/services/yaf'
import { checkFxMarketConnection } from '../src/services/market'
import { buildYafReviewTagUrl } from '../src/routes/discipline'

function mcpResponse(payload: unknown, status = 200): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status,
    headers: { 'Content-Type': 'text/event-stream' }
  })
}

describe('service health checks', () => {
  it('checks YAF via real list_tags tool call and verifies auth', async () => {
    const fetchOk = vi.fn(async (_url: any, init?: any) => {
      const body = JSON.parse(String(init?.body))
      expect(body.method).toBe('tools/call')
      expect(body.params.name).toBe('list_tags')
      expect(init?.headers?.Authorization).toBe('Bearer good-token')
      return mcpResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '#交易 (3)' }] } })
    })
    const ok = await checkYafConnection({ token: 'good-token', fetchImpl: fetchOk as any })
    expect(ok.ok).toBe(true)
    expect(ok.configured).toBe(true)
    expect(fetchOk).toHaveBeenCalledTimes(1)

    // 未配置 token 时不发请求，直接返回未配置。
    const fetchSkipped = vi.fn()
    const missing = await checkYafConnection({ token: '', fetchImpl: fetchSkipped as any })
    expect(missing).toMatchObject({ ok: false, configured: false })
    expect(fetchSkipped).not.toHaveBeenCalled()

    // 401 鉴权失败必须报连接异常，不能显示已连接。
    const fetch401 = vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401 }))
    const unauthorized = await checkYafConnection({ token: 'bad', fetchImpl: fetch401 as any })
    expect(unauthorized.ok).toBe(false)
    expect(unauthorized.configured).toBe(true)
    expect(unauthorized.detail).toContain('401')

    // 工具级 isError 同样视为异常。
    const fetchToolErr = vi.fn(async () =>
      mcpResponse({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: '权限不足' }] } })
    )
    const toolErr = await checkYafConnection({ token: 'scope-token', fetchImpl: fetchToolErr as any })
    expect(toolErr.ok).toBe(false)
    expect(toolErr.detail).toContain('权限不足')
  })

  it('checks FX market via real 1-bar timeseries request', async () => {
    const fetchOk = vi.fn(async (_url: any, init?: any) => {
      const body = JSON.parse(String(init?.body))
      expect(body.params.name).toBe('forex_get_timeseries')
      expect(body.params.arguments.outputsize).toBe(1)
      expect(body.params.arguments.interval).toBe('1min')
      expect(init?.headers?.Authorization).toBe('Basic good')
      return mcpResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            { type: 'text', text: JSON.stringify({ values: [{ datetime: '2026-12-25 10:00:00', close: '1.1' }] }) }
          ]
        }
      })
    })
    const ok = await checkFxMarketConnection({ auth: 'Basic good', fetchImpl: fetchOk as any })
    expect(ok.ok).toBe(true)
    expect(ok.configured).toBe(true)

    const fetchSkipped = vi.fn()
    expect(await checkFxMarketConnection({ auth: undefined, fetchImpl: fetchSkipped as any })).toMatchObject({
      ok: false,
      configured: false
    })
    expect(fetchSkipped).not.toHaveBeenCalled()

    // FX MCP 自身鉴权失败。
    const fetch401 = vi.fn(async () => new Response('unauthorized', { status: 401 }))
    expect((await checkFxMarketConnection({ auth: 'Basic bad', fetchImpl: fetch401 as any })).ok).toBe(false)

    // 上游 Twelve Data 配额耗尽或报错时（result.content 里 status=error）也必须报异常。
    const fetchUpstreamErr = vi.fn(async () =>
      mcpResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ status: 'error', message: 'API credits exhausted' }) }]
        }
      })
    )
    const upstreamErr = await checkFxMarketConnection({ auth: 'Basic good', fetchImpl: fetchUpstreamErr as any })
    expect(upstreamErr.ok).toBe(false)
    expect(upstreamErr.detail).toContain('API credits exhausted')
  })

  it('builds YAF tag note url from origin', () => {
    expect(buildYafReviewTagUrl()).toBe(`https://yaf.benttey.de5.net/#tag=${encodeURIComponent('交易日志/纪律复盘')}`)
    expect(buildYafReviewTagUrl({ YAF_MCP_URL: 'https://notes.example.com:8443/mcp' })).toBe(
      `https://notes.example.com:8443/#tag=${encodeURIComponent('交易日志/纪律复盘')}`
    )
  })
})

describe('yafDeleteMemo via MCP', () => {
  it('calls delete_memo tool with id and handles errors', async () => {
    const fetchOk = vi.fn(async (_url: any, init?: any) => {
      const body = JSON.parse(String(init?.body))
      expect(body.method).toBe('tools/call')
      expect(body.params.name).toBe('delete_memo')
      expect(body.params.arguments).toEqual({ id: 'memo-123' })
      expect(init?.headers?.Authorization).toBe('Bearer write-token')
      return mcpResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: '已删除 memo-123' }] }
      })
    })
    const ok = await yafDeleteMemo('memo-123', { token: 'write-token', fetchImpl: fetchOk as any })
    expect(ok).toEqual({ ok: true, text: '已删除 memo-123' })

    const fetchMissing = vi.fn(async () =>
      mcpResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { isError: true, content: [{ type: 'text', text: 'memo 不存在' }] }
      })
    )
    await expect(yafDeleteMemo('gone-id', { token: 'write-token', fetchImpl: fetchMissing as any })).rejects.toThrow(
      /memo 不存在/
    )

    const fetch401 = vi.fn(async () => new Response('unauthorized', { status: 401 }))
    await expect(yafDeleteMemo('m1', { token: 'bad', fetchImpl: fetch401 as any })).rejects.toThrow(/401/)

    const noFetch = vi.fn()
    await expect(yafDeleteMemo('m1', { token: '', fetchImpl: noFetch as any })).rejects.toThrow(/YAF_MCP_TOKEN/)
    expect(noFetch).not.toHaveBeenCalled()
  })
})
