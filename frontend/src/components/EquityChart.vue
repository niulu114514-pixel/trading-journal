<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import {
  formatAxis,
  formatSigned,
  indexTicks,
  niceTicks,
  timeTicks,
  type EquityGranularity,
  type EquityPoint
} from '../lib/equity'

/**
 * 收益曲线：一条累计盈亏曲线（带面积），悬停或用方向键可读出某一天 / 某一笔的明细。
 * 纯 SVG 绘制，不依赖图表库；坐标以容器像素为准，所以文字在任何宽度下都不变形。
 */
const props = withDefaults(
  defineProps<{
    points: EquityPoint[]
    granularity?: EquityGranularity
    /** 区间整体是否盈利，决定曲线用盈利色还是亏损色 */
    positive?: boolean
    /** 可选：与 points 下标对齐的副币累计净值数组，仅在双币模式传入。 */
    secondaryValues?: number[]
    secondaryLabel?: string
  }>(),
  { granularity: 'day', positive: true, secondaryValues: () => [], secondaryLabel: '' }
)

const DAY_MS = 86400000
const gradientId = `equity-area-${useId()}`
const host = ref<HTMLElement | null>(null)
const svg = ref<SVGSVGElement | null>(null)
const width = ref(0)
const height = ref(0)
const hoverIndex = ref<number | null>(null)
let observer: ResizeObserver | null = null

onMounted(() => {
  observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      width.value = Math.round(entry.contentRect.width)
      height.value = Math.round(entry.contentRect.height)
    }
  })
  if (host.value) observer.observe(host.value)
})
onBeforeUnmount(() => observer?.disconnect())

const geometry = computed(() => {
  const viewWidth = width.value
  const viewHeight = height.value
  const points = props.points
  const narrow = viewWidth < 560
  const padL = narrow ? 46 : 60
  const padR = 18
  const padT = 10
  const padB = 24
  // 上下各留几个像素，曲线贴着最高或最低刻度时端点不会被裁掉。
  const inner = 6
  const mainHeight = viewHeight - padT - padB
  const plotWidth = Math.max(10, viewWidth - padL - padR)
  const mainTop = padT + inner
  const mainBottom = padT + mainHeight - inner
  const count = points.length

  let xs: number[] = []
  let xTicks: Array<{ x: number; label: string }> = []
  if (count) {
    if (props.granularity === 'trade') {
      const at = (index: number) => padL + (count > 1 ? index / (count - 1) : 0.5) * plotWidth
      xs = points.map((_, index) => at(index))
      xTicks = indexTicks(count, plotWidth).map((tick) => ({ x: at(tick.index - 1), label: tick.label }))
    } else {
      // 横轴取整到自然日，曲线两端各留出半天左右的余量，刻度因此都落在图内。
      const from = Math.floor(points[0].time / DAY_MS) * DAY_MS
      const to = Math.floor(points[count - 1].time / DAY_MS) * DAY_MS + DAY_MS
      const span = Math.max(1, to - from)
      xs = points.map((point) => padL + ((point.time - from) / span) * plotWidth)
      xTicks = timeTicks(from, to, plotWidth).map((tick) => ({
        x: padL + ((tick.time - from) / span) * plotWidth,
        label: tick.label
      }))
    }
  }

  let lowest = 0
  let highest = 0
  for (const point of points) {
    if (point.value < lowest) lowest = point.value
    if (point.value > highest) highest = point.value
  }
  // 只在有数据的那一侧留余量，零轴始终包含在范围内，一眼就能看出盈亏分界。
  const spread = highest - lowest
  const scale = niceTicks(
    spread ? lowest - (lowest < 0 ? spread * 0.06 : 0) : lowest,
    spread ? highest + (highest > 0 ? spread * 0.06 : 0) : highest,
    narrow ? 4 : 5
  )
  const y = (value: number) => mainBottom - ((value - scale.min) / (scale.max - scale.min)) * (mainBottom - mainTop)
  const yTicks = scale.ticks.map((value) => ({ value, y: y(value), label: formatAxis(value) }))

  const f = (value: number) => value.toFixed(1)
  let linePath = ''
  let areaPath = ''
  if (count) {
    // 曲线从零轴出发：第一个点是第一天的累计值，起点画在它正下方的零轴上。
    const start = `M${f(xs[0])},${f(y(0))}`
    const body = points.map((point, index) => `L${f(xs[index])},${f(y(point.value))}`).join('')
    linePath = `${start}${body}`
    areaPath = `${start}${body}L${f(xs[count - 1])},${f(y(0))}Z`
  }

  const lastX = count ? xs[count - 1] : 0
  const lastY = count ? y(points[count - 1].value) : 0
  return {
    padL,
    plotWidth,
    padT,
    mainBottom,
    xs,
    xTicks,
    yTicks,
    linePath,
    areaPath,
    y,
    lastX,
    lastY,
    // 终点数值默认标在左上方；贴近顶端时改到下方，贴近左缘时改到右侧。
    lastLabelX: lastX - padL < 96 ? lastX + 10 : lastX - 10,
    lastLabelAnchor: lastX - padL < 96 ? 'start' : 'end',
    lastLabelY: lastY - padT < 28 ? lastY + 18 : lastY - 10
  }
})

const ariaLabel = computed(() => {
  const points = props.points
  if (!points.length) return '收益曲线：暂无数据'
  return `收益曲线：${points.length} 个数据点，区间累计盈亏 ${formatSigned(points[points.length - 1].value)}`
})

function signClass(value: number) {
  return value > 0 ? 'positive' : value < 0 ? 'negative' : ''
}

function anchorFor(x: number) {
  if (x > width.value - 36) return 'end'
  return x < 40 ? 'start' : 'middle'
}

/** 把指针位置换算成最近的数据点；落在绘图区之外时返回 null。 */
function locate(clientX: number): number | null {
  const rect = svg.value?.getBoundingClientRect()
  const xs = geometry.value.xs
  if (!rect || !xs.length) return null
  const x = clientX - rect.left
  if (x < geometry.value.padL - 6 || x > geometry.value.padL + geometry.value.plotWidth + 6) return null
  let low = 0
  let high = xs.length - 1
  while (low < high) {
    const middle = (low + high) >> 1
    if (xs[middle] < x) low = middle + 1
    else high = middle
  }
  return low > 0 && Math.abs(xs[low - 1] - x) <= Math.abs(xs[low] - x) ? low - 1 : low
}

function onPointerMove(event: PointerEvent) {
  hoverIndex.value = locate(event.clientX)
}

// 触屏上手指抬起就看不到读数了，所以触摸后保留，等下一次触摸再更新。
function onPointerLeave(event: PointerEvent) {
  if (event.pointerType !== 'touch') hoverIndex.value = null
}

function onKeydown(event: KeyboardEvent, step: number) {
  const count = props.points.length
  if (!count) return
  event.preventDefault()
  hoverIndex.value =
    hoverIndex.value === null ? (step > 0 ? 0 : count - 1) : Math.min(count - 1, Math.max(0, hoverIndex.value + step))
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

const tooltip = computed(() => {
  const index = hoverIndex.value
  if (index === null) return null
  const layout = geometry.value
  const point = props.points[index]
  // 尺寸还没量出来（xs 为空）时先不显示读数。
  if (!point || !layout.xs.length) return null
  const x = layout.xs[index]
  const y = layout.y(point.value)
  const flip = x > layout.padL + layout.plotWidth / 2
  const [, month, day] = point.date.split('-')
  const weekday = WEEKDAYS[new Date(point.date).getUTCDay()]
  const title =
    props.granularity === 'day'
      ? `${point.date} 周${weekday}`
      : `第 ${index + 1} 笔 · ${month}-${day} ${point.trade?.entry_time?.slice(11, 16) || ''}`
  const detail =
    props.granularity === 'day'
      ? `${point.trades} 笔${point.wins || point.losses ? ` · 胜 ${point.wins} / 败 ${point.losses}` : ''}`
      : `${point.trade?.symbol || ''} ${point.trade?.direction || ''} · ${Number(point.trade?.lots || 0)} 手`
  return {
    point,
    x,
    y,
    title,
    detail,
    secondaryValue: props.secondaryValues?.[index],
    secondaryLabel: props.secondaryLabel || '',
    style: {
      left: `${x}px`,
      top: `${Math.min(Math.max(y, layout.padT + 2), height.value - 128)}px`,
      transform: flip ? 'translateX(calc(-100% - 14px))' : 'translateX(14px)'
    }
  }
})
</script>

<template>
  <div ref="host" class="equity-chart" :class="{ 'is-negative': !positive }">
    <svg
      v-if="width && height && points.length"
      ref="svg"
      :width="width"
      :height="height"
      role="img"
      :aria-label="ariaLabel"
      tabindex="0"
      @pointermove="onPointerMove"
      @pointerdown="onPointerMove"
      @pointerleave="onPointerLeave"
      @keydown.left.prevent="onKeydown($event, -1)"
      @keydown.right.prevent="onKeydown($event, 1)"
      @keydown.esc="hoverIndex = null"
      @blur="hoverIndex = null"
    >
      <defs>
        <linearGradient :id="gradientId" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" class="equity-stop-top" />
          <stop offset="1" class="equity-stop-bottom" />
        </linearGradient>
      </defs>

      <g>
        <line
          v-for="tick in geometry.yTicks"
          :key="`grid-${tick.value}`"
          class="equity-grid"
          :class="{ zero: tick.value === 0 }"
          :x1="geometry.padL"
          :x2="geometry.padL + geometry.plotWidth"
          :y1="tick.y"
          :y2="tick.y"
        />
        <text
          v-for="tick in geometry.yTicks"
          :key="`label-${tick.value}`"
          class="equity-axis-label equity-y-label"
          :x="geometry.padL - 10"
          :y="tick.y + 3.5"
          text-anchor="end"
        >
          {{ tick.label }}
        </text>
        <text
          v-for="(tick, index) in geometry.xTicks"
          :key="`x-${index}`"
          class="equity-axis-label equity-x-label"
          :x="tick.x"
          :y="height - 6"
          :text-anchor="anchorFor(tick.x)"
        >
          {{ tick.label }}
        </text>
      </g>

      <path :d="geometry.areaPath" class="equity-area" :fill="`url(#${gradientId})`" />
      <path :d="geometry.linePath" class="equity-line" />
      <circle class="equity-last-halo" :cx="geometry.lastX" :cy="geometry.lastY" r="7" />
      <circle class="equity-last-dot" :cx="geometry.lastX" :cy="geometry.lastY" r="3.5" />
      <text
        class="equity-last-label"
        :x="geometry.lastLabelX"
        :y="geometry.lastLabelY"
        :text-anchor="geometry.lastLabelAnchor"
      >
        {{ formatSigned(points[points.length - 1].value) }}
      </text>

      <g v-if="tooltip">
        <line class="equity-cursor" :x1="tooltip.x" :x2="tooltip.x" :y1="geometry.padT" :y2="geometry.mainBottom" />
        <circle class="equity-dot" :cx="tooltip.x" :cy="tooltip.y" r="3.5" />
      </g>
    </svg>

    <div v-if="tooltip" class="equity-tooltip" :style="tooltip.style">
      <strong class="equity-tooltip-title">{{ tooltip.title }}</strong>
      <div class="equity-tooltip-row">
        <span>{{ granularity === 'day' ? '当日' : '本笔' }}</span><b :class="signClass(tooltip.point.change)">{{
          formatSigned(tooltip.point.change)
        }}</b>
      </div>
      <div class="equity-tooltip-row">
        <span>累计</span><b :class="signClass(tooltip.point.value)">{{ formatSigned(tooltip.point.value) }}</b>
      </div>
      <div
        v-if="tooltip.secondaryLabel && tooltip.secondaryValue !== undefined"
        class="equity-tooltip-row"
        style="opacity: 0.85; border-top: 1px dashed var(--line); padding-top: 3px"
      >
        <span>{{ tooltip.secondaryLabel }}</span><b :class="signClass(tooltip.secondaryValue)">{{
          formatSigned(tooltip.secondaryValue)
        }}</b>
      </div>
      <div class="equity-tooltip-row">
        <span>距高点</span
        ><b :class="signClass(tooltip.point.drawdown)">{{
          tooltip.point.drawdown < 0 ? formatSigned(tooltip.point.drawdown) : '0.00'
        }}</b>
      </div>
      <small class="equity-tooltip-detail">{{ tooltip.detail }}</small>
    </div>
  </div>
</template>
