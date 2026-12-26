/**
 * TradingView 独立行情组件工具（纯函数）。
 * 品种默认使用 OANDA 外汇/CFD 报价（点位更贴近 MT5 券商），可切换官方指数/现货源。
 */

export type TvSource = 'oanda' | 'official'

export const TV_SOURCE_OPTIONS: Array<{ label: string; value: TvSource }> = [
  { label: 'OANDA 报价（贴近券商）', value: 'oanda' },
  { label: '官方指数 / 现货源', value: 'official' }
]

export const TV_INTERVAL_OPTIONS: Array<{ label: string; value: string }> = [
  { label: '1 分钟', value: '1min' },
  { label: '5 分钟', value: '5min' },
  { label: '15 分钟', value: '15min' },
  { label: '30 分钟', value: '30min' },
  { label: '1 小时', value: '1h' }
]

export const TV_WIDGET_PRIMARY_HOST = 'https://www.tradingview-widget.com'
export const TV_WIDGET_FALLBACK_HOST = 'https://s.tradingview.com'

function normalizeSymbol(symbol: string): string {
  return String(symbol || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

const OANDA_MAP: Record<string, string> = {
  XAUUSD: 'OANDA:XAUUSD',
  GOLD: 'OANDA:XAUUSD',
  XAGUSD: 'OANDA:XAGUSD',
  SILVER: 'OANDA:XAGUSD',
  NAS100: 'OANDA:NAS100USD',
  US100: 'OANDA:NAS100USD',
  NDX: 'OANDA:NAS100USD',
  NASDAQ100: 'OANDA:NAS100USD',
  US30: 'OANDA:US30USD',
  DJI: 'OANDA:US30USD',
  DJIA: 'OANDA:US30USD',
  SPX500: 'OANDA:SPX500USD',
  US500: 'OANDA:SPX500USD',
  SPX: 'OANDA:SPX500USD',
  EURUSD: 'OANDA:EURUSD',
  GBPUSD: 'OANDA:GBPUSD',
  USDJPY: 'OANDA:USDJPY',
  AUDUSD: 'OANDA:AUDUSD',
  NZDUSD: 'OANDA:NZDUSD',
  USDCAD: 'OANDA:USDCAD',
  USDCHF: 'OANDA:USDCHF',
  EURGBP: 'OANDA:EURGBP',
  EURJPY: 'OANDA:EURJPY',
  GBPJPY: 'OANDA:GBPJPY',
  USOIL: 'OANDA:WTICOUSD',
  XTIUSD: 'OANDA:WTICOUSD',
  WTI: 'OANDA:WTICOUSD',
  UKOIL: 'OANDA:BCOUSD',
  BTCUSD: 'OANDA:BTCUSD',
  ETHUSD: 'OANDA:ETHUSD'
}

const OFFICIAL_MAP: Record<string, string> = {
  XAUUSD: 'TVC:GOLD',
  GOLD: 'TVC:GOLD',
  XAGUSD: 'TVC:SILVER',
  SILVER: 'TVC:SILVER',
  NAS100: 'TVC:NDX',
  US100: 'TVC:NDX',
  NDX: 'NASDAQ:NDX',
  NASDAQ100: 'NASDAQ:NDX',
  US30: 'TVC:DJI',
  DJI: 'TVC:DJI',
  DJIA: 'TVC:DJI',
  SPX500: 'TVC:SPX',
  US500: 'TVC:SPX',
  SPX: 'TVC:SPX',
  USOIL: 'TVC:USOIL',
  BTCUSD: 'COINBASE:BTCUSD',
  ETHUSD: 'COINBASE:ETHUSD'
}

/** 日志品种 → TradingView 完整代码（如 OANDA:XAUUSD）。若传入已带冒号的完整 TV 代码则原样使用。 */
export function tvSymbolFor(symbolInput: string, source: TvSource = 'oanda'): string {
  const raw = String(symbolInput || '').trim()
  if (raw.includes(':')) return raw.toUpperCase()
  const symbol = normalizeSymbol(raw)
  if (!symbol) return source === 'oanda' ? 'OANDA:XAUUSD' : 'TVC:GOLD'
  if (source === 'oanda') {
    if (OANDA_MAP[symbol]) return OANDA_MAP[symbol]
    return `OANDA:${symbol}`
  }
  if (OFFICIAL_MAP[symbol]) return OFFICIAL_MAP[symbol]
  if (/^[A-Z]{6}$/.test(symbol)) return `FX_IDC:${symbol}`
  return `OANDA:${symbol}`
}

/** 周期统一转为 TV 的分钟数字符串（如 '5'、'60'、'D'）。 */
export function tvIntervalValue(interval: string | null | undefined): string {
  const raw = String(interval || '').trim()
  const map: Record<string, string> = {
    '1min': '1',
    '5min': '5',
    '15min': '15',
    '30min': '30',
    '1h': '60',
    '4h': '240',
    '1d': 'D',
    '1D': 'D',
    D: 'D'
  }
  if (map[raw]) return map[raw]
  if (/^\d+$/.test(raw) || raw === 'D') return raw
  return '5'
}

export interface TvWidgetOptions {
  symbol: string
  interval?: string
  timezone?: string
  theme?: 'light' | 'dark'
  source?: TvSource
  host?: string
  locale?: string
}

/**
 * 按 TV 官方 embed-widget-advanced-chart.js 的规则构造 iframe src：
 * query 带 locale，hash = encodeURIComponent(JSON.stringify(settings))（跳过 locale/customer）。
 */
export function buildTvWidgetIframeSrc(options: TvWidgetOptions): string {
  const host = options.host || TV_WIDGET_PRIMARY_HOST
  const locale = options.locale || 'zh_CN'
  const settings = {
    autosize: true,
    symbol: tvSymbolFor(options.symbol, options.source || 'oanda'),
    interval: tvIntervalValue(options.interval),
    timezone: options.timezone || 'Asia/Shanghai',
    theme: options.theme || 'light',
    style: '1',
    locale,
    allow_symbol_change: true,
    hide_top_toolbar: false,
    hide_side_toolbar: false,
    save_image: false,
    hide_volume: true,
    withdateranges: true,
    support_host: 'https://www.tradingview.com'
  }
  const hashObj: Record<string, unknown> = {}
  for (const key of Object.keys(settings) as Array<keyof typeof settings>) {
    if (key !== 'locale') hashObj[key] = settings[key]
  }
  return `${host}/embed-widget/advanced-chart/?locale=${encodeURIComponent(locale)}#${encodeURIComponent(JSON.stringify(hashObj))}`
}

export interface TvChartUrlOptions {
  symbol: string
  interval?: string
  date: string
  /** 可选定位时间（HH:mm 或 YYYY-MM-DD HH:mm[:ss]），不传则用当天中午 12:00 定位 */
  timeText?: string | null
  source?: TvSource
}

/** 构造 TV 网页版图表跳转链接（新标签页打开），带品种、周期和日期时间戳参数。 */
export function buildTvChartUrl(options: TvChartUrlOptions): string {
  const symbol = tvSymbolFor(options.symbol, options.source || 'oanda')
  const interval = tvIntervalValue(options.interval)
  let tsMs = Date.parse(`${options.date}T12:00:00+08:00`)
  const rawTime = String(options.timeText || '').trim()
  if (rawTime) {
    if (/^\d{2}:\d{2}/.test(rawTime)) {
      const hm = rawTime.slice(0, 5)
      const secMatch = /^\d{2}:\d{2}:(\d{2})/.exec(rawTime)
      const sec = secMatch ? secMatch[1] : '00'
      tsMs = Date.parse(`${options.date}T${hm}:${sec}+08:00`)
    } else {
      const parsed = Date.parse(`${rawTime.replace(' ', 'T')}+08:00`)
      if (Number.isFinite(parsed)) tsMs = parsed
    }
  }
  const dateSec = Number.isFinite(tsMs) ? Math.floor(tsMs / 1000) : undefined
  const params = new URLSearchParams()
  params.set('symbol', symbol)
  params.set('interval', interval)
  if (dateSec !== undefined) params.set('date', String(dateSec))
  return `https://www.tradingview.com/chart/?${params.toString()}`
}
