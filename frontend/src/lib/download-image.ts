export type DashboardImageKind = 'equity' | 'calendar' | 'all'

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

function timestamp(): string {
  const now = new Date()
  const part = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}`
}

/**
 * 把看板中的指定区域导出为 PNG：收益曲线、盈亏日历，或整块看板（不含交易日志）。
 * 节点按当前 DOM 尺寸克隆渲染，容器滚动位置不会影响导出范围。
 */
export async function downloadDashboardImage(kind: DashboardImageKind): Promise<void> {
  const target = document.querySelector<HTMLElement>(TARGETS[kind].selector)
  if (!target) throw new Error('找不到要下载的看板内容')
  const width = Math.max(target.scrollWidth, target.offsetWidth)
  const height = Math.max(target.scrollHeight, target.offsetHeight)
  if (!width || !height) throw new Error('看板内容尚未渲染完成')

  // 导出时才加载截图库，避免让看板首屏承担约 300 KB 的额外脚本。
  const { toPng } = await import('html-to-image')
  const dataUrl = await toPng(target, {
    width,
    height,
    backgroundColor: '#090d14',
    pixelRatio: Math.min(2, window.devicePixelRatio || 1),
    cacheBust: true,
    skipFonts: true,
    exclude: ['[data-export-ignore]']
  })

  const link = document.createElement('a')
  link.download = `${TARGETS[kind].name}-${timestamp()}.png`
  link.href = dataUrl
  document.body.appendChild(link)
  link.click()
  link.remove()
}
