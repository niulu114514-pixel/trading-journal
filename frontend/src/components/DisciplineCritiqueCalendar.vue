<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'
import { useJobsStore } from '../stores/jobs'
import TradeDetailDialog from './TradeDetailDialog.vue'
import { formatHoldDuration, resolveHoldSeconds } from '../lib/hold-duration'

interface DayStat {
  period: string
  trades: number
  wins: number
  losses: number
  total_return: number
}
interface ReviewMark {
  trade_date: string
  verdict: string
  summary: string
  model: string | null
  updated_at: string
  is_partial?: boolean
  is_fallback?: boolean
}
interface DayTrade {
  id: number
  symbol: string
  direction: string
  lots: number
  entry_time: string
  exit_time?: string | null
  hold_seconds?: number | null
  return_amount: number | null
  result: string | null
}
interface CritiqueItem {
  trade_id: number
  verdict: 'good' | 'mixed' | 'mistake' | 'unclear'
  issues: string[]
  comment: string
}
interface DaySummary {
  total: number
  total_return: number
}
interface DayReviewPayload {
  date: string
  review: { summary?: string; cooling_line?: string; trades?: CritiqueItem[]; verdict_counts?: VerdictCounts } | null
  verdict?: string
  model?: string | null
  updated_at?: string
  is_partial?: boolean
  is_fallback?: boolean
  ai_error?: string | null
  verdict_counts?: VerdictCounts
}
interface VerdictCounts {
  good: number
  mixed: number
  mistake: number
  unclear: number
}

const props = withDefaults(defineProps<{ refreshKey?: number }>(), { refreshKey: 0 })
const emit = defineEmits<{
  (event: 'reviewed', date: string): void
}>()

const message = useMessage()
const jobs = useJobsStore()
const weekdays = ['一', '二', '三', '四', '五', '六', '日']
const loading = ref(false)
const month = ref(beijingMonth())
const statsMap = ref<Record<string, DayStat>>({})
const reviewMap = ref<Record<string, ReviewMark>>({})

const showDay = ref(false)
const dayLoading = ref(false)
const selectedDate = ref('')
const dayTrades = ref<DayTrade[]>([])
const daySummary = ref<DaySummary | null>(null)
const dayReview = ref<DayReviewPayload | null>(null)
const analyzing = computed(() =>
  Boolean(selectedDate.value && jobs.isKindActive('discipline_review', selectedDate.value))
)
const showDetail = ref(false)
const detailTradeId = ref<number | null>(null)

let monthSeq = 0
let daySeq = 0

const monthTitle = computed(() => {
  const [year, monthNumber] = month.value.split('-').map(Number)
  return `${year}年${monthNumber}月`
})
const dayTitle = computed(() => `${selectedDate.value} · 当日逐笔指正`)
const daySummaryText = computed(() => {
  if (!daySummary.value) return ''
  return `共 ${daySummary.value.total} 笔 · 净盈亏 ${money(daySummary.value.total_return)}`
})
const critiqueMap = computed(() => {
  const map = new Map<number, CritiqueItem>()
  for (const item of dayReview.value?.review?.trades || []) map.set(Number(item.trade_id), item)
  return map
})

function beijingMonth() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7)
}
function pad(value: number) {
  return String(value).padStart(2, '0')
}
function nextMonthKey(value: string) {
  const [year, monthNumber] = value.split('-').map(Number)
  const next = monthNumber === 12 ? `${year + 1}-01` : `${year}-${pad(monthNumber + 1)}`
  return `${next}-01`
}
function money(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  return `${Number(value) >= 0 ? '+' : ''}${Number(value).toFixed(2)}`
}
function clock(value: string | null | undefined) {
  const text = String(value || '')
  return text.includes(' ') ? text.slice(11, 19) : text || '—'
}
function verdictShort(value: string) {
  if (value === '合规') return '合规'
  if (value === '一般') return '一般'
  if (value === '较差') return '较差'
  return '待判'
}
function dayBadgeText(day: { review?: ReviewMark }) {
  if (!day.review) return ''
  if (day.review.is_fallback) return '兜底'
  if (day.review.is_partial) return '部分'
  return verdictShort(day.review.verdict)
}
function dayTagType(review: DayReviewPayload): 'success' | 'warning' | 'error' | 'default' | 'info' {
  if (review.is_fallback) return 'warning'
  if (review.is_partial) return 'default'
  if (review.verdict === '合规') return 'success'
  if (review.verdict === '较差') return 'error'
  return 'warning'
}
function dayTagLabel(review: DayReviewPayload) {
  if (review.is_fallback) return '规则兜底（非AI评级）'
  if (review.is_partial) return '部分指正（未整日评级）'
  return review.verdict || '已复盘'
}
function critiqueLabel(value: CritiqueItem['verdict']) {
  if (value === 'good') return '合规'
  if (value === 'mixed') return '有瑕疵'
  if (value === 'mistake') return '错误'
  return '待核实'
}
function critiqueType(value: CritiqueItem['verdict']): 'success' | 'warning' | 'error' | 'default' {
  if (value === 'good') return 'success'
  if (value === 'mixed') return 'warning'
  if (value === 'mistake') return 'error'
  return 'default'
}

const calendarDays = computed(() => {
  const [year, monthNumber] = month.value.split('-').map(Number)
  const first = new Date(Date.UTC(year, monthNumber - 1, 1))
  const offset = (first.getUTCDay() + 6) % 7
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
  const cellCount = Math.ceil((offset + daysInMonth) / 7) * 7
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  return Array.from({ length: cellCount }, (_, index) => {
    const date = new Date(Date.UTC(year, monthNumber - 1, index - offset + 1))
    const key = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
    return {
      key,
      day: date.getUTCDate(),
      inMonth: date.getUTCMonth() === monthNumber - 1,
      isToday: key === today,
      item: statsMap.value[key],
      review: reviewMap.value[key]
    }
  })
})

async function loadMonth() {
  const seq = ++monthSeq
  loading.value = true
  try {
    const from = `${month.value}-01`
    const to = nextMonthKey(month.value)
    const [stats, marks] = await Promise.all([
      api.get<{ series: DayStat[] }>(`/stats/series?granularity=day&from=${from}&to=${to}&limit=31`),
      api.get<{ reviews: ReviewMark[] }>(`/discipline/calendar?month=${month.value}`)
    ])
    if (seq !== monthSeq) return
    statsMap.value = Object.fromEntries((stats.series || []).map((item) => [item.period, item]))
    reviewMap.value = Object.fromEntries((marks.reviews || []).map((item) => [item.trade_date, item]))
  } catch (error) {
    if (seq === monthSeq) message.error(error instanceof Error ? error.message : '复盘日历加载失败')
  } finally {
    if (seq === monthSeq) loading.value = false
  }
}

async function loadDayData(date: string, reset: boolean) {
  const seq = ++daySeq
  if (reset) {
    dayTrades.value = []
    daySummary.value = null
    dayReview.value = null
  }
  dayLoading.value = true
  try {
    const [dayData, review] = await Promise.all([
      api.get<{ summary: DaySummary; trades: DayTrade[] }>(`/stats/day?date=${encodeURIComponent(date)}`),
      api.get<DayReviewPayload>(`/discipline/reviews/${encodeURIComponent(date)}?optional=1`).catch(() => null)
    ])
    if (seq !== daySeq) return
    dayTrades.value = dayData.trades || []
    daySummary.value = dayData.summary || null
    // optional=1 在无复盘时也会返回 200 包裹对象（review 为 null），不能把包裹对象当成已复盘。
    dayReview.value = review && review.review ? review : null
  } catch (error) {
    if (seq === daySeq) message.error(error instanceof Error ? error.message : '当天交易加载失败')
  } finally {
    if (seq === daySeq) dayLoading.value = false
  }
}

function openDay(date: string) {
  selectedDate.value = date
  showDay.value = true
  void loadDayData(date, true)
}
function changeMonth(offset: number) {
  const [year, monthNumber] = month.value.split('-').map(Number)
  const date = new Date(Date.UTC(year, monthNumber - 1 + offset, 1))
  month.value = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`
}
function openTradeDetail(id: number) {
  detailTradeId.value = id
  showDetail.value = true
}
async function analyzeDay() {
  if (!selectedDate.value || analyzing.value) return
  const date = selectedDate.value
  try {
    await jobs.startDisciplineReview(date)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '提交后台分析失败')
  }
}

watch(
  () => (selectedDate.value ? jobs.lastCompletedByKey[`discipline_review:${selectedDate.value}`] : undefined),
  async (task) => {
    if (!task || task.targetId !== selectedDate.value) return
    const date = selectedDate.value
    const review = await api
      .get<DayReviewPayload>(`/discipline/reviews/${encodeURIComponent(date)}?optional=1`)
      .catch(() => null)
    if (selectedDate.value !== date) return
    dayReview.value = review && review.review ? review : dayReview.value
    await loadMonth()
    emit('reviewed', date)
  }
)

watch(
  () => jobs.lastCompletedByKind.discipline_single_analysis,
  (task) => {
    const tradeId = Number(task?.result?.trade_id || task?.meta?.trade_id || 0)
    if (!tradeId) return
    if (showDay.value && selectedDate.value && dayTrades.value.some((item) => Number(item.id) === tradeId)) {
      void loadDayData(selectedDate.value, false)
    }
    void loadMonth()
  }
)
function onTradeReviewed(date: string) {
  void loadMonth()
  if (date === selectedDate.value && showDay.value) void loadDayData(date, false)
  emit('reviewed', date)
}

onMounted(loadMonth)
watch(month, loadMonth)
// 上方「重新分析」完成后同步刷新日历上的评级标记。
watch(
  () => props.refreshKey,
  () => void loadMonth()
)
</script>

<template>
  <section class="panel critique-calendar-panel">
    <div class="panel-head calendar-head">
      <div>
        <h3>逐笔指正日历</h3>
        <span class="subtle">点击日期查看当天逐笔指正，点单笔弹出完整交易详情</span>
      </div>
      <div class="calendar-nav">
        <n-button quaternary size="tiny" aria-label="上个月" @click="changeMonth(-1)">‹</n-button
        ><button type="button" @click="month = beijingMonth()">{{ monthTitle }}</button
        ><n-button quaternary size="tiny" aria-label="下个月" @click="changeMonth(1)">›</n-button>
      </div>
    </div>
    <div class="panel-body calendar-body" :class="{ loading }">
      <div class="calendar-weekdays">
        <span v-for="weekday in weekdays" :key="weekday">{{ weekday }}</span>
      </div>
      <div class="calendar-grid">
        <button
          v-for="day in calendarDays"
          :key="day.key"
          type="button"
          class="calendar-day"
          :class="{
            muted: !day.inMonth,
            today: day.isToday,
            'has-review': Boolean(day.review),
            'review-good': day.review?.verdict === '合规' && !day.review.is_fallback && !day.review.is_partial,
            'review-mixed': day.review?.verdict === '一般' && !day.review.is_fallback && !day.review.is_partial,
            'review-bad': day.review?.verdict === '较差' && !day.review.is_fallback && !day.review.is_partial,
            'review-fallback': Boolean(day.review?.is_fallback),
            'review-partial': Boolean(day.review?.is_partial)
          }"
          :disabled="!day.inMonth"
          :aria-label="`${day.key}${day.review ? '，复盘：' + dayBadgeText(day) : ''}${day.item ? '，' + day.item.trades + '笔交易' : ''}`"
          @click="openDay(day.key)"
        >
          <span>{{ day.day }}</span>
          <strong v-if="day.review">{{ dayBadgeText(day) }}</strong>
          <small v-if="day.item">{{ day.item.trades }} 笔</small>
          <small v-else-if="day.review">已复盘</small>
        </button>
      </div>
      <div class="calendar-legend">
        <span><i class="profit"></i>合规</span><span><i class="warn-dot"></i>一般</span
        ><span><i class="loss"></i>较差</span><span><i class="fallback-dot"></i>部分/兜底</span
        ><span><i class="empty"></i>未复盘</span>
      </div>
    </div>

    <n-modal v-model:show="showDay" preset="card" :title="dayTitle" class="day-modal critique-day-modal">
      <div v-if="dayLoading" class="loading-center" style="min-height: 180px"><n-spin size="small" /></div>
      <template v-else>
        <div class="critique-day-summary">
          <span>{{ daySummaryText || '这一天没有交易记录' }}</span>
          <n-button
            size="small"
            type="primary"
            secondary
            :disabled="!dayTrades.length"
            :loading="analyzing"
            @click="analyzeDay"
            >{{ dayReview && !dayReview.is_partial ? '重新生成指正' : '生成本日逐笔指正' }}</n-button
          >
        </div>
        <template v-if="dayReview">
          <div class="critique-day-meta">
            <n-tag size="small" :type="dayTagType(dayReview)" round>{{ dayTagLabel(dayReview) }}</n-tag>
            <span v-if="dayReview.verdict_counts && !dayReview.is_partial" class="critique-verdict-counts">
              合规 {{ dayReview.verdict_counts.good }} · 瑕疵 {{ dayReview.verdict_counts.mixed }} · 失误
              {{ dayReview.verdict_counts.mistake }}
            </span>
            <span v-if="dayReview.review?.summary" class="critique-day-summary-text">{{
              dayReview.review.summary
            }}</span>
          </div>
          <n-alert
            v-if="dayReview.is_fallback"
            type="warning"
            size="small"
            :bordered="false"
            class="critique-fallback-alert"
            title="本次为本地规则统计参考，不是 AI 评级"
          >
            {{ dayReview.ai_error || 'AI 未成功返回结果' }}。可点击上方「重新生成指正」重新调用
            AI（成功后自动同步新版笔记）。
          </n-alert>
        </template>
        <p v-else class="critique-no-review">
          这一天还没有生成 AI 逐笔指正。点击上方“生成本日逐笔指正”，或直接点某笔交易查看详情。
        </p>

        <div class="critique-day-trade-list">
          <button
            v-for="trade in dayTrades"
            :key="trade.id"
            type="button"
            class="critique-day-trade"
            @click="openTradeDetail(trade.id)"
          >
            <div class="critique-day-trade-top">
              <span class="trade-id">#{{ trade.id }}</span>
              <time
                >{{ clock(trade.entry_time)
                }}<template v-if="trade.exit_time">–{{ clock(trade.exit_time) }}</template></time
              >
              <strong>{{ trade.symbol }}</strong>
              <span>{{ trade.direction }} · {{ trade.lots }} 手</span>
              <span v-if="resolveHoldSeconds(trade) !== null" class="trade-hold-duration">
                持仓 {{ formatHoldDuration(resolveHoldSeconds(trade)) }}
              </span>
              <b :class="Number(trade.return_amount) >= 0 ? 'positive' : 'negative'">{{
                money(trade.return_amount)
              }}</b>
            </div>
            <div class="critique-day-trade-body">
              <template v-if="critiqueMap.get(trade.id)">
                <n-tag size="small" :type="critiqueType(critiqueMap.get(trade.id)!.verdict)" :bordered="false" round>{{
                  critiqueLabel(critiqueMap.get(trade.id)!.verdict)
                }}</n-tag>
                <span class="critique-comment">{{ critiqueMap.get(trade.id)!.comment }}</span>
              </template>
              <span v-else class="critique-comment muted">暂无该笔指正，点击查看完整详情</span>
              <span class="critique-open-arrow">详情 ›</span>
            </div>
          </button>
          <div v-if="!dayTrades.length" class="empty-box compact"><strong>这一天没有交易记录</strong></div>
        </div>
      </template>
    </n-modal>

    <TradeDetailDialog v-model:show="showDetail" :trade-id="detailTradeId" @reviewed="onTradeReviewed" />
  </section>
</template>
