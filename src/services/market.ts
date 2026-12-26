/**
 * 行情 K 线拉取：通过独立的 FX MCP 服务（Twelve Data 代理）获取 1 分钟 OHLCV。
 * K 线只在当前请求的内存中使用，调用方不得写入 D1；这里也不会做任何持久化缓存。
 */

export interface KlineBar {
  /** 北京时间 YYYY-MM-DD HH:mm */
  time: string
  open: number
  high: number
  low: number
  close: number
  volume: number | null
}

export interface SymbolKlines {
  symbol: string
  provider: 'fx_mcp'
  sourceSymbol: string
  bars: KlineBar[]
  warning?: string
}

export interface KlineFetchResult {
  provider: 'fx_mcp' | 'none'
  symbols: Record<string, SymbolKlines>
  warnings: string[]
  requests: number
}

const DEFAULT_FX_MCP_URL = 'https://fx.312522.xyz/mcp'
const BEIJING_OFFSET_MS = 8 * 3600 * 1000

function beijingParts(date: Date): { date: string; time: string } {
  const text = new Date(date.getTime() + BEIJING_OFFSET_MS).toISOString()
  return { date: text.slice(0, 10), time: `${text.slice(0, 10)} ${text.slice(11, 16)}` }
}

export function beijingDateKey(now: Date = new Date()): string {
  return beijingParts(now).date
}

export function beijingTimeText(ms: number): string {
  return beijingParts(new Date(ms)).time
}

export function shiftDateKey(dateKey: string, days: number): string {
  const date = new Date(`${dateKey}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

export function normalizeSymbol(value: string): string {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

/** 交易日志品种 → FX MCP（Twelve Data）品种代码。 */
const FX_SYMBOLS: Record<string, string> = {
  XAUUSD: 'XAU/USD',
  XAGUSD: 'XAG/USD',
  EURUSD: 'EUR/USD',
  GBPUSD: 'GBP/USD',
  USDJPY: 'USD/JPY',
  BTCUSD: 'BTC/USD',
  ETHUSD: 'ETH/USD',
  // 免费 Twelve Data 计划不含 NDX/DJI/SPX 指数 1 分钟权限，用跟踪同一指数的 ETF 替代方向与幅度。
  NAS100: 'QQQ',
  US30: 'DIA',
  SPX500: 'SPY',
  USOIL: 'USOIL'
}

/** 使用 ETF 代替指数差价合约时，价格点位不同但百分比涨跌与方向高度一致。 */
const PROXY_NOTES: Record<string, string> = {
  NAS100:
    'NAS100 使用纳斯达克100 ETF（QQQ）K 线替代：指数 1 分钟权限不在免费计划内；百分比涨跌一致，绝对点位不与平台报价混用',
  US30: 'US30 使用道指 ETF（DIA）K 线替代：百分比涨跌一致，绝对点位不与平台报价混用',
  SPX500: 'SPX500 使用标普500 ETF（SPY）K 线替代：百分比涨跌一致，绝对点位不与平台报价混用'
}

function fxMcpSymbol(symbol: string): string | null {
  if (FX_SYMBOLS[symbol]) return FX_SYMBOLS[symbol]
  if (/^[A-Z]{6}$/.test(symbol)) return `${symbol.slice(0, 3)}/${symbol.slice(3)}`
  return null
}

function parseMcpResponse(raw: string): any {
  const text = raw.trim()
  if (!text) throw new Error('行情 MCP 返回空响应')
  if (text.startsWith('{')) return JSON.parse(text)
  let last: any = null
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      last = JSON.parse(payload)
    } catch {
      /* 忽略不完整的心跳行 */
    }
  }
  if (!last) throw new Error('无法解析行情 MCP 响应')
  return last
}

export interface FxMcpOptions {
  auth?: string
  url?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/** 调用 FX MCP 的 tools/call，返回解析后的 content[0].text JSON。 */
export async function callFxMcpTool(name: string, args: Record<string, unknown>, options: FxMcpOptions): Promise<any> {
  const auth = options.auth
  if (!auth) throw new Error('未配置 FX_MCP_AUTH，无法访问行情 MCP')
  const url = options.url || DEFAULT_FX_MCP_URL
  const fetcher = options.fetchImpl || fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25_000)
  try {
    const response = await fetcher(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: auth,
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
    if (!response.ok) throw new Error(`行情 MCP HTTP ${response.status}: ${raw.slice(0, 160)}`)
    const message = parseMcpResponse(raw)
    if (message?.error) throw new Error(message.error.message || '行情 MCP 返回错误')
    const result = message?.result
    if (result?.isError) {
      const errorText = result?.content?.map((item: any) => item?.text || '').join(' ') || '行情 MCP 工具调用失败'
      throw new Error(errorText.slice(0, 240))
    }
    const text = result?.content?.find((item: any) => item?.type === 'text')?.text
    if (typeof text !== 'string' || !text.trim()) {
      if (result?.structuredContent) return result.structuredContent
      throw new Error('行情 MCP 未返回数据')
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new Error('行情 MCP 返回的内容不是合法 JSON')
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('行情 MCP 请求超时')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** 从 FX MCP 返回的 values 提取北京时间 1 分钟 K 线，过滤到指定日期区间。 */
export function parseFxKlines(payload: any, from: string, to: string): KlineBar[] {
  const values = Array.isArray(payload?.values) ? payload.values : []
  const bars: KlineBar[] = []
  for (const row of values) {
    const time = String(row?.datetime || '').slice(0, 16)
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time)) continue
    const day = time.slice(0, 10)
    if (day < from || day > to) continue
    const open = Number(row.open)
    const high = Number(row.high)
    const low = Number(row.low)
    const close = Number(row.close)
    if (![open, high, low, close].every(Number.isFinite)) continue
    const volume = Number(row.volume)
    bars.push({ time, open, high, low, close, volume: Number.isFinite(volume) ? volume : null })
  }
  bars.sort((left, right) => left.time.localeCompare(right.time))
  return bars
}

async function fetchSymbolKlines(
  symbol: string,
  sourceSymbol: string,
  from: string,
  to: string,
  options: FxMcpOptions & { includeNextDayTail?: boolean } = {}
): Promise<KlineBar[]> {
  const payload = await callFxMcpTool(
    'forex_get_timeseries',
    {
      symbol: sourceSymbol,
      interval: '1min',
      // Twelve Data 单次 1min 返回上限实际为 5000 根（约 3.5 个交易日，含周末休市跨度更大）。
      outputsize: 5000,
      timezone: 'Asia/Shanghai',
      order: 'asc',
      dp: 5
    },
    options
  )
  if (payload?.status === 'error') throw new Error(payload.message || payload?.meta?.message || '行情 MCP 返回错误')
  const toDay = options.includeNextDayTail ? shiftDateKey(to, 1) : to
  const bars = parseFxKlines(payload, from, toDay).filter(
    (bar) => bar.time.slice(0, 10) <= to || bar.time.slice(11, 16) < '06:00'
  )
  if (!bars.length) {
    throw new Error(`行情 MCP 返回的 ${sourceSymbol} 1 分钟 K 线未覆盖 ${from}~${to}（仅保留最近约 5 天数据）`)
  }
  return bars
}

/**
 * 拉取指定日期（含前 `days` 天作为背景）的 1 分钟 K 线。
 * 仅在内存中返回；失败时记录警告而不是让整个复盘失败。
 */
export async function fetchKlinesForSymbols(
  symbols: string[],
  dateKey: string,
  options: { auth?: string; url?: string; days?: number; includeNextDayTail?: boolean } = {}
): Promise<KlineFetchResult> {
  const days = Math.max(0, Math.min(5, options.days ?? 2))
  const from = shiftDateKey(dateKey, -days)
  const unique = [...new Set(symbols.map(normalizeSymbol).filter(Boolean))]
  const result: KlineFetchResult = { provider: 'none', symbols: {}, warnings: [], requests: 0 }

  for (const symbol of unique) {
    const sourceSymbol = fxMcpSymbol(symbol)
    if (!sourceSymbol) {
      result.warnings.push(`${symbol} 没有配置行情 MCP 品种映射，无法拉取 K 线`)
      continue
    }
    try {
      result.requests += 1
      const bars = await fetchSymbolKlines(symbol, sourceSymbol, from, dateKey, {
        auth: options.auth,
        url: options.url,
        includeNextDayTail: options.includeNextDayTail
      })
      const proxyNote = PROXY_NOTES[symbol]
      result.symbols[symbol] = {
        symbol,
        provider: 'fx_mcp',
        sourceSymbol,
        bars,
        ...(proxyNote ? { warning: proxyNote } : {})
      }
      if (proxyNote) result.warnings.push(proxyNote)
    } catch (error) {
      result.warnings.push(`${symbol} 行情拉取失败：${error instanceof Error ? error.message : '未知错误'}`)
    }
  }

  result.provider = Object.keys(result.symbols).length ? 'fx_mcp' : 'none'
  return result
}

export interface MarketHealthResult {
  ok: boolean
  configured: boolean
  detail: string
  latency_ms: number
}

/**
 * 真实行情检测：实际拉取 1 根 EUR/USD 1 分钟 K 线，验证 FX MCP 鉴权、网络以及上游 Twelve Data 行情可用性。
 * 只拉 1 根并在路由层做短时缓存，几乎不消耗行情额度。
 */
export async function checkFxMarketConnection(
  options: { auth?: string; url?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<MarketHealthResult> {
  if (!options.auth) return { ok: false, configured: false, detail: '未配置 FX_MCP_AUTH', latency_ms: 0 }
  const startedAt = Date.now()
  try {
    const payload = await callFxMcpTool(
      'forex_get_timeseries',
      { symbol: 'EUR/USD', interval: '1min', outputsize: 1, timezone: 'Asia/Shanghai', order: 'desc' },
      { ...options, timeoutMs: options.timeoutMs ?? 8_000 }
    )
    const latency = Date.now() - startedAt
    if (payload?.status === 'error') {
      return {
        ok: false,
        configured: true,
        detail: String(payload.message || '上游行情返回错误').slice(0, 200),
        latency_ms: latency
      }
    }
    if (!Array.isArray(payload?.values) || !payload.values.length) {
      return { ok: false, configured: true, detail: '行情服务未返回 K 线数据', latency_ms: latency }
    }
    return { ok: true, configured: true, detail: `K 线拉取正常（${latency} ms）`, latency_ms: latency }
  } catch (error) {
    const latency = Date.now() - startedAt
    const message =
      error instanceof Error && error.name === 'AbortError'
        ? '行情 MCP 请求超时'
        : error instanceof Error
          ? error.message
          : '行情 MCP 连接失败'
    return { ok: false, configured: true, detail: message.slice(0, 200), latency_ms: latency }
  }
}

export const CHART_INTERVALS = ['1min', '5min', '15min', '30min', '1h'] as const
export type ChartInterval = (typeof CHART_INTERVALS)[number]

const CHART_OUTPUTSIZE: Record<ChartInterval, number> = {
  '1min': 5000,
  '5min': 1500,
  '15min': 1500,
  '30min': 1500,
  '1h': 2000
}

export interface ChartKlineWindow {
  symbol: string
  sourceSymbol: string
  interval: ChartInterval
  /** 目标交易日内的 K 线（按时间升序）。 */
  bars: KlineBar[]
  /** 次日 00:00–05:59 的尾部 K 线（供 MT5 墙钟跨日对齐后匹配使用，不计入全天根数）。 */
  nextDayBars: KlineBar[]
  /** 目标日之前最近的若干根 K 线，仅用于 MA 均线预热计算，展示时可不参与绘制。 */
  warmupBars: KlineBar[]
  isProxy: boolean
  proxyNote: string | null
}

/**
 * 拉取指定日期、指定周期的 K 线窗口（供网页自动画当日 K 线图使用）。
 * 数据只在内存返回，不写入任何 D1 表。
 */
export async function fetchChartKlines(
  symbolInput: string,
  dateKey: string,
  interval: ChartInterval,
  options: { auth?: string; url?: string; timeoutMs?: number } = {}
): Promise<ChartKlineWindow> {
  const symbol = normalizeSymbol(symbolInput)
  const sourceSymbol = fxMcpSymbol(symbol)
  if (!sourceSymbol) throw new Error(`${symbol} 没有配置行情映射（支持黄金/外汇/原油及 NAS100、US30、SPX500）`)
  const payload = await callFxMcpTool(
    'forex_get_timeseries',
    {
      symbol: sourceSymbol,
      interval,
      outputsize: CHART_OUTPUTSIZE[interval] || 1500,
      timezone: 'Asia/Shanghai',
      order: 'asc',
      dp: 5
    },
    { ...options, timeoutMs: options.timeoutMs ?? 20_000 }
  )
  if (payload?.status === 'error') {
    throw new Error(String(payload.message || payload?.meta?.message || '行情 MCP 返回错误'))
  }
  const from = shiftDateKey(dateKey, -40)
  const nextDay = shiftDateKey(dateKey, 1)
  const all = parseFxKlines(payload, from, nextDay)
  const bars = all.filter((bar) => bar.time.slice(0, 10) === dateKey)
  const nextDayBars = all.filter((bar) => bar.time.slice(0, 10) === nextDay && bar.time.slice(11, 16) < '06:00')
  const warmupBars = all.filter((bar) => bar.time.slice(0, 10) < dateKey).slice(-100)
  const proxyNote = PROXY_NOTES[symbol] || null
  return {
    symbol,
    sourceSymbol,
    interval,
    bars,
    nextDayBars,
    warmupBars,
    isProxy: Boolean(proxyNote),
    proxyNote
  }
}
