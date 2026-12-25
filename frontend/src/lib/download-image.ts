import { toBlob } from 'html-to-image'
import type { EquityGranularity, EquityRange } from './equity'

export type DashboardImageKind = 'equity' | 'calendar' | 'all'

export interface DashboardImageOptions {
  range: EquityRange
  granularity: EquityGranularity
  month: string
}

export const DASHBOARD_IMAGE_OPTIONS: Array<{ label: string; key: DashboardImageKind }> = [
  { label: '收益曲线（PNG）', key: 'equity' },
  { label: '盈亏日历（PNG）', key: 'calendar' },
  { label: '全部看板（不含交易日志）', key: 'all' }
]

const TARGETS: Record<DashboardImageKind, { selector: string; name: string }> = {
  equity: { selector: '.equity-panel', name: '收益曲线' },
  calendar: { selector: '.calendar-panel', name: '盈亏日历' },
  all: { selector: '.dashboard-export', name: '数据看板' }
}

export function isDashboardImageKind(value: unknown): value is DashboardImageKind {
  return value === 'equity' || value === 'calendar' || value === 'all'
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
    if (month === 0) { month = 12; year -= 1 }
  }
  return list
}

/** 等浏览器完成两帧绘制，确保导出前文案、图表和样式已更新。 */
export function waitForPaint(): Promise<void> {
  return new Promise(resolve => {
    // 安卓浏览器弹出下载/切后台时 rAF 会被暂停，必须有超时兜底，
    // 否则导出流程会一直挂着、遮罩转圈不退出。
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    setTimeout(finish, 300)
    if (typeof requestAnimationFrame === 'undefined') return
    requestAnimationFrame(() => requestAnimationFrame(finish))
  })
}

function timestamp(): string {
  const now = new Date()
  const part = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}`
}

/**
 * 把看板中的指定区域导出为 PNG：收益曲线、盈亏日历，或整块看板（不含交易日志）。
 * 节点按当前 DOM 尺寸克隆渲染，容器滚动位置不会影响导出范围。
 * 调用前请先把范围、粒度、月份切到想要导出的状态，并关闭「今天」的高亮。
 */
export async function downloadDashboardImage(kind: DashboardImageKind): Promise<void> {
  const target = document.querySelector<HTMLElement>(TARGETS[kind].selector)
  if (!target) throw new Error('找不到要下载的看板内容')
  const width = Math.max(target.scrollWidth, target.offsetWidth)
  const height = Math.max(target.scrollHeight, target.offsetHeight)
  if (!width || !height) throw new Error('看板内容尚未渲染完成')

  // 截图库静态打包：动态 import 的分片在部署后旧页面上会因 hash 变化
  // fetch 失败（Failed to fetch），导致图片生成不了。
  const blob = await toBlob(target, {
    width,
    height,
    backgroundColor: '#090d14',
    pixelRatio: Math.min(2, window.devicePixelRatio || 1),
    cacheBust: false,
    skipFonts: true,
    exclude: ['[data-export-ignore]'],
    // 面板内无外部图片/字体；跨域资源直接跳过，避免 fetch 失败拖垮导出。
    resources: {
      resolve: async (request) => {
        try {
          if (new URL(request.url, location.href).origin !== location.origin) return new Blob([])
        } catch { return new Blob([]) }
        return undefined
      }
    }
  })

  // 直接生成 Blob，避免 fetch 超长 data URL 在部分浏览器报 Failed to fetch；
  // cacheBust 关闭，避免截图库给资源加时间戳后跨域/鉴权 fetch 失败。
  if (!blob) throw new Error('图片生成失败，请重试')
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.download = `${TARGETS[kind].name}-${timestamp()}.png`
  link.href = url
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
