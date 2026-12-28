import { resolveWallClockTimes, wallClockToEpochSeconds } from './market-time'

/**
 * 持仓时长统一展示格式：天 / 小时 / 分钟 / 秒，精确到秒并零补齐下级分钟与秒。
 * 示例：30965 -> "8小时36分钟05秒"；185 -> "3分钟05秒"；45 -> "45秒"；90061 -> "1天1小时01分钟01秒"。
 */
export function formatHoldDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds)) || Number(seconds) < 0) {
    return '—'
  }
  const total = Math.round(Number(seconds))
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const restSeconds = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')

  if (days > 0) return `${days}天${hours}小时${pad(minutes)}分钟${pad(restSeconds)}秒`
  if (hours > 0) return `${hours}小时${pad(minutes)}分钟${pad(restSeconds)}秒`
  if (minutes > 0) return `${minutes}分钟${pad(restSeconds)}秒`
  return `${restSeconds}秒`
}

/** 把旧复盘文本里「持仓 789 秒 / 持仓时间约 30965 秒」等原始秒数改写为统一可读格式（幂等）。 */
export function beautifyHoldDurationInText(text: string | null | undefined): string {
  return String(text || '').replace(
    /(持仓(?:时间)?(?:仅|约|为|共|达到|达)?\s*[：:]?\s*)(\d+(?:\.\d+)?)\s*秒/g,
    (_match, prefix: string, num: string) => {
      const value = Number(num)
      if (!Number.isFinite(value) || value < 0) return _match
      return `${prefix.replace(/\s+/g, '')}${formatHoldDuration(value)}`
    }
  )
}

function timeSeconds(text: string | null | undefined): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(text || ''))
  if (!match) return null
  const [, year, month, day, hour = '0', minute = '0', second = '0'] = match
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) / 1000
}

/**
 * 计算交易实际持仓秒数：优先同一墙钟时间轴相减（自动从 review「原始墙钟 A→B」补齐秒级开平仓时刻，
 * 不受 MT5 墙钟与北京时间混存影响）；返回非负整数秒，无法确定时返回 null。
 */
export function computeHoldSeconds(trade: {
  entry_time: string
  exit_time?: string | null
  review?: string | null
}): number | null {
  const wall = resolveWallClockTimes(trade)
  const entry = wall.entryWallClock ? wallClockToEpochSeconds(wall.entryWallClock) : timeSeconds(trade.entry_time)
  const exit = wall.exitWallClock ? wallClockToEpochSeconds(wall.exitWallClock) : timeSeconds(trade.exit_time ?? null)
  if (entry === null || exit === null || exit < entry) return null
  return Math.round(exit - entry)
}
