<script setup lang="ts">
import { computed } from 'vue'
import { monthLabel } from '../lib/dashboard-export'
import {
  POSTER_THEMES,
  calendarCellPalette,
  computeCalendarSummary,
  legendSwatches,
  type PosterSeriesItem,
  type PosterThemeName
} from '../lib/poster'

const props = defineProps<{
  month: string
  series: PosterSeriesItem[]
  theme: PosterThemeName
  hideAmounts: boolean
  capital: number | null
  markToday: boolean
  currencySymbol?: string
}>()

const t = computed(() => POSTER_THEMES[props.theme])
const monthTitle = computed(() => monthLabel(props.month))

const monthSeries = computed(() => props.series.filter((item) => item.period.startsWith(props.month)))
const monthSummary = computed(() => computeCalendarSummary(monthSeries.value))
const legendColors = computed(() => legendSwatches(props.theme))

const capitalRate = computed(() => {
  const cap = Number(props.capital || 0)
  if (!Number.isFinite(cap) || cap <= 0) return null
  return (monthSummary.value.net / cap) * 100
})

const todayKey = (() => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
})()

function moneyText(value: number | null | undefined): string {
  if (props.hideAmounts) return '—'
  const n = Number(value || 0)
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${n >= 0 ? '+' : '-'}${props.currencySymbol || ''}${abs}`
}
function cellAmountText(value: number | null | undefined): string {
  if (props.hideAmounts) return '—'
  const n = Number(value || 0)
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${n >= 0 ? '+' : '-'}${abs}`
}
function plainMoney(value: number | null | undefined): string {
  if (props.hideAmounts) return '—'
  const n = Number(value || 0)
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
function pctLabel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`
}
function fullDate(key: string): string {
  return key.slice(5)
}
function weekdayLabel(key: string) {
  const [y, m, d] = key.split('-').map(Number)
  return '周' + ['一', '二', '三', '四', '五', '六', '日'][(new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7]
}

const weekdays = ['一', '二', '三', '四', '五', '六', '日']

const calendarCells = computed(() => {
  const [year, month] = props.month.split('-').map(Number)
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
      isToday: props.markToday && key === todayKey,
      item,
      amount,
      colors: calendarCellPalette(inMonth ? amount : null, maxAbs, props.theme)
    }
  })
})

const monthSummaryTiles = computed(() => {
  const s = monthSummary.value
  if (props.hideAmounts) {
    return [
      capitalRate.value !== null
        ? {
            label: '本月收益率',
            value: pctLabel(capitalRate.value),
            sub: '金额已隐藏',
            color: toneColor(capitalRate.value)
          }
        : { label: '盈利日占比', value: `${s.dayWinRate.toFixed(1)}%`, sub: '金额已隐藏', color: t.value.text },
      {
        label: '交易天数',
        value: `${s.tradedDays} 天`,
        sub: `共 ${s.totalTrades} 笔`,
        color: t.value.text
      },
      {
        label: '盈利天数',
        value: `${s.winDays} 天`,
        sub: '净收益为正',
        color: t.value.profitText
      },
      {
        label: '亏损天数',
        value: `${s.lossDays} 天`,
        sub: '净收益为负',
        color: t.value.lossText
      },
      {
        label: '胜率（按笔）',
        value: `${s.totalTrades ? ((s.wins / s.totalTrades) * 100).toFixed(1) : '0.0'}%`,
        sub: `胜 ${s.wins} / 负 ${s.losses}`,
        color: t.value.text
      }
    ]
  }
  return [
    {
      label: '本月净盈亏',
      value: moneyText(s.net),
      sub: capitalRate.value !== null ? pctLabel(capitalRate.value) : `共 ${s.totalTrades} 笔`,
      color: toneColor(s.net),
      rateBadge: capitalRate.value !== null
    },
    {
      label: '交易天数',
      value: `${s.tradedDays} 天`,
      sub: `日均 ${moneyText(s.avgDaily)}`,
      color: t.value.text
    },
    {
      label: '盈 / 亏天数',
      value: `${s.winDays} 盈 / ${s.lossDays} 亏`,
      sub: `盈利日占比 ${s.dayWinRate.toFixed(0)}%`,
      color: t.value.text
    },
    {
      label: '最佳交易日',
      value: s.bestDay && s.bestDay.value > 0 ? moneyText(s.bestDay.value) : '—',
      sub:
        s.bestDay && s.bestDay.value > 0
          ? `${fullDate(s.bestDay.date)} ${weekdayLabel(s.bestDay.date)}`
          : '本月暂无盈利日',
      color: t.value.profitText
    },
    {
      label: '最差交易日',
      value: s.worstDay && s.worstDay.value < 0 ? moneyText(s.worstDay.value) : '—',
      sub:
        s.worstDay && s.worstDay.value < 0
          ? `${fullDate(s.worstDay.date)} ${weekdayLabel(s.worstDay.date)}`
          : '本月无亏损日',
      color: t.value.lossText
    }
  ]
})

function toneColor(value: number | null | undefined): string {
  const n = Number(value || 0)
  return n > 0 ? t.value.profitText : n < 0 ? t.value.lossText : t.value.text2
}
</script>

<template>
  <section class="poster-card" :style="{ background: t.cardBg, borderColor: t.border }">
    <div class="poster-card-head">
      <div>
        <h3 :style="{ color: t.text }">{{ monthTitle }} · 盈亏日历</h3>
        <p :style="{ color: t.muted }">
          按开仓日期汇总，色阶越深代表当日盈亏幅度越大{{
            currencySymbol ? `（金额单位：${currencySymbol === '¥' ? '人民币 ' : ''}${currencySymbol}）` : ''
          }}
        </p>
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
      <span v-for="(w, index) in weekdays" :key="w" :style="{ color: index >= 5 ? t.accent : t.muted }">周{{ w }}</span>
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
              {{ hideAmounts ? (Number(cell.amount) >= 0 ? '盈利' : '亏损') : cellAmountText(cell.amount) }}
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
        hideAmounts
          ? '金额已隐藏，色阶仅反映当日相对盈亏大小'
          : `单日最大盈亏幅度参考：${plainMoney(monthSummary.maxAbs)}`
      }}</span>
    </div>
  </section>
</template>

<style scoped>
.poster-mono {
  font-family: ui-monospace, 'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  font-style: normal;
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
.poster-card-foot {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid;
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11.5px;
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
</style>
