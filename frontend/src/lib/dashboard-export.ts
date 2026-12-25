import type { EquityGranularity, EquityRange } from './equity'

export type DashboardImageKind = 'equity' | 'calendar' | 'custom' | 'all'
export type DashboardExportBlock = 'overview' | 'equity' | 'calendar' | 'symbols' | 'insights'

export interface DashboardImageOptions {
  range: EquityRange
  granularity: EquityGranularity
  month: string
  blocks: DashboardExportBlock[]
}

/** 可单独选择的看板区块，顺序也是组合图片里从上到下的顺序。 */
export const DASHBOARD_EXPORT_BLOCKS: Array<{ key: DashboardExportBlock; label: string; selector: string }> = [
  { key: 'overview', label: '指标概览', selector: '.metrics-overview' },
  { key: 'equity', label: '收益曲线', selector: '.equity-panel' },
  { key: 'calendar', label: '盈亏日历', selector: '.calendar-panel' },
  { key: 'symbols', label: '品种统计', selector: '.symbols-panel' },
  { key: 'insights', label: '复盘洞察', selector: '.analysis-wrap' }
]
export const ALL_EXPORT_BLOCKS = DASHBOARD_EXPORT_BLOCKS.map((block) => block.key)

export const DASHBOARD_IMAGE_OPTIONS: Array<{ label: string; key: DashboardImageKind }> = [
  { label: '收益曲线（PNG）', key: 'equity' },
  { label: '盈亏日历（PNG）', key: 'calendar' },
  { label: '自选组合（PNG）', key: 'custom' },
  { label: '全部看板（不含交易日志）', key: 'all' }
]

export function isDashboardImageKind(value: unknown): value is DashboardImageKind {
  return value === 'equity' || value === 'calendar' || value === 'custom' || value === 'all'
}

export function isDashboardExportBlock(value: unknown): value is DashboardExportBlock {
  return typeof value === 'string' && ALL_EXPORT_BLOCKS.includes(value as DashboardExportBlock)
}

/** 兼容逗号字符串（URL 查询参数）与数组，过滤非法值并按固定顺序返回。 */
export function parseDashboardBlocks(value: unknown): DashboardExportBlock[] {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(',')
  const selected = new Set(raw.map((item) => String(item).trim()).filter(isDashboardExportBlock))
  return ALL_EXPORT_BLOCKS.filter((key) => selected.has(key))
}

/** 各导出入口的默认勾选：单图选项只选自己；自选组合默认全选。 */
export function defaultBlocksForKind(kind: DashboardImageKind | null | undefined): DashboardExportBlock[] {
  if (kind === 'equity') return ['equity']
  if (kind === 'calendar') return ['calendar']
  if (kind === 'custom') return [...ALL_EXPORT_BLOCKS]
  return []
}

/** 当前月份键（YYYY-MM）。 */
export function currentMonthKey(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

export function monthLabel(key: string): string {
  const [year, month] = key.split('-')
  return `${year}年${Number(month)}月`
}

/**
 * 可导出日历的月份列表（新 → 旧）：从本月往前至少 12 个月；如果已有更早的数据，一直列到最早月份。
 */
export function buildMonthList(earliest: string | null | undefined, now = new Date()): string[] {
  const current = currentMonthKey(now)
  const earliestValid = earliest && /^\d{4}-(0[1-9]|1[0-2])$/.test(earliest) && earliest < current ? earliest : ''
  const list: string[] = []
  let [year, month] = current.split('-').map(Number)
  for (let index = 0; index < 240; index += 1) {
    const key = `${year}-${String(month).padStart(2, '0')}`
    list.push(key)
    const reachedEarliest = !earliestValid || key <= earliestValid
    if (reachedEarliest && list.length >= 12) break
    month -= 1
    if (month === 0) {
      month = 12
      year -= 1
    }
  }
  return list
}

/** 等浏览器完成两帧绘制，确保导出前文案、图表和样式已更新。 */
export function waitForPaint(): Promise<void> {
  return new Promise((resolve) => {
    // 安卓浏览器弹出下载/切后台时 rAF 会被暂停，必须有超时兜底，
    // 否则导出流程会一直挂着、遮罩转圈不退出。
    let done = false
    const finish = () => {
      if (!done) {
        done = true
        resolve()
      }
    }
    setTimeout(finish, 300)
    if (typeof requestAnimationFrame === 'undefined') return
    requestAnimationFrame(() => requestAnimationFrame(finish))
  })
}

export class ExportTimeoutError extends Error {
  constructor(message = '生成图片超时，请重试') {
    super(message)
    this.name = 'ExportTimeoutError'
  }
}

/** 给导出任务加超时上限：超时后触发 onTimeout（用于中止迟到写入）并抛出 ExportTimeoutError。 */
export async function runWithTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
  message = '生成图片超时，请重试'
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.()
          reject(new ExportTimeoutError(message))
        }, timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export const DEFAULT_EXPORT_TIMEOUT_MS = 30_000
const CHUNK_RELOAD_KEY = 'trading-journal:export-chunk-reload'

export function isStaleChunkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '')
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Loading chunk .* failed/i.test(
    message
  )
}

function reloadOnceForStaleChunk(): boolean {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || 0)
    if (Date.now() - last < 30_000) return false
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    window.location.reload()
    return true
  } catch {
    return false
  }
}

/**
 * 按需加载截图库并导出图片。
 * 截图库（html-to-image）单独成块，只有真正点下载时才加载，避免 90KB+ 的脚本进入首屏。
 * 若部署后旧页面引用的旧分块已失效，自动刷新一次拿新版本资源。
 */
export async function exportDashboardImage(
  kind: DashboardImageKind,
  options: { timeoutMs?: number; blocks?: DashboardExportBlock[] } = {}
): Promise<void> {
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS
  const task = (async () => {
    let capture: typeof import('./download-image')
    try {
      capture = await import('./download-image')
    } catch (error) {
      if (isStaleChunkError(error) && reloadOnceForStaleChunk()) {
        // 页面即将刷新：保持进行中状态，避免调用方先提示成功或跳走。
        return await new Promise<never>(() => {})
      }
      throw new Error('图片导出组件加载失败，请刷新页面后重试')
    }
    if (controller.signal.aborted) throw new ExportTimeoutError()
    await capture.downloadDashboardImage(kind, controller.signal, options.blocks)
  })()
  await runWithTimeout(task, timeoutMs, () => controller.abort())
}
