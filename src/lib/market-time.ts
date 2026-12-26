/**
 * MT5 平台墙钟与北京时间对齐工具（纯函数，前后端共用）。
 *
 * 背景：部分 MT5 导入的交易把「经纪商原始墙钟」直接写进了 entry_time（未换算成北京时间），
 * 且老数据 exit_time 列为 NULL、秒级开平仓时间只存在于 review 备注的「原始墙钟 A→B」文本里。
 * 这里不修改数据库原始字段，只在画图与 AI 行情分析匹配 K 线时做内存对齐。
 */

export type TimeAlignMode = 'mt5_auto' | 'none'

export function isTimeAlignMode(value: unknown): value is TimeAlignMode {
  return value === 'mt5_auto' || value === 'none'
}

function nthSundayDateKey(year: number, monthIndex0: number, nth: number): string {
  const first = new Date(Date.UTC(year, monthIndex0, 1))
  const firstSundayOffset = (7 - first.getUTCDay()) % 7
  const day = 1 + firstSundayOffset + (nth - 1) * 7
  return new Date(Date.UTC(year, monthIndex0, day)).toISOString().slice(0, 10)
}

/** MT5 服务器标准时区（跟随美东夏令时）：夏令时 UTC+3，冬令时 UTC+2。 */
export function mt5ServerUtcOffsetHours(dateKey: string): number {
  const year = Number(String(dateKey || '').slice(0, 4))
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return 2
  // 美国夏令时：3 月第二个周日至 11 月第一个周日（不含周日切换日当天，周日外汇休市）
  const dstStart = nthSundayDateKey(year, 2, 2)
  const dstEnd = nthSundayDateKey(year, 10, 1)
  const key = String(dateKey).slice(0, 10)
  return key >= dstStart && key < dstEnd ? 3 : 2
}

/** MT5 墙钟换算为北京时间需要加的小时数：夏令时 +5h，冬令时 +6h。 */
export function beijingShiftHoursFromMt5(dateKey: string): number {
  return 8 - mt5ServerUtcOffsetHours(dateKey)
}

/** 规范化 "YYYY-MM-DD HH:mm[:ss]" 或 ISO 字符串为 UTC 秒时间戳；无效返回 null。 */
export function wallClockToEpochSeconds(text: string | null | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(text || '').trim())
  if (!m) return null
  const ms = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] || 0),
    Number(m[5] || 0),
    Number(m[6] || 0)
  )
  const d = new Date(ms)
  // 校验日期有效性（如 2 月 30 日）
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3]))
    return null
  return ms / 1000
}

/** 对墙钟时间加减小时（支持跨日进位），输出 YYYY-MM-DD HH:mm:ss；解析失败返回 null。 */
export function shiftWallClock(text: string | null | undefined, offsetHours: number): string | null {
  const sec = wallClockToEpochSeconds(text)
  if (sec === null) return null
  return new Date((sec + offsetHours * 3600) * 1000).toISOString().replace('T', ' ').slice(0, 19)
}

function normalizeWallClock(text: string): string | null {
  return shiftWallClock(text, 0)
}

/** 从 MT5 备注 review 文本解析「经纪商原始墙钟 entry→exit」秒级时间。 */
export function parseMt5ReviewTimes(review: string | null | undefined): {
  entryWallClock: string
  exitWallClock: string | null
} | null {
  const text = String(review || '')
  if (!text) return null
  const pairPattern =
    /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)\s*(?:→|->|—>|~|至|到)\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)/
  const labeledPattern =
    /原始墙钟[^\d]{0,20}(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)\s*(?:→|->|—>|~|至|到)\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)/
  const match = labeledPattern.exec(text) || pairPattern.exec(text)
  if (!match) return null
  const entryWallClock = normalizeWallClock(match[1])
  const exitWallClock = match[2] ? normalizeWallClock(match[2]) : null
  if (!entryWallClock) return null
  return { entryWallClock, exitWallClock }
}

export interface TradeTimeLike {
  entry_time?: string | null
  exit_time?: string | null
  review?: string | null
}

/** 解析交易的开/平仓墙钟：优先数据库字段；entry 缺秒且 review 同分钟时补秒；exit 缺失时从 review 解析。 */
export function resolveWallClockTimes(trade: TradeTimeLike): {
  entryWallClock: string | null
  exitWallClock: string | null
} {
  const fromReview = parseMt5ReviewTimes(trade.review)
  const rawEntry = String(trade.entry_time || '').trim()
  let entryWallClock = rawEntry ? normalizeWallClock(rawEntry) : fromReview?.entryWallClock || null
  if (
    rawEntry &&
    rawEntry.length <= 16 &&
    fromReview?.entryWallClock &&
    fromReview.entryWallClock.slice(0, 16) === rawEntry.replace('T', ' ').slice(0, 16)
  ) {
    entryWallClock = fromReview.entryWallClock
  }
  const exitWallClock = trade.exit_time
    ? normalizeWallClock(String(trade.exit_time))
    : fromReview?.exitWallClock || null
  return { entryWallClock, exitWallClock }
}

export interface AlignedTradeTimes {
  /** 对齐后的北京时间 YYYY-MM-DD HH:mm:ss（mode='none' 时等于规范化后的原始墙钟） */
  entryBeijing: string | null
  exitBeijing: string | null
  /** 实际加的小时偏移（+6 / +5 / 0） */
  offsetHours: number
}

/** 将交易开/平仓墙钟转换为北京时间，用于在行情 K 线上定位。 */
export function resolveBeijingTimes(trade: TradeTimeLike, mode: TimeAlignMode = 'mt5_auto'): AlignedTradeTimes {
  const { entryWallClock, exitWallClock } = resolveWallClockTimes(trade)
  const offsetHours = mode === 'mt5_auto' && entryWallClock ? beijingShiftHoursFromMt5(entryWallClock.slice(0, 10)) : 0
  return {
    entryBeijing: entryWallClock ? shiftWallClock(entryWallClock, offsetHours) : null,
    exitBeijing: exitWallClock ? shiftWallClock(exitWallClock, offsetHours) : null,
    offsetHours
  }
}

export interface BarLocation {
  /** bar 在数组中的下标 */
  index: number
  /** 目标时刻在该根 K 线周期内的时间比例 0~1 */
  fraction: number
}

/**
 * 在按时间升序排列的 K 线中精确定位某北京时间落在哪一根以及柱内比例。
 * 仅当目标时间严格落在某根 bar 的 [barStart, barStart + interval) 区间内才返回命中；
 * 落在休市缺口或行情范围外时返回 null（绝不硬塞到上一根或最后一根 K 线上）。
 */
export function locateBarForBeijingTime(
  bars: Array<{ time: string }>,
  beijingTime: string | null | undefined,
  intervalMinutes: number
): BarLocation | null {
  const targetSec = wallClockToEpochSeconds(beijingTime)
  if (targetSec === null || !bars.length || intervalMinutes <= 0) return null
  const stepSec = intervalMinutes * 60
  const timesSec = bars.map((b) => wallClockToEpochSeconds(b.time) ?? -1)
  let lo = 0,
    hi = timesSec.length - 1,
    ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (timesSec[mid] <= targetSec) {
      ans = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  if (ans < 0) return null
  const barStart = timesSec[ans]
  if (barStart < 0 || targetSec < barStart || targetSec >= barStart + stepSec) return null
  return { index: ans, fraction: (targetSec - barStart) / stepSec }
}
