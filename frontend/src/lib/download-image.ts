import { toBlob } from 'html-to-image'

// 导出按最高 3 倍分辨率渲染，同时用像素总量/单边上限兜底，避免长图超出浏览器 canvas 限制。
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

export function timestampForFile(now = new Date()): string {
  const part = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}`
}

/**
 * 用 html-to-image 把指定 DOM 节点渲染成 PNG Blob。
 * 报告海报内部没有任何外链图片和交互按钮，因此渲染速度快且不会跨域卡死。
 */
export async function captureNodeToBlob(
  node: HTMLElement,
  width: number,
  height: number,
  backgroundColor: string,
  pixelRatio = exportPixelRatio(width, height)
): Promise<Blob> {
  const blob = await toBlob(node, {
    width,
    height,
    backgroundColor,
    pixelRatio,
    cacheBust: false,
    skipFonts: true,
    style: {
      margin: '0',
      transform: 'none'
    }
  })
  if (!blob) throw new Error('图片生成失败，请重试')
  return blob
}

/** 触发浏览器下载一个 Blob。 */
export function saveBlobAsFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.download = filename
  link.href = url
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 15_000)
}
