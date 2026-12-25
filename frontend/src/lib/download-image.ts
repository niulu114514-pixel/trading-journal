import { toBlob } from 'html-to-image'
import type { DashboardImageKind } from './dashboard-export'

const TARGETS: Record<DashboardImageKind, { selector: string; name: string }> = {
  equity: { selector: '.equity-panel', name: '收益曲线' },
  calendar: { selector: '.calendar-panel', name: '盈亏日历' },
  all: { selector: '.dashboard-export', name: '数据看板' }
}

function timestamp(): string {
  const now = new Date()
  const part = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}`
}

// 导出按 3 倍分辨率渲染，同时用像素总量/单边上限兜底，避免长图超出浏览器 canvas 限制。
const HD_PIXEL_RATIO = 3
const MAX_EXPORT_PIXELS = 24_000_000
const MAX_EXPORT_SIDE = 14_000

/** 计算导出倍率：优先 3x 高清，长图按 24MP / 单边 14000px 的上限自动降档。 */
export function exportPixelRatio(width: number, height: number): number {
  if (!width || !height) return HD_PIXEL_RATIO
  const byPixels = Math.sqrt(MAX_EXPORT_PIXELS / (width * height))
  const bySide = Math.min(MAX_EXPORT_SIDE / width, MAX_EXPORT_SIDE / height)
  const ratio = Math.min(HD_PIXEL_RATIO, byPixels, bySide)
  return Math.max(1, Math.floor(ratio * 4) / 4)
}

/**
 * 把看板中的指定区域导出为 PNG：收益曲线、盈亏日历，或整块看板（不含交易日志）。
 * 节点按当前 DOM 尺寸克隆渲染，容器滚动位置不会影响导出范围。
 * 调用前请先把范围、粒度、月份切到想要导出的状态，并关闭「今天」的高亮。
 * signal 被中止后不再触发下载，避免超时返回后仍弹出文件保存框。
 */
export async function downloadDashboardImage(kind: DashboardImageKind, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('导出已取消')
  const target = document.querySelector<HTMLElement>(TARGETS[kind].selector)
  if (!target) throw new Error('找不到要下载的看板内容')
  const width = Math.max(target.scrollWidth, target.offsetWidth)
  const height = Math.max(target.scrollHeight, target.offsetHeight)
  if (!width || !height) throw new Error('看板内容尚未渲染完成')

  const blob = await toBlob(target, {
    width,
    height,
    backgroundColor: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#f3f5f2',
    pixelRatio: exportPixelRatio(width, height),
    cacheBust: false,
    skipFonts: true,
    exclude: ['[data-export-ignore]'],
    // 面板内无外部图片/字体；跨域资源直接跳过，避免 fetch 失败拖垮导出。
    resources: {
      resolve: async (request) => {
        try {
          if (new URL(request.url, location.href).origin !== location.origin) return new Blob([])
        } catch {
          return new Blob([])
        }
        return undefined
      }
    }
  })

  if (signal?.aborted) throw new Error('导出已取消')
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
