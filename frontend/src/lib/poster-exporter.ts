import { createApp, nextTick, type App } from 'vue'
import ExportPoster from '../components/ExportPoster.vue'
import { api } from '../services/api'
import {
  POSTER_THEMES,
  monthSpanBounds,
  resolveCalendarMonths,
  type PosterData,
  type PosterExportOptions,
  type PosterSeriesItem
} from './poster'
import { captureNodeToBlob, exportPixelRatio, saveBlobAsFile, timestampForFile } from './download-image'
import { waitForPaint } from './dashboard-export'
import type { EquityTrade } from './equity'
import { ALL_EXPORT_BLOCKS, type DashboardExportBlock, type DashboardImageKind } from './dashboard-export'
import { currencyRateSummaryLabel, type CurrencyOverviewResponse } from './currency'

export const POSTER_LOGICAL_WIDTH = 1200

export function normalizePosterBlocks(
  kind: DashboardImageKind,
  blocks?: DashboardExportBlock[]
): DashboardExportBlock[] {
  if (blocks && blocks.length) return ALL_EXPORT_BLOCKS.filter((key) => blocks.includes(key))
  if (kind === 'equity') return ['equity']
  if (kind === 'calendar') return ['calendar']
  return [...ALL_EXPORT_BLOCKS]
}

/** 私有看板导出数据：USD 走原统计接口；CNY 走汇率折算接口并按当前设置口径换算，不依赖当前页面 DOM。 */
export async function fetchPrivatePosterData(options: PosterExportOptions): Promise<PosterData> {
  const currency = options.currency || (options.currencySymbol === '¥' ? 'CNY' : 'USD')
  if (currency === 'CNY') {
    const res = await api.get<CurrencyOverviewResponse>('/currency/overview')
    const selectedMonths = new Set(resolveCalendarMonths(options))
    return {
      trades: (res.trades || [])
        .filter((t) => t.return_amount !== null && t.return_amount !== undefined)
        .map((t) => ({
          id: Number(t.id),
          symbol: String(t.symbol || ''),
          direction: String(t.direction || ''),
          lots: Number(t.lots || 0),
          entry_time: String(t.entry_time || ''),
          return_amount: Number(t.return_amount),
          result: t.result ?? null,
          timeframe: t.timeframe ?? null,
          trade_type: t.trade_type ?? null,
          market_cycle: t.market_cycle ?? null,
          patterns: t.patterns ?? null,
          exit_type: t.exit_type ?? null
        })),
      series: (res.daily_series || [])
        .filter((item) => selectedMonths.has(item.period.slice(0, 7)))
        .sort((a, b) => a.period.localeCompare(b.period)),
      rateLabel: currencyRateSummaryLabel(res.rate_info)
    }
  }

  const needCalendar = options.blocks.includes('calendar')
  const tradesReq = api.get<{ trades?: EquityTrade[] }>('/stats/equity')
  const spans = needCalendar ? monthSpanBounds(resolveCalendarMonths(options)) : []
  const seriesReqs = spans.map((span) =>
    api.get<{ series?: PosterSeriesItem[] }>(
      `/stats/series?granularity=day&from=${span.from}&to=${span.to}&limit=${span.limit}`
    )
  )

  const [tradesRes, ...seriesResults] = await Promise.all([tradesReq, ...seriesReqs])
  const seriesMap = new Map<string, PosterSeriesItem>()
  for (const res of seriesResults) {
    for (const item of res.series || []) seriesMap.set(item.period, item)
  }
  return {
    trades: (tradesRes.trades || []).filter((t) => t.return_amount !== null && t.return_amount !== undefined),
    series: [...seriesMap.values()].sort((a, b) => a.period.localeCompare(b.period))
  }
}

/** 公开分享看板：直接用页面已拿到的公开汇总数据，免登录、零额外请求。 */
export function buildPublicPosterData(
  payloadData:
    | {
        days?: PosterSeriesItem[]
        equity_trades?: EquityTrade[]
      }
    | undefined,
  options: PosterExportOptions
): PosterData {
  const selectedMonths = new Set(resolveCalendarMonths(options))
  return {
    trades: (payloadData?.equity_trades || [])
      .filter((t) => t.return_amount !== null && t.return_amount !== undefined)
      .map((t) => ({
        id: Number(t.id),
        symbol: String(t.symbol || ''),
        direction: String(t.direction || ''),
        lots: Number(t.lots || 0),
        entry_time: String(t.entry_time || ''),
        return_amount: t.return_amount,
        result: t.result ?? null,
        timeframe: t.timeframe ?? null,
        trade_type: t.trade_type ?? null,
        market_cycle: t.market_cycle ?? null,
        patterns: t.patterns ?? null,
        exit_type: t.exit_type ?? null
      })),
    series: (payloadData?.days || []).filter((item) => selectedMonths.has(item.period.slice(0, 7)))
  }
}

async function mountPosterOffscreen(options: PosterExportOptions, data: PosterData) {
  const host = document.createElement('div')
  host.className = 'poster-offscreen-host'
  host.setAttribute('data-poster-offscreen', '1')
  host.style.cssText = [
    'position:fixed',
    'left:-30000px',
    'top:0',
    `width:${POSTER_LOGICAL_WIDTH}px`,
    'z-index:-1',
    'pointer-events:none',
    'overflow:visible'
  ].join(';')
  document.body.appendChild(host)

  let app: App<Element> | null = null
  try {
    app = createApp(ExportPoster, { options, data })
    app.mount(host)
    await nextTick()
    await waitForPaint()
    await nextTick()
    const posterEl = host.querySelector<HTMLElement>('.export-poster')
    if (!posterEl) throw new Error('报告渲染未完成')
    const height = Math.max(posterEl.scrollHeight, posterEl.offsetHeight)
    if (!height) throw new Error('报告内容高度为空')
    return {
      posterEl,
      height,
      cleanup() {
        try {
          app?.unmount()
        } finally {
          host.remove()
        }
      }
    }
  } catch (error) {
    try {
      app?.unmount()
    } catch {
      /* ignore */
    }
    host.remove()
    throw error
  }
}

/** 渲染高清 PNG（pixelRatio 默认按长图自动降到 2~3 倍，最高 24MP）。 */
export async function renderPosterBlob(
  options: PosterExportOptions,
  data: PosterData,
  pixelRatio?: number
): Promise<Blob> {
  const mounted = await mountPosterOffscreen(options, data)
  try {
    const bg = POSTER_THEMES[options.theme].pageBg
    const ratio = pixelRatio ?? exportPixelRatio(POSTER_LOGICAL_WIDTH, mounted.height)
    return await captureNodeToBlob(mounted.posterEl, POSTER_LOGICAL_WIDTH, mounted.height, bg, ratio)
  } finally {
    mounted.cleanup()
  }
}

export function buildPosterFilename(options: PosterExportOptions): string {
  const blocks = options.blocks
  let base = '交易绩效报告'
  if (blocks.length === 1) {
    if (blocks[0] === 'equity') base = '收益曲线'
    else if (blocks[0] === 'calendar') {
      const months = resolveCalendarMonths(options)
      base =
        months.length > 1 ? `盈亏日历-${months[0]}等${months.length}个月` : `盈亏日历-${months[0] || options.month}`
    } else if (blocks[0] === 'overview') base = '指标概览'
    else if (blocks[0] === 'symbols') base = '品种统计'
    else base = '复盘洞察'
  }
  const isCny = options.currency === 'CNY' || (!options.currency && options.currencySymbol === '¥')
  return `${options.title.trim() || base}${isCny ? '-CNY' : ''}-${timestampForFile()}.png`
}

export async function downloadPosterPng(
  options: PosterExportOptions,
  data: PosterData
): Promise<{ blob: Blob; filename: string }> {
  const blob = await renderPosterBlob(options, data)
  const filename = buildPosterFilename(options)
  saveBlobAsFile(blob, filename)
  return { blob, filename }
}
