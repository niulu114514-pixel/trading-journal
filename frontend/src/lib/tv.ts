/**
 * TradingView 跳转链接工具（纯函数）：项目内不内嵌 TV 在线图表，统一在新标签页打开 TradingView 当天行情。
 */

export type TvSource = 'oanda' | 'official'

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

/** 日志品种 → TradingView 完整代码（默认 OANDA 报价，贴近 MT5 券商点位；已带冒号则原样返回）。 */
export function tvSymbolFor(symbolInput: string, source: TvSource = 'oanda'): string {
  const raw = String(symbolInput || '').trim()
  if (raw.includes(':')) return raw.toUpperCase()
  const symbol = normalizeSymbol(raw)
  if (!symbol) return 'OANDA:XAUUSD'
  if (source === 'official') {
    const officialMap: Record<string, string> = {
      XAUUSD: 'TVC:GOLD',
      NAS100: 'TVC:NDX',
      US30: 'TVC:DJI',
      SPX500: 'TVC:SPX'
    }
    if (officialMap[symbol]) return officialMap[symbol]
    if (/^[A-Z]{6}$/.test(symbol)) return `FX_IDC:${symbol}`
  }
  if (OANDA_MAP[symbol]) return OANDA_MAP[symbol]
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

import { beijingShiftHoursFromMt5, shiftWallClock } from '../../../src/lib/market-time'

const INDEX_SYMBOLS = new Set(['NAS100', 'US100', 'NDX', 'US30', 'DJI', 'DJIA', 'SPX500', 'SPX', 'US500'])

/** 计算某品种当天开盘时间（转换为北京时间 HH:mm），用于跳转与剪贴板直达定位。 */
export function marketOpenBeijing(
  symbolInput: string,
  date: string
): { time: string; dateTimeText: string; desc: string } {
  const norm = normalizeSymbol(symbolInput)
  const isIndex = INDEX_SYMBOLS.has(norm)
  let hhmm = '06:00'
  if (isIndex) {
    // 美股常规开盘 09:30 ET：美东夏令时(UTC-4)对应北京 21:30，冬令时(UTC-5)对应北京 22:30
    hhmm = beijingShiftHoursFromMt5(date) === 5 ? '21:30' : '22:30'
  } else {
    // MT5 交易日 00:00 开盘 -> 北京时间 05:00（夏令时）/ 06:00（冬令时）
    const shifted = shiftWallClock(`${date} 00:00:00`, beijingShiftHoursFromMt5(date))
    hhmm = shifted ? shifted.slice(11, 16) : '06:00'
  }
  const desc = isIndex ? `美股开盘 ${hhmm}` : `开盘 ${hhmm}`
  return { time: hhmm, dateTimeText: `${date} ${hhmm}`, desc }
}

export interface TvChartUrlOptions {
  symbol: string
  interval?: string
  date: string
  /** 可选参考时刻（HH:mm 或 YYYY-MM-DD HH:mm[:ss]），不传则用当天中午 12:00 定位 */
  timeText?: string | null
  source?: TvSource
}

/** 构造 TV 网页版当天行情跳转链接（新标签页打开），带 symbol / interval / date 时间戳参数。 */
export function buildTvChartUrl(options: TvChartUrlOptions): string {
  const symbol = tvSymbolFor(options.symbol, options.source || 'oanda')
  const interval = tvIntervalValue(options.interval)
  const open = marketOpenBeijing(options.symbol, options.date)
  let tsMs = Date.parse(`${options.date}T${open.time}:00+08:00`)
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
