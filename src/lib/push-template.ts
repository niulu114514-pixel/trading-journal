import type { PushChannelConfig } from './push-presets'

export interface PushTemplateContext {
  title: string
  body: string
  text: string
  level: string
  event: string
  time: string
  date: string
}

const VAR_PATTERN = /\{\{\s*([a-zA-Z_]+)\s*\}\}/g

function lookupVar(name: string, ctx: PushTemplateContext): string {
  switch (name) {
    case 'title':
      return ctx.title
    case 'body':
      return ctx.body
    case 'text':
      return ctx.text
    case 'level':
      return ctx.level
    case 'event':
      return ctx.event
    case 'time':
      return ctx.time
    case 'date':
      return ctx.date
    default:
      return ''
  }
}

/** URL 插值：所有变量做 encodeURIComponent，防止标题/正文中的 & ? 空格 换行破坏 URL 结构。 */
export function renderUrlTemplate(template: string, ctx: PushTemplateContext): string {
  return String(template || '').replace(VAR_PATTERN, (_m, name: string) => encodeURIComponent(lookupVar(name, ctx)))
}

/** 普通文本 / Header 插值（不编码）。 */
export function renderRawTemplate(template: string, ctx: PushTemplateContext): string {
  return String(template || '').replace(VAR_PATTERN, (_m, name: string) => lookupVar(name, ctx))
}

function escapeJsonInner(value: string): string {
  return JSON.stringify(String(value)).slice(1, -1)
}

/**
 * JSON 模板防转义渲染：
 * - 变量位于 JSON 双引号字符串内部（如 {"msg":"{{body}}"}）时，自动转义引号、反斜杠与换行，保证不破坏 JSON；
 * - 变量位于 JSON 字符串外部（如 {"n":{{count}}}）时，数字原样输出，其余按 JSON 字符串字面量输出。
 * 渲染完成后执行 JSON.parse 校验，模板本身有语法错误时抛出可读错误。
 */
export function renderJsonTemplate(template: string, ctx: PushTemplateContext): string {
  const src = String(template || '').trim()
  if (!src) throw new Error('Body JSON 模板不能为空')

  let out = ''
  let inString = false
  let escaped = false
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (!inString && ch === '{' && src[i + 1] === '{') {
      const end = src.indexOf('}}', i + 2)
      if (end < 0) throw new Error('模板中存在未闭合的 {{ 变量标记')
      const inner = src.slice(i + 2, end).trim()
      const value = lookupVar(inner, ctx)
      out += JSON.stringify(value)
      i = end + 2
      continue
    }
    if (inString && ch === '{' && src[i + 1] === '{') {
      const end = src.indexOf('}}', i + 2)
      if (end < 0) throw new Error('模板中存在未闭合的 {{ 变量标记')
      const inner = src.slice(i + 2, end).trim()
      out += escapeJsonInner(lookupVar(inner, ctx))
      i = end + 2
      continue
    }

    out += ch
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
    }
    i += 1
  }

  try {
    JSON.parse(out)
  } catch (e) {
    throw new Error(`Body JSON 模板语法错误：${e instanceof Error ? e.message : '格式无效'}`)
  }
  return out
}

/** 表单模板插值（格式 a={{title}}&b={{body}}）：键保持原样，变量值统一 encodeURIComponent。 */
export function renderFormTemplate(template: string, ctx: PushTemplateContext): string {
  const src = String(template || '').trim()
  if (!src) return ''
  const segments = src.split('&').filter((seg) => seg.length > 0)
  const out: string[] = []
  for (const seg of segments) {
    const eq = seg.indexOf('=')
    if (eq < 0) {
      out.push(renderRawTemplate(seg, ctx))
      continue
    }
    const rawKey = seg.slice(0, eq)
    const rawVal = seg.slice(eq + 1)
    const keyRendered = renderRawTemplate(rawKey, ctx)
    // 值中的字面量部分与变量值分开处理：仅对变量值编码，模板里用户手写的分隔/前缀保持可控
    let valRendered = ''
    let cursor = 0
    const re = new RegExp(VAR_PATTERN.source, 'g')
    let match: RegExpExecArray | null
    while ((match = re.exec(rawVal)) !== null) {
      valRendered += encodeURIComponent(renderRawTemplate(rawVal.slice(cursor, match.index), ctx))
      valRendered += encodeURIComponent(lookupVar(match[1], ctx))
      cursor = match.index + match[0].length
    }
    valRendered += encodeURIComponent(renderRawTemplate(rawVal.slice(cursor), ctx))
    out.push(`${encodeURIComponent(keyRendered)}=${valRendered}`)
  }
  return out.join('&')
}

export interface RenderedWebhookRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

export function renderPushWebhook(
  channel: Pick<PushChannelConfig, 'url' | 'method' | 'body_type' | 'headers' | 'body_template'>,
  ctx: PushTemplateContext
): RenderedWebhookRequest {
  const url = renderUrlTemplate(channel.url, ctx).trim()
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Webhook 地址需以 http:// 或 https:// 开头')
  }
  const method = String(channel.method || 'POST').toUpperCase()
  const headers: Record<string, string> = {}
  for (const h of channel.headers || []) {
    const k = renderRawTemplate(String(h.key || '').trim(), ctx)
    if (!k) continue
    headers[k] = renderRawTemplate(String(h.value ?? ''), ctx)
  }

  if (method === 'GET') {
    return { url, method, headers }
  }

  const lowerKeys = Object.keys(headers).map((k) => k.toLowerCase())
  if (!lowerKeys.includes('content-type')) {
    const defaultCt =
      channel.body_type === 'json'
        ? 'application/json'
        : channel.body_type === 'form'
          ? 'application/x-www-form-urlencoded; charset=utf-8'
          : 'text/plain; charset=utf-8'
    headers['Content-Type'] = defaultCt
  }

  const body =
    channel.body_type === 'json'
      ? renderJsonTemplate(channel.body_template, ctx)
      : channel.body_type === 'form'
        ? renderFormTemplate(channel.body_template, ctx)
        : renderRawTemplate(channel.body_template, ctx)

  return { url, method, headers, body }
}
