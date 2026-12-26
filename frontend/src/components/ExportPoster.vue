<script setup lang="ts">
import { computed } from 'vue'
import { formatAxis, formatSigned, indexTicks, timeTicks } from '../lib/equity'
import { computeTradeInsights } from '../lib/insights'
import {
  GRANULARITY_LABELS,
  POSTER_THEMES,
  RANGE_LABELS,
  buildSmoothPath,
  calendarCellPalette,
  computeCalendarSummary,
  computeEquitySummary,
  computeSymbolRows,
  defaultPosterTitle,
  formatYTick,
  legendSwatches,
  posterYScale,
  type PosterData,
  type PosterExportOptions
} from '../lib/poster'
import { ALL_EXPORT_BLOCKS, monthLabel, type DashboardExportBlock } from '../lib/dashboard-export'

const props = defineProps<{
  options: PosterExportOptions
  data: PosterData
}>()

const t = computed(() => POSTER_THEMES[props.options.theme])
const rootStyle = computed(() => ({
  background: t.value.pageBg,
  color: t.value.text,
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
}))

const selectedBlocks = computed<DashboardExportBlock[]>(() =>
  ALL_EXPORT_BLOCKS.filter((key) => props.options.blocks.includes(key))
)

const summary = computed(() => computeEquitySummary(props.data.trades, props.options.range, props.options.granularity))
const insights = computed(() => computeTradeInsights(summary.value.scopedTrades))

const monthTitle = computed(() => monthLabel(props.options.month))
const heroTitle = computed(
  () => props.options.title.trim() || defaultPosterTitle(props.options.kind, props.options.blocks, monthTitle.value)
)
const monthSeries = computed(() => props.data.series.filter((item) => item.period.startsWith(props.options.month)))
const monthSummary = computed(() => computeCalendarSummary(monthSeries.value))

const heroScopeLabel = computed(() =>
  selectedBlocks.value.includes('calendar') && !selectedBlocks.value.includes('equity') ? '本月净盈亏' : '区间净盈亏'
)
const heroAmount = computed(() =>
  selectedBlocks.value.includes('calendar') && !selectedBlocks.value.includes('equity')
    ? monthSummary.value.net
    : summary.value.net
)

const capitalRate = computed(() => {
  const cap = Number(props.options.capital || 0)
  if (!Number.isFinite(cap) || cap <= 0) return null
  const base =
    selectedBlocks.value.includes('calendar') && !selectedBlocks.value.includes('equity')
      ? monthSummary.value.net
      : summary.value.net
  return (base / cap) * 100
})
const isCalendarOnly = computed(
  () => selectedBlocks.value.includes('calendar') && !selectedBlocks.value.includes('equity')
)
const isWinOnlyHero = computed(() => !isCalendarOnly.value && props.options.hideAmounts && capitalRate.value === null)
const heroKicker = computed(() => {
  if (isWinOnlyHero.value) return isCalendarOnly.value ? '本月胜率（金额已隐藏）' : '区间胜率（金额已隐藏）'
  if (props.options.hideAmounts && capitalRate.value !== null) {
    return `${isCalendarOnly.value ? '本月' : '区间'}收益率（金额已隐藏）`
  }
  return heroScopeLabel.value
})
const heroBigText = computed(() => {
  if (isWinOnlyHero.value) {
    const rate = isCalendarOnly.value ? monthSummary.value.dayWinRate : summary.value.winRate
    return `${rate.toFixed(1)}%`
  }
  if (props.options.hideAmounts && capitalRate.value !== null) return signedPercent(capitalRate.value, 2)
  return moneyText(heroAmount.value)
})
const heroBigColor = computed(() => {
  if (isWinOnlyHero.value) return t.value.text
  if (props.options.hideAmounts && capitalRate.value !== null) return toneColor(capitalRate.value)
  return toneColor(heroAmount.value)
})
const heroSubText = computed(() => {
  if (isWinOnlyHero.value)
    return `${summary.value.count} 笔交易 · 胜 ${summary.value.wins} / 负 ${summary.value.losses}`
  if (isCalendarOnly.value) return `${monthSummary.value.totalTrades} 笔 · 交易 ${monthSummary.value.tradedDays} 天`
  return `${summary.value.count} 笔 · 胜率 ${summary.value.winRate.toFixed(1)}%`
})

function moneyText(value: number | null | undefined, digits = 2): string {
  if (props.options.hideAmounts) return '—'
  const n = Number(value || 0)
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  return `${n >= 0 ? '+' : '-'}${abs}`
}
function plainMoney(value: number | null | undefined, digits = 2): string {
  if (props.options.hideAmounts) return '—'
  const n = Number(value || 0)
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function signedPercent(value: number | null | undefined, digits = 1): string {
  const n = Number(value || 0)
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`
}
function pctLabel(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : signedPercent(value, 2)
}
function ratioText(value: number | null): string {
  if (value === null) return '—'
  return value === Infinity ? '∞' : value.toFixed(2)
}
function shortDate(key: string | null | undefined): string {
  return key ? key.slice(5) : '—'
}
function fullDate(key: string): string {
  return key.slice(5)
}
function weekdayLabel(key: string) {
  const [y, m, d] = key.split('-').map(Number)
  return '周' + ['一', '二', '三', '四', '五', '六', '日'][(new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7]
}
function toneColor(value: number | null | undefined): string {
  const n = Number(value || 0)
  return n > 0 ? t.value.profitText : n < 0 ? t.value.lossText : t.value.text2
}
function toneBarColor(value: number | null | undefined): string {
  return Number(value || 0) >= 0 ? t.value.profit : t.value.loss
}
const todayKey = (() => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
})()
const generatedAt = (() => {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date())
  return parts.replace(/\//g, '-')
})()

// ---------- 收益曲线 SVG 几何 ----------
let posterMountSeq = 0
const gradId = `poster-eq-${++posterMountSeq}`
const CHART_W = 1054
const CHART_H = 430
const DAY_MS = 86400000

const chart = computed(() => {
  const points = summary.value.points
  const lineColor = summary.value.net >= 0 ? t.value.profit : t.value.loss
  const W = CHART_W
  const H = CHART_H
  const padL = props.options.hideAmounts ? 24 : 80
  const padR = props.options.hideAmounts ? 24 : 108
  const padT = 34
  const padB = 38
  const plotW = W - padL - padR
  const mainBottom = H - padB
  const mainTop = padT + 6
  const bottom = mainBottom - 4
  const count = points.length

  const yValues = points.map((p) => p.value)
  const scale = posterYScale(yValues, 5)
  const y = (value: number) => bottom - ((value - scale.min) / (scale.max - scale.min || 1)) * (bottom - mainTop)

  let xs: number[] = []
  let xTicks: Array<{ x: number; label: string }> = []
  if (count) {
    if (props.options.granularity === 'trade') {
      const at = (i: number) => padL + (count > 1 ? i / (count - 1) : 0.5) * plotW
      xs = points.map((_, i) => at(i))
      xTicks = indexTicks(count, plotW).map((tick) => ({ x: at(tick.index - 1), label: tick.label }))
    } else {
      const from = Math.floor(points[0].time / DAY_MS) * DAY_MS
      const to = Math.floor(points[count - 1].time / DAY_MS) * DAY_MS + DAY_MS
      const span = Math.max(1, to - from)
      xs = points.map((p) => padL + ((p.time - from) / span) * plotW)
      xTicks = timeTicks(from, to, plotW).map((tick) => ({
        x: padL + ((tick.time - from) / span) * plotW,
        label: tick.label
      }))
    }
  }

  const coords = points.map((p, i) => [xs[i], y(p.value)] as [number, number])
  const linePath = buildSmoothPath(coords)
  const zeroY = y(0)
  const areaPath =
    coords.length > 1
      ? `${linePath}L${xs[count - 1].toFixed(1)},${zeroY.toFixed(1)}L${xs[0].toFixed(1)},${zeroY.toFixed(1)}Z`
      : ''

  const yTicks = scale.ticks.map((value) => ({ value, y: y(value), label: formatYTick(value) }))

  // 最大回撤区间底纹
  let ddBand: { x: number; width: number } | null = null
  const dd = summary.value.drawdown
  if (count > 1 && dd.maxAmount > 0 && dd.peakDate && dd.troughDate) {
    const peakIdx = points.findIndex((p) => p.date >= dd.peakDate!)
    const troughIdx = points.findIndex((p) => p.date >= dd.troughDate!)
    if (peakIdx >= 0 && troughIdx >= peakIdx) {
      const x1 = xs[peakIdx]
      const x2 = xs[troughIdx]
      ddBand = { x: x1, width: Math.max(4, x2 - x1) }
    }
  }

  // 最高 / 最低标注（避开终点轴标签）
  let highMark: { x: number; y: number; label: string; above: boolean } | null = null
  let lowMark: { x: number; y: number; label: string; above: boolean } | null = null
  if (count > 2) {
    let hiIdx = 0
    let loIdx = 0
    points.forEach((p, i) => {
      if (p.value > points[hiIdx].value) hiIdx = i
      if (p.value < points[loIdx].value) loIdx = i
    })
    const rightGuard = padL + plotW - 50
    if (hiIdx !== count - 1 && xs[hiIdx] < rightGuard) {
      highMark = {
        x: xs[hiIdx],
        y: y(points[hiIdx].value),
        label: formatSigned(points[hiIdx].value),
        above: true
      }
    }
    if (loIdx !== 0 && loIdx !== count - 1 && points[loIdx].value < 0 && xs[loIdx] < rightGuard) {
      if (!highMark || Math.abs(xs[loIdx] - highMark.x) > 110) {
        lowMark = { x: xs[loIdx], y: y(points[loIdx].value), label: formatSigned(points[loIdx].value), above: false }
      }
    }
  }

  const lastX = count ? xs[count - 1] : 0
  const lastY = count ? y(points[count - 1].value) : 0
  const endLabel = count ? (props.options.hideAmounts ? '隐藏' : formatSigned(summary.value.net)) : ''
  const pillW = props.options.hideAmounts ? 60 : Math.max(76, endLabel.length * 8 + 20)
  const pillH = 28
  const pillX = padL + plotW + 8
  const pillY = Math.max(mainTop - 4, Math.min(bottom - pillH + 4, lastY - pillH / 2))

  return {
    W,
    H,
    padL,
    plotW,
    mainTop,
    mainBottom,
    zeroY,
    xs,
    yTicks,
    xTicks,
    lineColor,
    linePath,
    areaPath,
    ddBand,
    highMark,
    lowMark,
    lastX,
    lastY,
    hasPoints: count > 0,
    endLabel,
    pillW,
    pillH,
    pillX,
    pillY
  }
})

// ---------- 日历 ----------
const weekdays = ['一', '二', '三', '四', '五', '六', '日']
const legendColors = computed(() => legendSwatches(props.options.theme))

const calendarCells = computed(() => {
  const [year, month] = props.options.month.split('-').map(Number)
  const first = new Date(Date.UTC(year, month - 1, 1))
  const offset = (first.getUTCDay() + 6) % 7
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const cellCount = Math.ceil((offset + daysInMonth) / 7) * 7
  const items = new Map(monthSeries.value.map((item) => [item.period, item]))
  const maxAbs = monthSummary.value.maxAbs
  return Array.from({ length: cellCount }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1, index - offset + 1))
    const key = date.toISOString().slice(0, 10)
    const item = items.get(key)
    const inMonth = date.getUTCMonth() === month - 1
    const amount = item ? Number(item.total_return || 0) : null
    return {
      key,
      day: date.getUTCDate(),
      inMonth,
      isToday: props.options.markToday && key === todayKey,
      item,
      amount,
      colors: calendarCellPalette(inMonth ? amount : null, maxAbs, props.options.theme)
    }
  })
})

// ---------- 洞察卡片辅助 ----------
const directionItems = computed(() => insights.value.directions)
const maxDirectionAbs = computed(() => Math.max(1, ...directionItems.value.map((i) => Math.abs(i.total_return))))
const weekdayItems = computed(() => insights.value.weekdays.filter((i) => i.trades > 0))
const sessionItems = computed(() => insights.value.sessions.filter((i) => i.trades > 0))
const maxGroupAbs = computed(() =>
  Math.max(1, ...[...weekdayItems.value, ...sessionItems.value].map((i) => Math.abs(i.total_return)))
)
const histogramBins = computed(() => insights.value.histogram.filter((b) => b.count > 0))
const maxHistCount = computed(() => Math.max(1, ...histogramBins.value.map((b) => b.count)))
const monthlyItems = computed(() => insights.value.monthly.slice(-8))
const maxMonthlyAbs = computed(() => Math.max(1, ...monthlyItems.value.map((m) => Math.abs(m.total_return))))
const symbolRows = computed(() => computeSymbolRows(summary.value.scopedTrades, 8))
const symbolTotalCount = computed(() => computeSymbolRows(summary.value.scopedTrades, 1000).length)
const maxSymbolAbs = computed(() => Math.max(1, ...symbolRows.value.map((s) => Math.abs(s.total_return))))

const equityStatCards = computed(() => {
  if (props.options.hideAmounts) {
    return [
      {
        label: capitalRate.value !== null ? '区间收益率' : '区间胜率',
        value: capitalRate.value !== null ? pctLabel(capitalRate.value) : `${summary.value.winRate.toFixed(1)}%`,
        color: capitalRate.value !== null ? toneColor(capitalRate.value) : t.value.text,
        sub: '具体金额已隐藏'
      },
      {
        label: '最长回撤期',
        value: summary.value.underwaterText,
        color: t.value.text,
        sub: summary.value.drawdown.longestStartDate
          ? `${shortDate(summary.value.drawdown.longestStartDate)} 起 · ${summary.value.drawdown.longestRecovered ? '已收复' : '尚未收复'}`
          : '区间内未出现回撤'
      },
      {
        label: '交易笔数 / 手数',
        value: `${summary.value.count} 笔`,
        color: t.value.text,
        sub: `总手数 ${summary.value.totalLots.toFixed(2)}`
      },
      {
        label: '盈亏比 / 利润因子',
        value: `${ratioText(summary.value.payoff)} · ${ratioText(summary.value.profitFactor)}`,
        color: t.value.text,
        sub: `胜率 ${summary.value.winRate.toFixed(1)}% · 胜 ${summary.value.wins} / 负 ${summary.value.losses}`
      }
    ]
  }
  return [
    {
      label: '区间净盈亏',
      value: moneyText(summary.value.net),
      color: toneColor(summary.value.net),
      sub: `${summary.value.count} 笔 · 胜 ${summary.value.wins} / 负 ${summary.value.losses}`
    },
    {
      label: '最大回撤',
      value: summary.value.drawdown.maxAmount > 0 ? moneyText(-summary.value.drawdown.maxAmount) : '0.00',
      color: summary.value.drawdown.maxAmount > 0 ? t.value.lossText : t.value.text,
      sub:
        summary.value.drawdown.maxAmount > 0
          ? `${shortDate(summary.value.drawdown.peakDate)} → ${shortDate(summary.value.drawdown.troughDate)}`
          : '区间内未出现回撤'
    },
    {
      label: '最长回撤期',
      value: summary.value.underwaterText,
      color: t.value.text,
      sub: summary.value.drawdown.longestStartDate
        ? `${shortDate(summary.value.drawdown.longestStartDate)} 起 · ${summary.value.drawdown.longestRecovered ? '已收复' : '尚未收复'}`
        : '净值平稳上行'
    },
    {
      label: '区间胜率 / 盈亏比',
      value: `${summary.value.winRate.toFixed(1)}% · ${ratioText(summary.value.payoff)}`,
      color: t.value.text,
      sub:
        capitalRate.value !== null
          ? `本金收益率 ${signedPercent(capitalRate.value, 2)}`
          : `单笔期望 ${moneyText(summary.value.expectancy)}`
    }
  ]
})

const overviewKpis = computed(() => {
  if (props.options.hideAmounts) {
    return [
      {
        label: '区间胜率',
        value: `${summary.value.winRate.toFixed(1)}%`,
        sub: `胜 ${summary.value.wins} / 败 ${summary.value.losses}`,
        color: t.value.text
      },
      {
        label: '交易笔数',
        value: String(summary.value.count),
        sub: `总手数 ${summary.value.totalLots.toFixed(2)}`,
        color: t.value.text
      },
      {
        label: '利润因子',
        value: ratioText(summary.value.profitFactor),
        sub: '总盈利 ÷ 总亏损',
        color: t.value.text
      },
      {
        label: '盈亏比',
        value: ratioText(summary.value.payoff),
        sub: '平均盈利 ÷ 平均亏损',
        color: t.value.text
      },
      {
        label: '最大连胜',
        value: insights.value.streaks.maxWin ? `${insights.value.streaks.maxWin} 笔` : '—',
        sub: '连续盈利笔数',
        color: t.value.profitText
      },
      {
        label: '最大连亏',
        value: insights.value.streaks.maxLoss ? `${insights.value.streaks.maxLoss} 笔` : '—',
        sub: '连续亏损笔数',
        color: t.value.lossText
      }
    ]
  }
  return [
    {
      label: '区间净盈亏',
      value: moneyText(summary.value.net),
      sub: `${summary.value.count} 笔交易`,
      color: toneColor(summary.value.net)
    },
    {
      label: '胜率',
      value: `${summary.value.winRate.toFixed(1)}%`,
      sub: `胜 ${summary.value.wins} / 败 ${summary.value.losses}`,
      color: t.value.text
    },
    {
      label: '利润因子',
      value: ratioText(summary.value.profitFactor),
      sub: '总盈利 ÷ 总亏损',
      color: t.value.text
    },
    {
      label: '盈亏比',
      value: ratioText(summary.value.payoff),
      sub: '平均盈利 ÷ 平均亏损',
      color: t.value.text
    },
    {
      label: '单笔期望',
      value: moneyText(summary.value.expectancy),
      sub: '平均每笔结果',
      color: toneColor(summary.value.expectancy)
    },
    {
      label: '总手数',
      value: summary.value.totalLots.toFixed(2),
      sub: `${RANGE_LABELS[props.options.range]}`,
      color: t.value.text
    }
  ]
})

const monthSummaryTiles = computed(() => {
  if (props.options.hideAmounts) {
    return [
      capitalRate.value !== null
        ? {
            label: '本月收益率',
            value: pctLabel(capitalRate.value),
            sub: '金额已隐藏',
            color: toneColor(capitalRate.value)
          }
        : {
            label: '盈利日占比',
            value: `${monthSummary.value.dayWinRate.toFixed(1)}%`,
            sub: '金额已隐藏',
            color: t.value.text
          },
      {
        label: '交易天数',
        value: `${monthSummary.value.tradedDays} 天`,
        sub: `共 ${monthSummary.value.totalTrades} 笔`,
        color: t.value.text
      },
      {
        label: '盈利天数',
        value: `${monthSummary.value.winDays} 天`,
        sub: '净收益为正',
        color: t.value.profitText
      },
      {
        label: '亏损天数',
        value: `${monthSummary.value.lossDays} 天`,
        sub: '净收益为负',
        color: t.value.lossText
      },
      {
        label: '胜率（按笔）',
        value: `${monthSummary.value.totalTrades ? ((monthSummary.value.wins / monthSummary.value.totalTrades) * 100).toFixed(1) : '0.0'}%`,
        sub: `胜 ${monthSummary.value.wins} / 负 ${monthSummary.value.losses}`,
        color: t.value.text
      }
    ]
  }
  return [
    {
      label: '本月净盈亏',
      value: moneyText(monthSummary.value.net),
      sub: capitalRate.value !== null ? pctLabel(capitalRate.value) : `共 ${monthSummary.value.totalTrades} 笔`,
      color: toneColor(monthSummary.value.net),
      rateBadge: capitalRate.value !== null
    },
    {
      label: '交易天数',
      value: `${monthSummary.value.tradedDays} 天`,
      sub: `日均 ${moneyText(monthSummary.value.avgDaily)}`,
      color: t.value.text
    },
    {
      label: '盈 / 亏天数',
      value: `${monthSummary.value.winDays} 盈 / ${monthSummary.value.lossDays} 亏`,
      sub: `盈利日占比 ${monthSummary.value.dayWinRate.toFixed(0)}%`,
      color: t.value.text
    },
    {
      label: '最佳交易日',
      value:
        monthSummary.value.bestDay && monthSummary.value.bestDay.value > 0
          ? moneyText(monthSummary.value.bestDay.value)
          : '—',
      sub:
        monthSummary.value.bestDay && monthSummary.value.bestDay.value > 0
          ? `${fullDate(monthSummary.value.bestDay.date)} ${weekdayLabel(monthSummary.value.bestDay.date)}`
          : '本月暂无盈利日',
      color: t.value.profitText
    },
    {
      label: '最差交易日',
      value:
        monthSummary.value.worstDay && monthSummary.value.worstDay.value < 0
          ? moneyText(monthSummary.value.worstDay.value)
          : '—',
      sub:
        monthSummary.value.worstDay && monthSummary.value.worstDay.value < 0
          ? `${fullDate(monthSummary.value.worstDay.date)} ${weekdayLabel(monthSummary.value.worstDay.date)}`
          : '本月无亏损日',
      color: t.value.lossText
    }
  ]
})
</script>

<template>
  <div class="export-poster" :style="rootStyle">
    <!-- 报告头版 -->
    <header class="poster-hero" :style="{ background: t.cardBg, borderColor: t.border }">
      <div class="poster-hero-top">
        <div class="poster-hero-left">
          <div class="poster-eyebrow" :style="{ color: t.accent }">TRADING JOURNAL · 交易复盘报告</div>
          <h1 class="poster-title" :style="{ color: t.text }">{{ heroTitle }}</h1>
          <div class="poster-chips">
            <span
              v-if="selectedBlocks.includes('equity') || selectedBlocks.includes('overview')"
              class="poster-chip"
              :style="{ background: t.softBg, borderColor: t.borderSoft, color: t.text2 }"
            >
              {{ RANGE_LABELS[options.range] }} · {{ GRANULARITY_LABELS[options.granularity] }}
            </span>
            <span
              v-if="selectedBlocks.includes('calendar')"
              class="poster-chip"
              :style="{ background: t.softBg, borderColor: t.borderSoft, color: t.text2 }"
            >
              日历：{{ monthTitle }}
            </span>
            <span
              v-if="options.hideAmounts"
              class="poster-chip"
              :style="{ background: t.accentSoft, borderColor: t.accentSoft, color: t.accent }"
            >
              已隐藏具体金额
            </span>
            <span class="poster-chip" :style="{ background: t.softBg, borderColor: t.borderSoft, color: t.muted }">
              生成于 {{ generatedAt }}（北京时间）
            </span>
          </div>
        </div>
        <div class="poster-hero-right">
          <div class="poster-hero-kicker" :style="{ color: t.muted }">{{ heroKicker }}</div>
          <div class="poster-hero-num" :style="{ color: heroBigColor }">{{ heroBigText }}</div>
          <div class="poster-hero-badges">
            <span
              v-if="capitalRate !== null && !options.hideAmounts"
              class="poster-rate-badge"
              :style="{ background: t.accentSoft, color: t.accent }"
            >
              收益率 {{ signedPercent(capitalRate, 2) }}
            </span>
            <span class="poster-hero-sub" :style="{ color: t.text2 }">{{ heroSubText }}</span>
          </div>
        </div>
      </div>
    </header>

    <!-- 指标概览 -->
    <section v-if="selectedBlocks.includes('overview')" class="poster-kpi-grid">
      <div
        v-for="kpi in overviewKpis"
        :key="kpi.label"
        class="poster-kpi"
        :style="{ background: t.cardBg, borderColor: t.border }"
      >
        <span class="poster-kpi-label" :style="{ color: t.muted }">{{ kpi.label }}</span>
        <strong class="poster-mono poster-kpi-value" :style="{ color: kpi.color }">{{ kpi.value }}</strong>
        <small class="poster-kpi-sub" :style="{ color: t.muted }">{{ kpi.sub }}</small>
      </div>
    </section>

    <!-- 收益曲线 -->
    <section
      v-if="selectedBlocks.includes('equity')"
      class="poster-card"
      :style="{ background: t.cardBg, borderColor: t.border }"
    >
      <div class="poster-card-head">
        <div>
          <h3 :style="{ color: t.text }">收益曲线</h3>
          <p :style="{ color: t.muted }">
            {{ RANGE_LABELS[options.range] }} · {{ GRANULARITY_LABELS[options.granularity] }} ·
            {{ shortDate(summary.firstDate) }} 至 {{ shortDate(summary.lastDate) }}
          </p>
        </div>
        <div class="poster-legend">
          <span :style="{ color: t.text2 }"><i :style="{ background: chart.lineColor }"></i>累计盈亏</span>
          <span v-if="chart.ddBand" :style="{ color: t.text2 }">
            <i :style="{ background: t.lossSoft, border: `1px solid ${t.loss}` }"></i>最大回撤区间
          </span>
        </div>
      </div>

      <div v-if="chart.hasPoints" class="poster-eq-stats">
        <div v-for="card in equityStatCards" :key="card.label" class="poster-eq-stat" :style="{ background: t.softBg }">
          <span :style="{ color: t.muted }">{{ card.label }}</span>
          <strong class="poster-mono" :style="{ color: card.color }">{{ card.value }}</strong>
          <small :style="{ color: t.muted }">{{ card.sub }}</small>
        </div>
      </div>

      <div v-if="chart.hasPoints" class="poster-chart-box">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          :width="chart.W"
          :height="chart.H"
          :viewBox="`0 0 ${chart.W} ${chart.H}`"
          style="display: block; width: 100%; height: 430px"
        >
          <defs>
            <linearGradient :id="gradId" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" :stop-color="chart.lineColor" stop-opacity="0.24" />
              <stop offset="100%" :stop-color="chart.lineColor" stop-opacity="0.015" />
            </linearGradient>
          </defs>

          <g>
            <line
              v-for="tick in chart.yTicks"
              :key="`g-${tick.value}`"
              :x1="chart.padL"
              :x2="chart.padL + chart.plotW"
              :y1="tick.y"
              :y2="tick.y"
              :stroke="tick.value === 0 ? t.zeroLine : t.grid"
              :stroke-width="tick.value === 0 ? 1.4 : 1"
              :stroke-dasharray="tick.value === 0 ? '5 5' : undefined"
            />
            <line
              v-for="(tick, i) in chart.xTicks"
              :key="`vg-${i}`"
              :x1="tick.x"
              :x2="tick.x"
              :y1="chart.mainTop"
              :y2="chart.mainBottom"
              :stroke="t.grid"
              stroke-width="1"
            />
            <text
              v-for="tick in chart.yTicks"
              :key="`yl-${tick.value}`"
              :x="chart.padL - 12"
              :y="tick.y + 4"
              text-anchor="end"
              :fill="t.muted"
              font-size="12"
              font-family="ui-monospace, Menlo, Consolas, monospace"
            >
              {{ options.hideAmounts ? '' : tick.label }}
            </text>
            <text
              v-for="(tick, i) in chart.xTicks"
              :key="`xl-${i}`"
              :x="tick.x"
              :y="chart.H - 12"
              text-anchor="middle"
              :fill="t.muted"
              font-size="12"
              font-family="ui-monospace, Menlo, Consolas, monospace"
            >
              {{ tick.label }}
            </text>
          </g>

          <!-- 最大回撤底纹 -->
          <g v-if="chart.ddBand">
            <rect
              :x="chart.ddBand.x"
              :y="chart.mainTop"
              :width="chart.ddBand.width"
              :height="chart.mainBottom - chart.mainTop"
              :fill="t.loss"
              fill-opacity="0.08"
            />
            <text
              v-if="chart.ddBand.width > 90"
              :x="chart.ddBand.x + chart.ddBand.width / 2"
              :y="chart.mainTop + 16"
              text-anchor="middle"
              :fill="t.loss"
              font-size="11"
            >
              最大回撤区间
            </text>
          </g>

          <path :d="chart.areaPath" :fill="`url(#${gradId})`" />
          <path
            :d="chart.linePath"
            fill="none"
            :stroke="chart.lineColor"
            stroke-width="3.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />

          <!-- 高低点标注 -->
          <g v-if="chart.highMark">
            <circle
              :cx="chart.highMark.x"
              :cy="chart.highMark.y"
              r="4.5"
              :fill="t.cardBg"
              :stroke="t.profit"
              stroke-width="2.5"
            />
            <text
              :x="chart.highMark.x"
              :y="chart.highMark.y - 12"
              text-anchor="middle"
              :fill="t.profitText"
              font-size="11.5"
              font-weight="600"
              font-family="ui-monospace, Menlo, Consolas, monospace"
            >
              {{ options.hideAmounts ? '高点' : chart.highMark.label }}
            </text>
          </g>
          <g v-if="chart.lowMark">
            <circle
              :cx="chart.lowMark.x"
              :cy="chart.lowMark.y"
              r="4.5"
              :fill="t.cardBg"
              :stroke="t.loss"
              stroke-width="2.5"
            />
            <text
              :x="chart.lowMark.x"
              :y="chart.lowMark.y + 22"
              text-anchor="middle"
              :fill="t.lossText"
              font-size="11.5"
              font-weight="600"
              font-family="ui-monospace, Menlo, Consolas, monospace"
            >
              {{ options.hideAmounts ? '低点' : chart.lowMark.label }}
            </text>
          </g>

          <!-- 终点与右侧价格标签 -->
          <line
            :x1="chart.lastX"
            :x2="chart.padL + chart.plotW + 8"
            :y1="chart.lastY"
            :y2="chart.lastY"
            :stroke="chart.lineColor"
            stroke-width="1.4"
            stroke-dasharray="3 3"
            stroke-opacity="0.7"
          />
          <circle :cx="chart.lastX" :cy="chart.lastY" r="11" :fill="chart.lineColor" fill-opacity="0.15" />
          <circle
            :cx="chart.lastX"
            :cy="chart.lastY"
            r="5"
            :fill="chart.lineColor"
            :stroke="t.cardBg"
            stroke-width="2"
          />
          <g v-if="!options.hideAmounts">
            <rect
              :x="chart.pillX"
              :y="chart.pillY"
              :width="chart.pillW"
              :height="chart.pillH"
              rx="7"
              :fill="chart.lineColor"
            />
            <text
              :x="chart.pillX + chart.pillW / 2"
              :y="chart.pillY + 18.5"
              text-anchor="middle"
              fill="#ffffff"
              font-size="12.5"
              font-weight="700"
              font-family="ui-monospace, Menlo, Consolas, monospace"
            >
              {{ chart.endLabel }}
            </text>
          </g>
        </svg>
      </div>
      <div v-else class="poster-empty" :style="{ color: t.muted }">所选时间范围内没有已出结果的交易</div>

      <div class="poster-card-foot" :style="{ color: t.muted, borderColor: t.borderSoft }">
        <span>曲线从 0 起按开仓时间累计，未平仓或缺盈亏交易不计入</span>
        <span v-if="!options.hideAmounts">
          最佳单笔 {{ moneyText(summary.bestTrade) }} · 最差单笔 {{ moneyText(summary.worstTrade) }}
        </span>
        <span v-else>金额已隐藏 · 仅展示走势相对变化</span>
      </div>
    </section>

    <!-- 盈亏日历 -->
    <section
      v-if="selectedBlocks.includes('calendar')"
      class="poster-card"
      :style="{ background: t.cardBg, borderColor: t.border }"
    >
      <div class="poster-card-head">
        <div>
          <h3 :style="{ color: t.text }">{{ monthTitle }} · 盈亏日历</h3>
          <p :style="{ color: t.muted }">按开仓日期汇总（北京时间），色阶越深代表当日盈亏幅度越大</p>
        </div>
        <div class="poster-scale-legend">
          <span :style="{ color: t.muted }">亏</span>
          <i
            v-for="(color, index) in legendColors"
            :key="index"
            :style="{ background: color, borderColor: t.border }"
          ></i>
          <span :style="{ color: t.muted }">盈</span>
        </div>
      </div>

      <div class="poster-month-summary" :style="{ background: t.softBg }">
        <div v-for="tile in monthSummaryTiles" :key="tile.label">
          <span :style="{ color: t.muted }">{{ tile.label }}</span>
          <strong class="poster-mono" :style="{ color: tile.color }">{{ tile.value }}</strong>
          <small :style="{ color: (tile as any).rateBadge ? t.accent : t.muted }">
            {{ (tile as any).rateBadge ? `收益率 ${tile.sub}` : tile.sub }}
          </small>
        </div>
      </div>

      <div class="poster-weekdays">
        <span v-for="(w, index) in weekdays" :key="w" :style="{ color: index >= 5 ? t.accent : t.muted }"
          >周{{ w }}</span
        >
      </div>
      <div class="poster-cal-grid">
        <div
          v-for="cell in calendarCells"
          :key="cell.key"
          class="poster-cal-cell"
          :style="{
            background: cell.inMonth ? cell.colors.bg : 'transparent',
            borderColor: cell.inMonth ? cell.colors.border : 'transparent'
          }"
        >
          <template v-if="cell.inMonth">
            <div class="poster-cal-top">
              <span class="poster-mono" :style="{ color: cell.colors.day }">{{ cell.day }}</span>
              <b v-if="cell.isToday" class="poster-today-pill" :style="{ color: cell.colors.day }">今天</b>
            </div>
            <template v-if="cell.item">
              <strong class="poster-cal-value poster-mono" :style="{ color: cell.colors.value }">
                {{ options.hideAmounts ? (Number(cell.amount) >= 0 ? '盈利' : '亏损') : moneyText(cell.amount) }}
              </strong>
              <span class="poster-cal-trades" :style="{ color: cell.colors.sub }">{{ cell.item.trades }} 笔</span>
            </template>
            <span v-else class="poster-cal-none" :style="{ color: t.muted }">—</span>
          </template>
          <span v-else class="poster-mono poster-cal-out" :style="{ color: t.outCellText }">{{ cell.day }}</span>
        </div>
      </div>

      <div class="poster-card-foot" :style="{ color: t.muted, borderColor: t.borderSoft }">
        <span
          >盈利日 {{ monthSummary.winDays }} 天 · 亏损日 {{ monthSummary.lossDays }} 天 · 交易日胜率
          {{ monthSummary.dayWinRate.toFixed(1) }}%</span
        >
        <span>{{
          options.hideAmounts
            ? '金额已隐藏，色阶仅反映当日相对盈亏大小'
            : `单日最大盈亏幅度参考：${plainMoney(monthSummary.maxAbs)}`
        }}</span>
      </div>
    </section>

    <!-- 品种统计 -->
    <section
      v-if="selectedBlocks.includes('symbols')"
      class="poster-card"
      :style="{ background: t.cardBg, borderColor: t.border }"
    >
      <div class="poster-card-head">
        <div>
          <h3 :style="{ color: t.text }">品种统计</h3>
          <p :style="{ color: t.muted }">{{ RANGE_LABELS[options.range] }} · 按净盈亏绝对值排序</p>
        </div>
      </div>
      <div class="poster-table-head" :style="{ color: t.muted, borderColor: t.border }">
        <span>交易品种</span><span>交易笔数</span><span>胜率</span><span>盈亏对比</span><span class="ta-r">净盈亏</span>
      </div>
      <div
        v-for="row in symbolRows"
        :key="row.symbol"
        class="poster-table-row"
        :style="{ borderColor: t.borderSoft, color: t.text }"
      >
        <strong class="poster-mono">{{ row.symbol }}</strong>
        <span class="poster-mono">{{ row.trades }} 笔</span>
        <span class="poster-mono">{{ row.trades ? ((row.wins / row.trades) * 100).toFixed(0) : '0' }}%</span>
        <div class="poster-mini-bar-track" :style="{ background: t.softBg }">
          <i
            :style="{
              width: `${Math.max(4, (Math.abs(row.total_return) / maxSymbolAbs) * 100)}%`,
              background: toneBarColor(row.total_return)
            }"
          ></i>
        </div>
        <b class="poster-mono ta-r" :style="{ color: toneColor(row.total_return) }">{{
          moneyText(row.total_return)
        }}</b>
      </div>
      <p v-if="symbolTotalCount > symbolRows.length" class="poster-more-note" :style="{ color: t.muted }">
        另有 {{ symbolTotalCount - symbolRows.length }} 个品种未全部展开，完整列表请查看看板
      </p>
    </section>

    <!-- 复盘洞察 -->
    <section v-if="selectedBlocks.includes('insights') && summary.count" class="poster-insights-wrap">
      <div class="poster-section-title">
        <h3 :style="{ color: t.text }">复盘洞察</h3>
        <p :style="{ color: t.muted }">{{ RANGE_LABELS[options.range] }} · 基于 {{ summary.count }} 笔已出结果交易</p>
      </div>
      <div class="poster-insights-grid">
        <!-- 方向 -->
        <div class="poster-insight-card" :style="{ background: t.cardBg, borderColor: t.border }">
          <header>
            <strong :style="{ color: t.text }">交易方向</strong
            ><small :style="{ color: t.muted }">做多与做空对比</small>
          </header>
          <div class="poster-group-list">
            <div v-for="item in directionItems" :key="item.key" class="poster-group-row">
              <div class="poster-group-info">
                <span :style="{ color: t.text }">{{ item.label }}</span>
                <small :style="{ color: t.muted }">{{ item.trades }} 笔 · 胜率 {{ item.winRate.toFixed(0) }}%</small>
              </div>
              <div class="poster-mini-bar-track wide" :style="{ background: t.softBg }">
                <i
                  :style="{
                    width: `${Math.max(4, (Math.abs(item.total_return) / maxDirectionAbs) * 100)}%`,
                    background: toneBarColor(item.total_return)
                  }"
                ></i>
              </div>
              <b class="poster-mono" :style="{ color: toneColor(item.total_return) }">{{
                moneyText(item.total_return)
              }}</b>
            </div>
          </div>
        </div>

        <!-- 连续战绩 -->
        <div class="poster-insight-card" :style="{ background: t.cardBg, borderColor: t.border }">
          <header>
            <strong :style="{ color: t.text }">连续战绩</strong
            ><small :style="{ color: t.muted }">按成交先后顺序</small>
          </header>
          <div class="poster-streak-grid">
            <div :style="{ background: t.softBg }">
              <span :style="{ color: t.muted }">最大连胜</span>
              <strong class="poster-mono" :style="{ color: t.profitText }">{{ insights.streaks.maxWin || '—' }}</strong>
            </div>
            <div :style="{ background: t.softBg }">
              <span :style="{ color: t.muted }">最大连亏</span>
              <strong class="poster-mono" :style="{ color: t.lossText }">{{ insights.streaks.maxLoss || '—' }}</strong>
            </div>
            <div :style="{ background: t.softBg }">
              <span :style="{ color: t.muted }">当前状态</span>
              <strong
                class="poster-mono streak-sm"
                :style="{
                  color:
                    insights.streaks.currentType === 'loss'
                      ? t.lossText
                      : insights.streaks.currentType === 'win'
                        ? t.profitText
                        : t.text
                }"
              >
                {{
                  insights.streaks.currentType
                    ? (insights.streaks.currentType === 'win' ? '连胜 ' : '连亏 ') + insights.streaks.currentCount
                    : '—'
                }}
              </strong>
            </div>
          </div>
        </div>

        <!-- 星期 -->
        <div class="poster-insight-card" :style="{ background: t.cardBg, borderColor: t.border }">
          <header>
            <strong :style="{ color: t.text }">星期规律</strong
            ><small :style="{ color: t.muted }">按开仓星期统计</small>
          </header>
          <div class="poster-group-list compact">
            <div v-for="item in weekdayItems" :key="item.key" class="poster-group-row">
              <div class="poster-group-info">
                <span :style="{ color: t.text }">{{ item.label }}</span>
                <small :style="{ color: t.muted }">{{ item.winRate.toFixed(0) }}%</small>
              </div>
              <div class="poster-mini-bar-track wide" :style="{ background: t.softBg }">
                <i
                  :style="{
                    width: `${Math.max(4, (Math.abs(item.total_return) / maxGroupAbs) * 100)}%`,
                    background: toneBarColor(item.total_return)
                  }"
                ></i>
              </div>
              <b class="poster-mono" :style="{ color: toneColor(item.total_return) }">{{
                moneyText(item.total_return)
              }}</b>
            </div>
          </div>
        </div>

        <!-- 时段 -->
        <div class="poster-insight-card" :style="{ background: t.cardBg, borderColor: t.border }">
          <header>
            <strong :style="{ color: t.text }">交易时段</strong
            ><small :style="{ color: t.muted }">北京时间段分布</small>
          </header>
          <div class="poster-group-list compact">
            <div v-for="item in sessionItems" :key="item.key" class="poster-group-row">
              <div class="poster-group-info">
                <span :style="{ color: t.text }">{{ item.label }}</span>
                <small :style="{ color: t.muted }">{{ item.trades }} 笔 · {{ item.winRate.toFixed(0) }}%</small>
              </div>
              <div class="poster-mini-bar-track wide" :style="{ background: t.softBg }">
                <i
                  :style="{
                    width: `${Math.max(4, (Math.abs(item.total_return) / maxGroupAbs) * 100)}%`,
                    background: toneBarColor(item.total_return)
                  }"
                ></i>
              </div>
              <b class="poster-mono" :style="{ color: toneColor(item.total_return) }">{{
                moneyText(item.total_return)
              }}</b>
            </div>
          </div>
        </div>

        <!-- 盈亏分布 -->
        <div class="poster-insight-card" :style="{ background: t.cardBg, borderColor: t.border }">
          <header>
            <strong :style="{ color: t.text }">单笔盈亏分布</strong
            ><small :style="{ color: t.muted }">结果区间笔数</small>
          </header>
          <div v-if="histogramBins.length" class="poster-hist">
            <div v-for="bin in histogramBins" :key="bin.label" class="poster-hist-col">
              <span class="poster-mono" :style="{ color: t.muted }">{{ bin.count }}</span>
              <i
                :style="{
                  height: `${Math.max(6, (bin.count / maxHistCount) * 110)}px`,
                  background: bin.tone === 'profit' ? t.profit : bin.tone === 'loss' ? t.loss : t.muted
                }"
              ></i>
              <small class="poster-mono" :style="{ color: t.muted }">{{
                options.hideAmounts ? '' : formatAxis(bin.from)
              }}</small>
            </div>
          </div>
          <div v-else class="poster-empty-sm" :style="{ color: t.muted }">暂无分布数据</div>
        </div>

        <!-- 月度趋势 -->
        <div class="poster-insight-card" :style="{ background: t.cardBg, borderColor: t.border }">
          <header>
            <strong :style="{ color: t.text }">月度趋势</strong
            ><small :style="{ color: t.muted }">近月净盈亏对比</small>
          </header>
          <div v-if="monthlyItems.length" class="poster-hist">
            <div v-for="item in monthlyItems" :key="item.key" class="poster-hist-col">
              <span v-if="!options.hideAmounts" class="poster-mono" :style="{ color: toneColor(item.total_return) }">
                {{ formatAxis(item.total_return) }}
              </span>
              <i
                :style="{
                  height: `${Math.max(6, (Math.abs(item.total_return) / maxMonthlyAbs) * 110)}px`,
                  background: toneBarColor(item.total_return)
                }"
              ></i>
              <small class="poster-mono" :style="{ color: t.muted }">{{ item.key.slice(5) }}月</small>
            </div>
          </div>
          <div v-else class="poster-empty-sm" :style="{ color: t.muted }">暂无月度数据</div>
        </div>
      </div>
    </section>

    <footer class="poster-footer" :style="{ color: t.muted }">
      <span>{{
        options.hideAmounts
          ? '交易日志系统 · 已开启金额脱敏（仅展示相对走势、胜率与笔数）'
          : '交易日志系统 · 个人复盘记录，不构成投资建议'
      }}</span>
      <span>{{ options.title.trim() ? '个人定制报告' : '数据口径：北京时间 · 已出结果交易' }}</span>
    </footer>
  </div>
</template>

<style scoped>
.export-poster {
  width: 1200px;
  box-sizing: border-box;
  padding: 36px 40px 26px;
  position: relative;
}
.poster-mono {
  font-family: ui-monospace, 'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  font-style: normal;
}
.ta-r {
  text-align: right;
}

.poster-hero {
  border: 1px solid;
  border-radius: 20px;
  padding: 28px 32px 26px;
}
.poster-hero-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 24px;
}
.poster-hero-left {
  min-width: 0;
  flex: 1;
}
.poster-eyebrow {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 2px;
}
.poster-title {
  margin: 10px 0 14px;
  font-size: 34px;
  font-weight: 800;
  line-height: 1.2;
  letter-spacing: -0.4px;
}
.poster-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.poster-chip {
  display: inline-flex;
  align-items: center;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid;
  font-size: 12px;
  line-height: 1.3;
}
.poster-hero-right {
  flex: none;
  text-align: right;
  min-width: 230px;
}
.poster-hero-kicker {
  font-size: 13px;
  font-weight: 600;
}
.poster-hero-num {
  margin-top: 6px;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  font-size: 48px;
  font-weight: 800;
  line-height: 1.12;
  letter-spacing: -1px;
}
.poster-hero-badges {
  margin-top: 12px;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 10px;
}
.poster-rate-badge {
  padding: 4px 10px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 700;
  font-family: ui-monospace, Menlo, monospace;
}
.poster-hero-sub {
  font-size: 12.5px;
}

.poster-kpi-grid {
  margin-top: 14px;
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 11px;
}
.poster-kpi {
  border: 1px solid;
  border-radius: 14px;
  padding: 14px 15px;
  display: flex;
  flex-direction: column;
}
.poster-kpi-label {
  font-size: 12px;
  font-weight: 600;
}
.poster-kpi-value {
  margin-top: 8px;
  font-size: 22px;
  font-weight: 800;
  line-height: 1.2;
}
.poster-kpi-sub {
  margin-top: 6px;
  font-size: 11px;
}

.poster-card {
  margin-top: 14px;
  border: 1px solid;
  border-radius: 20px;
  padding: 24px 26px 20px;
}
.poster-card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}
.poster-card-head h3 {
  margin: 0;
  font-size: 21px;
  font-weight: 800;
  line-height: 1.25;
}
.poster-card-head p {
  margin: 6px 0 0;
  font-size: 12.5px;
}
.poster-legend {
  display: flex;
  align-items: center;
  gap: 16px;
  font-size: 12px;
}
.poster-legend span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.poster-legend i {
  display: inline-block;
  width: 14px;
  height: 4px;
  border-radius: 2px;
}
.poster-legend span:nth-child(2) i {
  height: 12px;
}

.poster-eq-stats {
  margin: 16px 0 14px;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.poster-eq-stat {
  border-radius: 12px;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
}
.poster-eq-stat span {
  font-size: 12px;
  font-weight: 600;
}
.poster-eq-stat strong {
  margin-top: 6px;
  font-size: 22px;
  font-weight: 800;
  line-height: 1.2;
}
.poster-eq-stat small {
  margin-top: 5px;
  font-size: 11.5px;
}
.poster-chart-box {
  width: 100%;
}
.poster-card-foot {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid;
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11.5px;
}
.poster-empty {
  padding: 60px 0;
  text-align: center;
  font-size: 14px;
}

.poster-scale-legend {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
}
.poster-scale-legend i {
  width: 20px;
  height: 12px;
  border-radius: 3px;
  border: 1px solid;
  display: inline-block;
  margin: 0 2px;
}

.poster-month-summary {
  margin: 16px 0 18px;
  border-radius: 14px;
  padding: 14px 18px;
  display: grid;
  grid-template-columns: 1.15fr 1fr 1.2fr 1.15fr 1.15fr;
  gap: 12px;
}
.poster-month-summary > div {
  display: flex;
  flex-direction: column;
}
.poster-month-summary span {
  font-size: 12px;
  font-weight: 600;
}
.poster-month-summary strong {
  margin-top: 6px;
  font-size: 21px;
  font-weight: 800;
  line-height: 1.2;
}
.poster-month-summary small {
  margin-top: 5px;
  font-size: 11px;
}

.poster-weekdays {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 8px;
}
.poster-weekdays span {
  text-align: center;
  font-size: 12px;
  font-weight: 700;
}
.poster-cal-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 10px;
}
.poster-cal-cell {
  height: 104px;
  box-sizing: border-box;
  border-radius: 13px;
  border: 1px solid;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
}
.poster-cal-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.poster-cal-top > span {
  font-size: 14px;
  font-weight: 700;
}
.poster-today-pill {
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.2);
}
.poster-cal-value {
  margin-top: auto;
  font-size: 21px;
  font-weight: 800;
  line-height: 1.15;
  letter-spacing: -0.3px;
}
.poster-cal-trades {
  margin-top: 4px;
  font-size: 11.5px;
}
.poster-cal-none {
  margin-top: auto;
  font-size: 14px;
  opacity: 0.6;
}
.poster-cal-out {
  font-size: 12px;
  opacity: 0.7;
}

.poster-table-head,
.poster-table-row {
  display: grid;
  grid-template-columns: 1.4fr 0.8fr 0.7fr 2fr 1.2fr;
  align-items: center;
  gap: 14px;
}
.poster-table-head {
  margin-top: 14px;
  padding: 10px 12px;
  border-bottom: 1px solid;
  font-size: 11.5px;
  font-weight: 600;
}
.poster-table-row {
  padding: 12px;
  border-bottom: 1px solid;
  font-size: 13.5px;
}
.poster-table-row strong {
  font-size: 14.5px;
}
.poster-table-row b {
  font-size: 14.5px;
  font-weight: 700;
}
.poster-mini-bar-track {
  height: 8px;
  border-radius: 99px;
  overflow: hidden;
}
.poster-mini-bar-track.wide {
  height: 10px;
}
.poster-mini-bar-track i {
  display: block;
  height: 100%;
  border-radius: 99px;
}
.poster-more-note {
  margin: 10px 12px 0;
  font-size: 11.5px;
}

.poster-insights-wrap {
  margin-top: 16px;
}
.poster-section-title h3 {
  margin: 0;
  font-size: 21px;
  font-weight: 800;
}
.poster-section-title p {
  margin: 5px 0 12px;
  font-size: 12.5px;
}
.poster-insights-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
.poster-insight-card {
  border: 1px solid;
  border-radius: 18px;
  padding: 18px 20px;
}
.poster-insight-card header {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin-bottom: 14px;
}
.poster-insight-card header strong {
  font-size: 16px;
  font-weight: 700;
}
.poster-insight-card header small {
  font-size: 11.5px;
}
.poster-group-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.poster-group-list.compact {
  gap: 8px;
}
.poster-group-row {
  display: grid;
  grid-template-columns: 158px minmax(0, 1fr) 105px;
  align-items: center;
  gap: 12px;
}
.poster-group-info {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 3px;
  min-width: 0;
}
.poster-group-info span {
  font-size: 13px;
  font-weight: 600;
}
.poster-group-info small {
  font-size: 11px;
}
.poster-group-row b {
  text-align: right;
  font-size: 13.5px;
  font-weight: 700;
}
.poster-streak-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-top: 24px;
}
.poster-streak-grid > div {
  border-radius: 12px;
  padding: 16px;
  display: flex;
  flex-direction: column;
}
.poster-streak-grid span {
  font-size: 12px;
}
.poster-streak-grid strong {
  margin-top: 10px;
  font-size: 32px;
  font-weight: 800;
}
.poster-streak-grid strong.streak-sm {
  font-size: 22px;
  margin-top: 16px;
}

.poster-hist {
  height: 168px;
  display: flex;
  align-items: flex-end;
  justify-content: space-around;
  gap: 6px;
  padding-top: 4px;
}
.poster-hist-col {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
  height: 100%;
}
.poster-hist-col span {
  font-size: 10.5px;
  margin-bottom: 4px;
  max-width: 100%;
  overflow: hidden;
}
.poster-hist-col i {
  width: 70%;
  max-width: 36px;
  border-radius: 6px 6px 3px 3px;
  display: block;
}
.poster-hist-col small {
  margin-top: 6px;
  font-size: 10px;
  white-space: nowrap;
}
.poster-empty-sm {
  padding: 40px 0;
  text-align: center;
  font-size: 12px;
}

.poster-footer {
  margin-top: 18px;
  padding: 0 4px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11.5px;
}
</style>
