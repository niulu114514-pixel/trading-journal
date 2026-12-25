<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'

interface TradeDetail {
  id: number
  symbol: string
  code?: string | null
  direction: string
  lots: number
  entry_time: string
  exit_time?: string | null
  entry_price?: number | null
  exit_price?: number | null
  timeframe: string
  trade_type?: string | null
  market_cycle?: string | null
  patterns?: string | null
  exit_type?: string | null
  return_amount?: number | null
  risk_reward_ratio?: number | null
  effective_rr?: number | null
  result?: string | null
  trade_logic?: string | null
  review?: string | null
  daily_chart_image?: string | null
}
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

const props = defineProps<{ show: boolean; tradeId: number | null }>()
const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
  (event: 'reviewed', date: string): void
}>()

const message = useMessage()
const loading = ref(false)
const analyzing = ref(false)
const failure = ref('')
const detail = ref<TradeDetail | null>(null)
const dayReview = ref<DayReviewPayload | null>(null)
let requestSeq = 0

const visible = computed({
  get: () => props.show,
  set: (value: boolean) => emit('update:show', value)
})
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
  return '数据不足'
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
  const id = props.tradeId
  const seq = ++requestSeq
  detail.value = null
  dayReview.value = null
  failure.value = ''
  if (!id || !props.show) return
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

async function analyzeDay() {
  if (!detail.value || analyzing.value) return
  const date = detail.value.entry_time.slice(0, 10)
  analyzing.value = true
  try {
    dayReview.value = await api.post<DayReviewPayload>('/discipline/reviews', { date })
    emit('reviewed', date)
    message.success('当日逐笔指正已生成')
  } catch (error) {
    message.error(error instanceof Error ? error.message : '生成逐笔指正失败')
  } finally {
    analyzing.value = false
  }
}

watch(
  () => [props.show, props.tradeId],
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

      <div class="wide ai-critique-card" :class="`verdict-${critique?.verdict || 'none'}`">
        <div class="ai-critique-head">
          <span>AI 逐笔指正</span>
          <n-tag v-if="critique" size="small" :type="critiqueType(critique.verdict)" round>{{
            critiqueLabel(critique.verdict)
          }}</n-tag>
        </div>
        <template v-if="critique">
          <div v-if="critique.issues.length" class="ai-critique-issues">
            <span v-for="issue in critique.issues" :key="issue">{{ issue }}</span>
          </div>
          <p>{{ critique.comment || '暂无补充点评' }}</p>
          <small v-if="dayReview?.updated_at" class="ai-critique-time">{{ dayReview.updated_at }} 生成</small>
        </template>
        <div v-else class="ai-critique-empty">
          <p>这笔交易还没有 AI 逐笔指正。</p>
          <n-button size="small" type="primary" secondary :loading="analyzing" @click="analyzeDay"
            >生成本日逐笔指正</n-button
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
      <div v-if="detail.daily_chart_image" class="detail-image">
        <n-image
          :src="detail.daily_chart_image"
          :preview-src="detail.daily_chart_image"
          width="100%"
          object-fit="contain"
          show-toolbar-tooltip
          :img-props="{ alt: `${detail.entry_time?.slice(0, 10)} 全天K线走势` }"
        /><span class="detail-image-hint"
          >{{ detail.daily_chart_image ? '当日全部交易共用 · ' : '' }}点击图片放大查看</span
        >
      </div>
    </div>
  </n-modal>
</template>
