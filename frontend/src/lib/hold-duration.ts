/**
 * 与后端 src/lib/hold-duration.ts 完全一致的持仓时长展示格式：
 * 8小时36分钟05秒 / 5分钟08秒 / 45秒。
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

function parseClockSeconds(value: string | null | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(value || ''))
  if (!m) return null
  return (
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0)) /
    1000
  )
}

/** 优先用接口返回的精确 hold_seconds，缺失时按与后端一致的墙钟规则本地计算（含 review 原始墙钟补秒）。 */
export function resolveHoldSeconds(trade: {
  hold_seconds?: number | null
  entry_time?: string | null
  exit_time?: string | null
  review?: string | null
}): number | null {
  if (
    trade.hold_seconds !== null &&
    trade.hold_seconds !== undefined &&
    Number.isFinite(Number(trade.hold_seconds)) &&
    Number(trade.hold_seconds) >= 0
  ) {
    return Math.round(Number(trade.hold_seconds))
  }
  const reviewText = String(trade.review || '')
  const pair =
    /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)\s*(?:→|->|—>|~|至|到)\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)/.exec(
      reviewText
    )
  let entryText = trade.entry_time || ''
  const fromReviewEntry = pair ? pair[1].replace('T', ' ') : null
  if (
    entryText.length <= 16 &&
    fromReviewEntry &&
    fromReviewEntry.slice(0, 16) === entryText.replace('T', ' ').slice(0, 16)
  ) {
    entryText = fromReviewEntry
  }
  const exitText = trade.exit_time || (pair ? pair[2].replace('T', ' ') : null)
  const entry = parseClockSeconds(entryText)
  const exit = parseClockSeconds(exitText)
  if (entry === null || exit === null || exit < entry) return null
  return Math.round(exit - entry)
}
