/**
 * 行情 K 线拉取（Twelve Data 主源，Yahoo 免费备用源）。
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
  provider: 'twelve_data' | 'yahoo'
  sourceSymbol: string
  bars: KlineBar[]
  warning?: string
}

export interface KlineFetchResult {
  provider: 'twelve_data' | 'yahoo' | 'mixed' | 'none'
  symbols: Record<string, SymbolKlines>
  warnings: string[]
  requests: number
}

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

const TD_SYMBOLS: Record<string, string> = {
  XAUUSD: 'XAU/USD',
  XAGUSD: 'XAG/USD',
  EURUSD: 'EUR/USD',
  GBPUSD: 'GBP/USD',
  USDJPY: 'USD/JPY',
  BTCUSD: 'BTC/USD',
  ETHUSD: 'ETH/USD',
  NAS100: 'NDX',
  US30: 'DJI',
  SPX500: 'SPX'
}

const YAHOO_SYMBOLS: Record<string, string> = {
  XAUUSD: 'GC=F',
  XAGUSD: 'SI=F',
  EURUSD: 'EURUSD=X',
  GBPUSD: 'GBPUSD=X',
  USDJPY: 'USDJPY=X',
  BTCUSD: 'BTC-USD',
  ETHUSD: 'ETH-USD',
  NAS100: '^NDX',
  US30: '^DJI',
  SPX500: '^GSPC'
}

function twelveDataSymbol(symbol: string): string | null {
  if (TD_SYMBOLS[symbol]) return TD_SYMBOLS[symbol]
  if (/^[A-Z]{6}$/.test(symbol)) return `${symbol.slice(0, 3)}/${symbol.slice(3)}`
  return null
}

function yahooSymbol(symbol: string): string | null {
  if (YAHOO_SYMBOLS[symbol]) return YAHOO_SYMBOLS[symbol]
  if (/^[A-Z]{6}$/.test(symbol)) return `${symbol}=X`
  return null
}

async function fetchJson(url: string, timeoutMs = 15_000): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; trading-journal-discipline/1.0)'
      }
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`)
    return JSON.parse(text)
  } finally {
    clearTimeout(timer)
  }
}

function inRange(barTime: string, from: string, to: string): boolean {
  const day = barTime.slice(0, 10)
  return day >= from && day <= to
}

async function fetchTwelveData(
  symbol: string,
  sourceSymbol: string,
  from: string,
  to: string,
  apiKey: string
): Promise<KlineBar[]> {
  const url = new URL('https://api.twelvedata.com/time_series')
  url.searchParams.set('symbol', sourceSymbol)
  url.searchParams.set('interval', '1min')
  url.searchParams.set('start_date', `${from} 00:00:00`)
  url.searchParams.set('end_date', `${to} 23:59:59`)
  url.searchParams.set('timezone', 'Asia/Shanghai')
  url.searchParams.set('order', 'ASC')
  url.searchParams.set('outputsize', '5000')
  url.searchParams.set('apikey', apiKey)
  const data = await fetchJson(url.toString())
  if (data?.status === 'error' || !Array.isArray(data?.values)) {
    throw new Error(data?.message || `Twelve Data 未返回 ${symbol} 数据`)
  }
  const bars: KlineBar[] = []
  for (const row of data.values) {
    const time = String(row.datetime || '').slice(0, 16)
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time) || !inRange(time, from, to)) continue
    const open = Number(row.open)
    const high = Number(row.high)
    const low = Number(row.low)
    const close = Number(row.close)
    if (![open, high, low, close].every(Number.isFinite)) continue
    bars.push({ time, open, high, low, close, volume: Number.isFinite(Number(row.volume)) ? Number(row.volume) : null })
  }
  if (!bars.length) throw new Error(`Twelve Data 返回的 ${symbol} K 线为空`)
  return bars
}

async function fetchYahoo(symbol: string, sourceSymbol: string, from: string, to: string): Promise<KlineBar[]> {
  const fromStart = Date.parse(`${from}T00:00:00+08:00`) / 1000
  const toEnd = Date.parse(`${to}T23:59:59+08:00`) / 1000
  const url = new URL(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sourceSymbol)}`)
  url.searchParams.set('interval', '1m')
  url.searchParams.set('period1', String(Math.floor(fromStart)))
  url.searchParams.set('period2', String(Math.floor(toEnd)))
  url.searchParams.set('includePrePost', 'false')
  const data = await fetchJson(url.toString())
  const result = data?.chart?.result?.[0]
  if (!result) {
    const description = data?.chart?.error?.description || 'Yahoo 未返回数据'
    throw new Error(`${sourceSymbol}: ${description}`)
  }
  const timestamps: number[] = result.timestamp || []
  const quote = result.indicators?.quote?.[0] || {}
  const bars: KlineBar[] = []
  for (let index = 0; index < timestamps.length; index += 1) {
    const open = Number(quote.open?.[index])
    const high = Number(quote.high?.[index])
    const low = Number(quote.low?.[index])
    const close = Number(quote.close?.[index])
    if (![open, high, low, close].every(Number.isFinite)) continue
    const time = beijingTimeText(timestamps[index] * 1000)
    if (!inRange(time, from, to)) continue
    bars.push({
      time,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(Number(quote.volume?.[index])) ? Number(quote.volume?.[index]) : null
    })
  }
  if (!bars.length) throw new Error(`${sourceSymbol} 在所选日期没有 1 分钟 K 线（Yahoo 免费源仅保留近 30 天）`)
  bars.sort((left, right) => left.time.localeCompare(right.time))
  return bars
}

/**
 * 拉取指定日期（含前两天作为背景）的 1 分钟 K 线。
 * 仅在内存中返回；失败时记录警告而不是让整个复盘失败。
 */
export async function fetchKlinesForSymbols(
  symbols: string[],
  dateKey: string,
  options: { twelveDataKey?: string; days?: number } = {}
): Promise<KlineFetchResult> {
  const days = Math.max(0, Math.min(5, options.days ?? 2))
  const from = shiftDateKey(dateKey, -days)
  const unique = [...new Set(symbols.map(normalizeSymbol).filter(Boolean))]
  const result: KlineFetchResult = { provider: 'none', symbols: {}, warnings: [], requests: 0 }
  const providers = new Set<string>()

  for (const symbol of unique) {
    let loaded = false
    const tdSym = twelveDataSymbol(symbol)
    if (options.twelveDataKey && tdSym) {
      try {
        result.requests += 1
        const bars = await fetchTwelveData(symbol, tdSym, from, dateKey, options.twelveDataKey)
        result.symbols[symbol] = { symbol, provider: 'twelve_data', sourceSymbol: tdSym, bars }
        providers.add('twelve_data')
        loaded = true
      } catch (error) {
        result.warnings.push(
          `Twelve Data ${tdSym} 拉取失败：${error instanceof Error ? error.message : '未知错误'}，尝试备用源`
        )
      }
    }
    if (loaded) continue
    const ySym = yahooSymbol(symbol)
    if (!ySym) {
      result.warnings.push(`${symbol} 没有配置行情映射，无法拉取 K 线`)
      continue
    }
    try {
      result.requests += 1
      const bars = await fetchYahoo(symbol, ySym, from, dateKey)
      const warning =
        symbol === 'XAUUSD'
          ? '当前使用 Yahoo 黄金期货 GC=F 代替 XAU/USD 现货，点位可能与平台报价存在基差；配置 Twelve Data Key 后优先使用 XAU/USD'
          : undefined
      result.symbols[symbol] = { symbol, provider: 'yahoo', sourceSymbol: ySym, bars, ...(warning ? { warning } : {}) }
      providers.add('yahoo')
      if (warning) result.warnings.push(warning)
    } catch (error) {
      result.warnings.push(`${symbol} 行情拉取失败：${error instanceof Error ? error.message : '未知错误'}`)
    }
  }

  result.provider =
    providers.size > 1
      ? 'mixed'
      : providers.has('twelve_data')
        ? 'twelve_data'
        : providers.has('yahoo')
          ? 'yahoo'
          : 'none'
  return result
}
