import { toBlob, type Options, type ResourceRequest } from 'html-to-image'
import {
  DASHBOARD_EXPORT_BLOCKS,
  defaultBlocksForKind,
  type DashboardExportBlock,
  type DashboardImageKind
} from './dashboard-export'

interface ExportPart {
  label: string
  selector: string
}

const BLOCK_MAP = new Map(DASHBOARD_EXPORT_BLOCKS.map((block) => [block.key, block]))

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

function resolveParts(kind: DashboardImageKind, blocks?: DashboardExportBlock[]): ExportPart[] {
  if (kind === 'all') return [{ label: '数据看板', selector: '.dashboard-export' }]
  const selected = blocks?.length ? blocks : defaultBlocksForKind(kind)
  return selected
    .map((key) => BLOCK_MAP.get(key))
    .filter((block): block is (typeof DASHBOARD_EXPORT_BLOCKS)[number] => Boolean(block))
    .map((block) => ({ label: block.label, selector: block.selector }))
}

const CAPTURE_OPTIONS: Options = {
  cacheBust: false,
  skipFonts: true,
  exclude: ['[data-export-ignore]'],
  // 面板内无外部图片/字体；跨域资源直接跳过，避免 fetch 失败拖垮导出。
  resources: {
    resolve: async (request: ResourceRequest) => {
      try {
        if (new URL(request.url, location.href).origin !== location.origin) return new Blob([])
      } catch {
        return new Blob([])
      }
    }
  }
}

function backgroundColor(): string {
  return getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#f3f5f2'
}

async function capture(node: HTMLElement, width: number, height: number): Promise<Blob | null> {
  return toBlob(node, {
    ...CAPTURE_OPTIONS,
    width,
    height,
    backgroundColor: backgroundColor(),
    pixelRatio: exportPixelRatio(width, height)
  })
}

/**
 * 把多个区块克隆到屏幕外的同一列里再整体截图，合并成一张高清 PNG。
 * 原始节点不动，宽度取所选区块中的最大值，窄区块会被拉到同宽保持对齐。
 */
function buildComposite(elements: HTMLElement[]): { node: HTMLElement; width: number; height: number } {
  const width = Math.max(...elements.map((element) => Math.max(element.scrollWidth, element.offsetWidth)))
  const wrapper = document.createElement('div')
  wrapper.style.cssText = [
    'position:fixed',
    'left:-100000px',
    'top:0',
    'z-index:-1',
    `width:${width}px`,
    `background:${backgroundColor()}`,
    'display:flex',
    'flex-direction:column',
    'gap:14px',
    'pointer-events:none'
  ].join(';')
  for (const element of elements) {
    const clone = element.cloneNode(true) as HTMLElement
    clone.style.width = '100%'
    clone.style.maxWidth = 'none'
    clone.style.margin = '0'
    clone.style.flex = 'none'
    wrapper.appendChild(clone)
  }
  document.body.appendChild(wrapper)
  const height = Math.max(wrapper.scrollHeight, wrapper.offsetHeight)
  return { node: wrapper, width, height }
}

/**
 * 把看板中的指定区域导出为 PNG：单个区块、自选多个区块合并，或整块看板（不含交易日志）。
 * 节点按当前 DOM 尺寸克隆渲染，容器滚动位置不会影响导出范围。
 * 调用前请先把范围、粒度、月份切到想要导出的状态，并关闭「今天」的高亮。
 * signal 被中止后不再触发下载，避免超时返回后仍弹出文件保存框。
 */
export async function downloadDashboardImage(
  kind: DashboardImageKind,
  signal?: AbortSignal,
  blocks?: DashboardExportBlock[]
): Promise<void> {
  if (signal?.aborted) throw new Error('导出已取消')
  const parts = resolveParts(kind, blocks)
  if (!parts.length) throw new Error('请至少选择一项要导出的内容')
  const resolved = parts
    .map((part) => ({ ...part, element: document.querySelector<HTMLElement>(part.selector) }))
    .filter((part): part is ExportPart & { element: HTMLElement } => Boolean(part.element))
  if (!resolved.length) throw new Error('找不到要下载的看板内容')
  const elements = resolved.map((part) => part.element)

  let blob: Blob | null
  if (elements.length === 1) {
    const element = elements[0]
    const width = Math.max(element.scrollWidth, element.offsetWidth)
    const height = Math.max(element.scrollHeight, element.offsetHeight)
    if (!width || !height) throw new Error('看板内容尚未渲染完成')
    blob = await capture(element, width, height)
  } else {
    const composite = buildComposite(elements)
    try {
      if (!composite.width || !composite.height) throw new Error('看板内容尚未渲染完成')
      blob = await capture(composite.node, composite.width, composite.height)
    } finally {
      composite.node.remove()
    }
  }

  if (signal?.aborted) throw new Error('导出已取消')
  // 直接生成 Blob，避免 fetch 超长 data URL 在部分浏览器报 Failed to fetch；
  // cacheBust 关闭，避免截图库给资源加时间戳后跨域/鉴权 fetch 失败。
  if (!blob) throw new Error('图片生成失败，请重试')
  const name = elements.length > 1 || kind === 'all' ? (kind === 'all' ? '数据看板' : '看板组合') : resolved[0].label
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.download = `${name}-${timestamp()}.png`
  link.href = url
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
