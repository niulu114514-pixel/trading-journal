<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'
import { useJobsStore } from '../stores/jobs'
import ImageLightbox from './ImageLightbox.vue'
import { buildTvChartUrl, marketOpenBeijing } from '../lib/tv'
import type { TradeDetailData } from '../lib/trade-detail'
import { formatHoldDuration, resolveHoldSeconds } from '../lib/hold-duration'

type TradeDetail = TradeDetailData
interface CritiqueItem {
  trade_id: number
  verdict: 'good' | 'mixed' | 'mistake' | 'unclear'
  issues: string[]
  comment: string
}
interface DayReviewPayload {
  date: string
  review: { trades?: CritiqueItem[] } | null
  model?: string | null
  updated_at?: string
}

const props = defineProps<{
  show: boolean
  tradeId?: number | null
  /** 公开只读看板直接传入已加载的交易数据，不请求需要登录的详情/复盘接口。 */
  publicTrade?: TradeDetailData | null
  /** 公开看板 token：提供后自动拉取当日全部 K 线关联图（一天多张）。 */
  publicShareToken?: string
}>()
const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
  (event: 'reviewed', date: string): void
}>()

const message = useMessage()
const jobs = useJobsStore()
const loading = ref(false)
const singleAnalysisEnabled = ref(true)
const aiReviewEnabled = ref(true)
const failure = ref('')
const detail = ref<TradeDetail | null>(null)
// 从全局后台任务中心派生：刷新网页后若分析仍在后台执行，按钮自动恢复「分析中」状态。
const analyzing = computed(() =>
  Boolean(
    detail.value && !isPublic.value && jobs.isKindActive('discipline_review', detail.value.entry_time.slice(0, 10))
  )
)
const analyzingSingle = computed(() =>
  Boolean(detail.value && !isPublic.value && jobs.isKindActive('discipline_single_analysis', String(detail.value.id)))
)
const dayReview = ref<DayReviewPayload | null>(null)
let requestSeq = 0

const visible = computed({
  get: () => props.show,
  set: (value: boolean) => emit('update:show', value)
})
const isPublic = computed(() => Boolean(props.publicTrade))
const holdDurationText = computed(() => (detail.value ? formatHoldDuration(resolveHoldSeconds(detail.value)) : '—'))
const publicCharts = ref<string[]>([])
const chartImages = computed<string[]>(() => {
  const detailItem = detail.value
  if (!detailItem) return []
  let urls: string[] = []
  if (isPublic.value) {
    if (publicCharts.value.length) urls = [...publicCharts.value]
    else if (detailItem.daily_chart_image) urls = [detailItem.daily_chart_image]
    // 公开页只展示无需登录的 /i/ 公开图或完整外链，避免匿名访问 /api/image/* 出现裂图。
    return urls.filter((url) => url.startsWith('/i/') || /^https?:\/\//.test(url))
  }
  const links = detailItem.daily_chart_images
  if (Array.isArray(links) && links.length) {
    urls = links.map((item) => (typeof item === 'string' ? item : String(item?.image_url || ''))).filter(Boolean)
  } else if (detailItem.daily_chart_image) {
    urls = [detailItem.daily_chart_image]
  }
  return urls
})
function imageLabel(index: number): string {
  const links = detail.value?.daily_chart_images
  if (Array.isArray(links) && links[index] && typeof links[index] !== 'string') {
    const label = (links[index] as { label?: string | null }).label
    if (label) return label
  }
  return chartImages.value.length > 1 ? `K线 ${index + 1}` : ''
}
const showLightbox = ref(false)
const lightboxIndex = ref(0)
const detailTvMeta = computed(() => {
  const d = detail.value
  const dateStr = String(d?.entry_time || '').slice(0, 10)
  const symbol = d?.symbol || 'XAUUSD'
  return {
    url: buildTvChartUrl({ symbol, interval: '5min', date: dateStr }),
    open: marketOpenBeijing(symbol, dateStr)
  }
})
const detailTvUrl = computed(() => detailTvMeta.value.url)
const detailTvTitle = computed(
  () =>
    `跳转 TradingView 查看 ${detailTvMeta.value.open.dateTimeText} 开盘行情（北京时间），已复制开盘时间供 Alt+G 直达`
)
const lightboxImages = computed(() =>
  chartImages.value.map((url, index) => ({ url, label: imageLabel(index) || '当日 K 线' }))
)
function onTvLinkClick() {
  window.open(detailTvUrl.value, '_blank', 'noopener,noreferrer')
  const meta = detailTvMeta.value
  const text = meta.open.dateTimeText
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => {
        message.info(`已复制开盘时间 ${text}；若 TV 未自动定位，按 Alt+G → 粘贴 → 回车直达`, { duration: 7000 })
      },
      () => {
        message.info(`开盘时间（北京）：${text}；可在 TV 按 Alt+G 输入直达`, { duration: 6000 })
      }
    )
  } else {
    message.info(`开盘时间（北京）：${text}；可在 TV 按 Alt+G 输入直达`, { duration: 6000 })
  }
}

function openLightbox(index: number) {
  lightboxIndex.value = index
  showLightbox.value = true
}
const critique = computed<CritiqueItem | null>(() => {
  const id = detail.value?.id
  const list = dayReview.value?.review?.trades
  if (!id || !Array.isArray(list)) return null
  return list.find((item) => Number(item.trade_id) === Number(id)) || null
})

function formatRatio(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 4 })
}
function formatPrice(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 8 })
}
function money(value: number | null | undefined) {
  if (value === null || value === undefined) return '—'
  return `${Number(value) >= 0 ? '+' : ''}${Number(value).toFixed(2)}`
}
function formatTradeTime(value: unknown) {
  const text = String(value || '').trim()
  if (!text) return '—'
  const [date, clock = ''] = text.split(/[ T]/)
  return clock ? `${date} ${clock}` : date
}
function splitTimeframes(value: unknown) {
  return [
    ...new Set(
      String(value ?? '')
        .split(/[,，]/)
        .map((item) => item.trim())
        .filter(Boolean)
    )
  ].join(' / ')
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

async function loadCritique(date: string, seq: number) {
  try {
    const review = await api.get<DayReviewPayload>(`/discipline/reviews/${encodeURIComponent(date)}?optional=1`)
    if (seq === requestSeq) dayReview.value = review
  } catch {
    if (seq === requestSeq) dayReview.value = null
  }
}

async function loadDetail() {
  const seq = ++requestSeq
  detail.value = null
  dayReview.value = null
  publicCharts.value = []
  failure.value = ''
  if (props.show) void loadDisciplineSwitches()
  if (!props.show) return
  if (props.publicTrade) {
    detail.value = { ...props.publicTrade }
    loading.value = false
    if (props.publicShareToken) {
      try {
        const date = props.publicTrade.entry_time.slice(0, 10)
        const data = await api.get<{ charts?: Array<{ image_url: string }> }>(
          `/public/dashboard-shares/${encodeURIComponent(props.publicShareToken)}/daily-charts?date=${encodeURIComponent(date)}`
        )
        if (seq === requestSeq && data.charts) {
          publicCharts.value = data.charts.map((item) => item.image_url).filter(Boolean)
        }
      } catch {
        /* 拉取失败回退到交易行上的单图字段 */
      }
    }
    return
  }
  const id = props.tradeId
  if (!id) return
  loading.value = true
  try {
    const trade = await api.get<TradeDetail>(`/trades/${id}`)
    if (seq !== requestSeq) return
    detail.value = trade
    loading.value = false
    await loadCritique(trade.entry_time.slice(0, 10), seq)
  } catch (error) {
    if (seq !== requestSeq) return
    failure.value = error instanceof Error ? error.message : '交易详情加载失败'
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

async function loadDisciplineSwitches() {
  if (isPublic.value) return
  try {
    const data = await api.get<{ settings?: { single_analysis_enabled?: boolean; ai_review_enabled?: boolean } }>(
      '/discipline/settings'
    )
    if (data?.settings) {
      if (typeof data.settings.single_analysis_enabled === 'boolean')
        singleAnalysisEnabled.value = data.settings.single_analysis_enabled
      if (typeof data.settings.ai_review_enabled === 'boolean') aiReviewEnabled.value = data.settings.ai_review_enabled
    }
  } catch {
    // 读取失败保留默认开启
  }
}

async function analyzeSingleTrade() {
  if (!detail.value || analyzingSingle.value || !singleAnalysisEnabled.value) return
  const id = detail.value.id
  try {
    await jobs.startSingleAnalysis(id)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '提交单笔 AI 分析失败')
  }
}

async function analyzeDay() {
  if (!detail.value || analyzing.value) return
  const date = detail.value.entry_time.slice(0, 10)
  try {
    await jobs.startDisciplineReview(date)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '提交全天逐笔指正失败')
  }
}

watch(
  () => (detail.value ? jobs.lastCompletedByKey[`discipline_single_analysis:${detail.value.id}`] : undefined),
  (task) => {
    if (!task || !detail.value || task.targetId !== String(detail.value.id)) return
    const id = detail.value.id
    const date = detail.value.entry_time.slice(0, 10)
    const critique = task.result?.critique as CritiqueItem | undefined
    if (critique && Number(critique.trade_id) === Number(id)) {
      const prevTrades = Array.isArray(dayReview.value?.review?.trades) ? [...dayReview.value!.review!.trades!] : []
      const idx = prevTrades.findIndex((t) => Number(t.trade_id) === Number(id))
      if (idx >= 0) prevTrades[idx] = critique
      else prevTrades.push(critique)
      dayReview.value = {
        ...(dayReview.value || {}),
        date,
        review: { ...(dayReview.value?.review || {}), trades: prevTrades },
        updated_at: task.result?.updated_at || dayReview.value?.updated_at
      }
    } else {
      void loadCritique(date, requestSeq)
    }
    emit('reviewed', date)
  }
)

watch(
  () =>
    detail.value ? jobs.lastCompletedByKey[`discipline_review:${detail.value.entry_time.slice(0, 10)}`] : undefined,
  (task) => {
    if (!task || !detail.value) return
    const date = detail.value.entry_time.slice(0, 10)
    if (task.targetId !== date) return
    void loadCritique(date, requestSeq).then(() => emit('reviewed', date))
  }
)

watch(
  () => [props.show, props.tradeId, props.publicTrade, props.publicShareToken],
  () => void loadDetail(),
  { immediate: true }
)
</script>

<template>
  <n-modal v-model:show="visible" preset="card" title="交易详情" class="form-modal trade-detail-modal">
    <div v-if="loading" class="loading-center" style="min-height: 200px"><n-spin size="large" /></div>
    <div v-else-if="failure" class="empty-box compact">
      <strong>加载失败</strong>
      <p>{{ failure }}</p>
      <n-button size="small" @click="loadDetail">重试</n-button>
    </div>
    <div v-else-if="detail" class="trade-detail">
      <div class="wide symbol-strip">
        <span>品种与方向</span><strong>{{ detail.symbol }} · {{ detail.direction }} · {{ detail.lots }} 手</strong>
      </div>
      <div class="exec-card entry-card">
        <span class="exec-label">开仓</span>
        <strong class="exec-price">{{ formatPrice(detail.entry_price) }}</strong>
        <time class="exec-time">{{ formatTradeTime(detail.entry_time) }}</time>
      </div>
      <div class="exec-card exit-card">
        <span class="exec-label">平仓</span>
        <strong class="exec-price">{{ formatPrice(detail.exit_price) }}</strong>
        <time class="exec-time">{{ detail.exit_time ? formatTradeTime(detail.exit_time) : '未记录平仓时间' }}</time>
        <div v-if="holdDurationText !== '—'" class="exec-hold-line">
          持仓时长 <strong>{{ holdDurationText }}</strong>
        </div>
      </div>
      <div>
        <span>时间级别</span><strong>{{ splitTimeframes(detail.timeframe) || '—' }}</strong>
      </div>
      <div>
        <span>风险/回报比</span><strong>{{ formatRatio(detail.effective_rr ?? detail.risk_reward_ratio) }}</strong>
      </div>
      <div>
        <span>结果</span
        ><strong :class="Number(detail.return_amount) >= 0 ? 'positive' : 'negative'">{{
          money(detail.return_amount)
        }}</strong>
      </div>
      <div>
        <span>出场方式</span><strong>{{ detail.exit_type || '—' }}</strong>
      </div>

      <div v-if="!isPublic" class="wide ai-critique-card" :class="`verdict-${critique?.verdict || 'none'}`">
        <div class="ai-critique-head">
          <span>AI 逐笔指正</span>
          <div class="ai-critique-head-right">
            <n-tag v-if="critique" size="small" :type="critiqueType(critique.verdict)" round>{{
              critiqueLabel(critique.verdict)
            }}</n-tag>
            <n-button
              size="small"
              type="primary"
              secondary
              class="single-analyze-btn"
              :loading="analyzingSingle"
              :disabled="!singleAnalysisEnabled || !detail"
              title="只针对当前这一笔交易进行 AI 分析"
              @click="analyzeSingleTrade"
              >立即分析</n-button
            >
          </div>
        </div>
        <template v-if="critique">
          <div v-if="critique.issues.length" class="ai-critique-issues">
            <span v-for="issue in critique.issues" :key="issue">{{ issue }}</span>
          </div>
          <p>{{ critique.comment || '暂无补充点评' }}</p>
          <small v-if="dayReview?.updated_at" class="ai-critique-time">{{ dayReview.updated_at }} 生成</small>
        </template>
        <div v-else class="ai-critique-empty">
          <p>
            {{
              singleAnalysisEnabled
                ? '这笔交易还没有 AI 逐笔指正，可点上方「立即分析」单独分析本笔。'
                : '单笔立即分析已在「设置 → 纪律复盘」中关闭。'
            }}
          </p>
          <n-button size="small" secondary :loading="analyzing" :disabled="!aiReviewEnabled" @click="analyzeDay"
            >分析全天逐笔指正</n-button
          >
        </div>
      </div>

      <div class="wide">
        <span>交易逻辑</span>
        <p>{{ detail.trade_logic || '—' }}</p>
      </div>
      <div class="wide">
        <span>复盘反馈</span>
        <p>{{ detail.review || '—' }}</p>
      </div>
      <div v-if="chartImages.length" class="detail-image detail-image-multi">
        <div class="detail-image-hint">
          当日 K 线 · 共 {{ chartImages.length }} 张 ·
          {{ chartImages.length > 1 ? '点击任意大图后左右滑动切换' : '点击看大图' }}
        </div>
        <div class="detail-image-grid" :class="{ single: chartImages.length === 1 }">
          <figure
            v-for="(item, index) in chartImages"
            :key="`${item}-${index}`"
            class="detail-image-cell"
            role="button"
            tabindex="0"
            :aria-label="`放大查看第 ${index + 1} 张 K 线图`"
            @click="openLightbox(index)"
            @keydown.enter.prevent="openLightbox(index)"
          >
            <img
              :src="item"
              class="detail-image-img"
              loading="lazy"
              :alt="`${detail.entry_time?.slice(0, 10)} K线走势 ${index + 1}`"
            />
            <figcaption v-if="imageLabel(index)" class="detail-image-caption">{{ imageLabel(index) }}</figcaption>
          </figure>
        </div>
      </div>
      <div v-if="detail" class="wide tv-jump-bar">
        <span class="tv-jump-tip">查看 {{ detail.symbol }} 当天开盘行情（{{ detailTvMeta.open.desc }} 北京）</span>
        <a
          class="tv-jump-link"
          :href="detailTvUrl"
          target="_blank"
          rel="noopener noreferrer"
          :title="detailTvTitle"
          data-testid="tv-open-day-link"
          @click.prevent="onTvLinkClick"
        >
          TradingView 在线行情 ↗
        </a>
      </div>
    </div>
  </n-modal>
  <ImageLightbox v-model:show="showLightbox" :images="lightboxImages" :start-index="lightboxIndex" />
</template>
