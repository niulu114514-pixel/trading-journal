/**
 * 时区感知的轻量调度时间引擎（纯函数，零依赖，可单测）：
 * 借鉴 cloud-reminder 的「预计算 next_run + 单次 / 间隔重复 / 定时重复」模型。
 * - 5 段 Cron（分 时 日 月 周），支持 * , - / 与英文缩写，支持时区（默认 Asia/Shanghai 北京时间）；
 * - 下次运行采用「先按日纯整数过滤、命中日再算候选时刻」算法，日常场景 O(1) 内完成，杜绝按分钟循环百万次。
 */

export type ScheduleType = 'cron' | 'interval' | 'once'
export type IntervalUnit = 'minute' | 'hour' | 'day' | 'week'

export interface ScheduleSpec {
  schedule_type: ScheduleType
  cron_expr?: string | null
  interval_unit?: string | null
  interval_value?: number | null
  run_at?: number | null
  timezone?: string | null
}

export interface ZonedParts {
  y: number
  mo: number
  d: number
  h: number
  mi: number
  s: number
  dow: number
}

const DEFAULT_TZ = 'Asia/Shanghai'
const formatters = new Map<string, Intl.DateTimeFormat>()

function getFormatter(tz: string): Intl.DateTimeFormat {
  const safeTz = tz || DEFAULT_TZ
  const cached = formatters.get(safeTz)
  if (cached) return cached
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  })
  formatters.set(safeTz, f)
  return f
}

export function validateTimezone(tz: string | null | undefined): string | null {
  const value = String(tz || '').trim() || DEFAULT_TZ
  try {
    getFormatter(value)
    return null
  } catch {
    return `时区「${value}」不是有效的 IANA 时区名称（如 Asia/Shanghai）`
  }
}

export function getZonedParts(epochSec: number, tz = DEFAULT_TZ): ZonedParts {
  const parts = getFormatter(tz || DEFAULT_TZ).formatToParts(new Date(epochSec * 1000))
  const map: Record<string, number> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = parseInt(p.value, 10)
  }
  const h = map.hour === 24 ? 0 : map.hour
  const dow = new Date(Date.UTC(map.year, map.month - 1, map.day)).getUTCDay()
  return { y: map.year, mo: map.month, d: map.day, h, mi: map.minute, s: map.second || 0, dow }
}

function zonedOffsetMs(epochMs: number, tz: string): number {
  const p = getZonedParts(Math.floor(epochMs / 1000), tz)
  const shownUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s)
  return shownUtc - Math.floor(epochMs / 1000) * 1000
}

export function zonedTimeToEpoch(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  tz = DEFAULT_TZ,
  sec = 0
): number {
  const guessMs = Date.UTC(y, mo - 1, d, h, mi, sec)
  const off1 = zonedOffsetMs(guessMs, tz || DEFAULT_TZ)
  let utcMs = guessMs - off1
  const off2 = zonedOffsetMs(utcMs, tz || DEFAULT_TZ)
  if (off2 !== off1) utcMs = guessMs - off2
  return Math.floor(utcMs / 1000)
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12
}
const DOW_NAMES: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 }

export interface ParsedCron {
  minutes: Set<number>
  hours: Set<number>
  doms: Set<number>
  months: Set<number>
  dows: Set<number>
  domRestricted: boolean
  dowRestricted: boolean
  raw: { mi: string; h: string; dom: string; mo: string; dow: string }
}

function replaceNames(token: string, map: Record<string, number>): string {
  return token.replace(/[A-Za-z]{3}/g, (m) => {
    const v = map[m.toUpperCase()]
    return v === undefined ? m : String(v)
  })
}

function parseField(
  field: string,
  min: number,
  max: number,
  label: string,
  nameMap?: Record<string, number>
): Set<number> {
  const out = new Set<number>()
  const f = (nameMap ? replaceNames(field, nameMap) : field).trim()
  if (!f) throw new Error(`${label}字段不能为空`)
  for (const part of f.split(',')) {
    if (!part) throw new Error(`${label}字段包含空段：${field}`)
    const segs = part.split('/')
    if (segs.length > 2) throw new Error(`${label}字段格式错误：${part}`)
    const rangePart = segs[0]
    const step = segs[1] !== undefined ? Number(segs[1]) : 1
    if (!Number.isInteger(step) || step < 1 || step > 1000) throw new Error(`${label}步长无效：${part}`)

    let lo = min
    let hi = max
    if (rangePart === '*') {
      lo = min
      hi = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-')
      if (!/^\d+$/.test(a || '') || !/^\d+$/.test(b || '')) throw new Error(`${label}范围无效：${part}`)
      lo = Number(a)
      hi = Number(b)
    } else {
      if (!/^\d+$/.test(rangePart)) throw new Error(`${label}数值无效：${part}`)
      lo = Number(rangePart)
      // 与标准 Vixie Cron 一致：单值带步长（如 5/15）表示从该值到字段上限按步长递增
      hi = segs[1] !== undefined ? max : lo
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`${label}数值超出范围（${min}–${max}）：${part}`)
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  if (!out.size) throw new Error(`${label}未匹配到任何有效数值`)
  return out
}

export function parseCron(expr: string): ParsedCron {
  const clean = String(expr || '').trim()
  const fields = clean.split(/\s+/).filter(Boolean)
  if (fields.length !== 5) throw new Error('Cron 表达式必须包含 5 段（分 时 日 月 周），例如：30 2 * * *')
  const [mi, h, dom, mo, dow] = fields
  const dowsRaw = parseField(dow, 0, 7, '星期', DOW_NAMES)
  const dows = new Set<number>()
  for (const v of dowsRaw) dows.add(v === 7 ? 0 : v)
  return {
    minutes: parseField(mi, 0, 59, '分钟'),
    hours: parseField(h, 0, 23, '小时'),
    doms: parseField(dom, 1, 31, '日期'),
    months: parseField(mo, 1, 12, '月份', MONTH_NAMES),
    dows,
    domRestricted: dom.trim() !== '*',
    dowRestricted: dow.trim() !== '*',
    raw: { mi, h, dom, mo, dow }
  }
}

export function validateCron(expr: string): string | null {
  try {
    parseCron(expr)
    return null
  } catch (e) {
    return e instanceof Error ? e.message : 'Cron 表达式无效'
  }
}

/** 严格晚于 afterEpochSec 的下一次 Cron 运行时间（epoch 秒）；370 天内无匹配返回 null。 */
export function nextCronRun(expr: string, tz: string, afterEpochSec: number): number | null {
  const cron = parseCron(expr)
  const safeTz = tz || DEFAULT_TZ
  const hours = [...cron.hours].sort((a, b) => a - b)
  const minutes = [...cron.minutes].sort((a, b) => a - b)
  const pairs: Array<[number, number]> = []
  for (const h of hours) for (const m of minutes) pairs.push([h, m])

  const startZoned = getZonedParts(afterEpochSec, safeTz)
  const baseDayUtc = Date.UTC(startZoned.y, startZoned.mo - 1, startZoned.d)

  for (let offset = 0; offset <= 370; offset += 1) {
    const dayDate = new Date(baseDayUtc + offset * 86_400_000)
    const y = dayDate.getUTCFullYear()
    const mo = dayDate.getUTCMonth() + 1
    const d = dayDate.getUTCDate()
    const dow = dayDate.getUTCDay()

    if (!cron.months.has(mo)) continue
    const domOk = cron.doms.has(d)
    const dowOk = cron.dows.has(dow)
    if (cron.domRestricted && cron.dowRestricted) {
      if (!domOk && !dowOk) continue
    } else if (cron.domRestricted) {
      if (!domOk) continue
    } else if (cron.dowRestricted) {
      if (!dowOk) continue
    }

    for (const [h, mi] of pairs) {
      if (offset === 0 && (h < startZoned.h || (h === startZoned.h && mi <= startZoned.mi))) continue
      const epoch = zonedTimeToEpoch(y, mo, d, h, mi, safeTz)
      if (epoch <= afterEpochSec) continue
      const check = getZonedParts(epoch, safeTz)
      if (check.y !== y || check.mo !== mo || check.d !== d) continue
      return epoch
    }
  }
  return null
}

export function validateInterval(unit: string | null | undefined, value: number | null | undefined): string | null {
  const units: Record<IntervalUnit, [number, number]> = {
    minute: [1, 10_080],
    hour: [1, 720],
    day: [1, 365],
    week: [1, 52]
  }
  if (!unit || !(unit in units)) return '间隔单位只支持 minute / hour / day / week'
  const v = Number(value)
  const [lo, hi] = units[unit as IntervalUnit]
  if (!Number.isInteger(v) || v < lo || v > hi) return `间隔数值需为 ${lo}–${hi} 的整数`
  return null
}

export function nextIntervalRun(
  anchorEpoch: number | null | undefined,
  unit: string,
  value: number,
  tz: string,
  afterEpochSec: number
): number | null {
  if (validateInterval(unit, value)) return null
  const safeTz = tz || DEFAULT_TZ
  const anchor = anchorEpoch && anchorEpoch > 0 ? Math.floor(anchorEpoch) : afterEpochSec
  if (unit === 'minute' || unit === 'hour') {
    const stepSec = value * (unit === 'minute' ? 60 : 3600)
    if (afterEpochSec < anchor) return anchor
    return anchor + (Math.floor((afterEpochSec - anchor) / stepSec) + 1) * stepSec
  }
  const stepDays = value * (unit === 'week' ? 7 : 1)
  const a = getZonedParts(anchor, safeTz)
  const roughK =
    afterEpochSec > anchor ? Math.max(0, Math.floor((afterEpochSec - anchor) / (stepDays * 86_400)) - 2) : 0
  for (let k = roughK; k < roughK + 20; k += 1) {
    const dt = new Date(Date.UTC(a.y, a.mo - 1, a.d + k * stepDays))
    const occ = zonedTimeToEpoch(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), a.h, a.mi, safeTz, a.s)
    if (occ > afterEpochSec) return occ
  }
  return null
}

/** 统一的下次运行时间入口：once / interval / cron。 */
export function nextScheduleRun(spec: ScheduleSpec, afterEpochSec: number): number | null {
  const tz = spec.timezone || DEFAULT_TZ
  if (spec.schedule_type === 'once') {
    const at = Number(spec.run_at || 0)
    return at > afterEpochSec ? Math.floor(at) : null
  }
  if (spec.schedule_type === 'interval') {
    return nextIntervalRun(
      spec.run_at,
      String(spec.interval_unit || ''),
      Number(spec.interval_value || 0),
      tz,
      afterEpochSec
    )
  }
  if (spec.schedule_type === 'cron') {
    return nextCronRun(String(spec.cron_expr || ''), tz, afterEpochSec)
  }
  return null
}

export function formatEpochInTz(epochSec: number | null | undefined, tz = DEFAULT_TZ): string {
  if (!epochSec || !Number.isFinite(epochSec)) return '—'
  const p = getZonedParts(epochSec, tz || DEFAULT_TZ)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`
}

function tzLabel(tz: string | null | undefined): string {
  return !tz || tz === 'Asia/Shanghai' ? '北京时间' : tz
}

const DOW_TEXT = ['日', '一', '二', '三', '四', '五', '六']
const UNIT_TEXT: Record<string, string> = { minute: '分钟', hour: '小时', day: '天', week: '周' }

export function describeSchedule(spec: ScheduleSpec): string {
  const tzName = tzLabel(spec.timezone)
  if (spec.schedule_type === 'once') {
    return `单次 · ${formatEpochInTz(Number(spec.run_at || 0), spec.timezone || DEFAULT_TZ).slice(0, 16)}（${tzName}）`
  }
  if (spec.schedule_type === 'interval') {
    return `每 ${Number(spec.interval_value || 0)} ${UNIT_TEXT[spec.interval_unit || ''] || spec.interval_unit || ''}`
  }
  const expr = String(spec.cron_expr || '').trim()
  try {
    const cron = parseCron(expr)
    const onlyMinuteStep = /^\*\/(\d+)$/.exec(cron.raw.mi.trim())
    if (onlyMinuteStep && cron.raw.h === '*' && !cron.domRestricted && !cron.dowRestricted && cron.raw.mo === '*') {
      return `每 ${Number(onlyMinuteStep[1])} 分钟`
    }
    const singleTime = cron.hours.size === 1 && cron.minutes.size === 1
    const hh = String([...cron.hours][0] ?? 0).padStart(2, '0')
    const mm = String([...cron.minutes][0] ?? 0).padStart(2, '0')
    const timeText = singleTime ? ` ${hh}:${mm}` : ''

    // 纯小时/分钟周期（无日期与星期限制）优先给出直观的周期文案，避免出现「每天（北京时间）」不带时间的空描述。
    if (!cron.domRestricted && !cron.dowRestricted && cron.raw.mo === '*') {
      if (cron.raw.h === '*') {
        if (cron.minutes.size === 1) return `每小时第 ${mm} 分（${tzName}）`
      }
      const hourStep = /^\*\/(\d+)$/.exec(cron.raw.h.trim())
      if (hourStep && cron.minutes.size === 1) {
        return `每 ${Number(hourStep[1])} 小时${Number(mm) ? `（第 ${mm} 分）` : ''}（${tzName}）`
      }
    }

    if (!cron.domRestricted && cron.raw.mo === '*') {
      if (singleTime && cron.dows.size === 7) return `每天${timeText}（${tzName}）`
      if (singleTime && cron.dows.size === 5 && [1, 2, 3, 4, 5].every((d) => cron.dows.has(d))) {
        return `工作日（周一至周五）${timeText}（${tzName}）`
      }
      if (cron.dowRestricted) {
        const sorted = [...cron.dows].sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b))
        if (singleTime) return `每周${sorted.map((d) => DOW_TEXT[d]).join('、')}${timeText}（${tzName}）`
      }
      if (!cron.dowRestricted && cron.hours.size <= 4 && cron.minutes.size === 1) {
        const times = [...cron.hours]
          .sort((a, b) => a - b)
          .map((h) => `${String(h).padStart(2, '0')}:${mm}`)
          .join('、')
        return `每天 ${times}（${tzName}）`
      }
    }
    if (singleTime && !cron.dowRestricted && cron.raw.mo === '*' && cron.raw.dom.match(/^[\d,]+$/)) {
      const days = [...cron.doms].sort((a, b) => a - b)
      return `每月 ${days.join('、')} 号${timeText}（${tzName}）`
    }
    return `Cron「${expr}」（${tzName}）`
  } catch {
    return `Cron「${expr}」`
  }
}
