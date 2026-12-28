<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useMessage, useDialog } from 'naive-ui'
import { api } from '../services/api'
import { useJobsStore } from '../stores/jobs'
import { formatHoldDuration } from '../lib/hold-duration'
import DisciplineOverview from './DisciplineOverview.vue'
import DisciplineCritiqueCalendar from './DisciplineCritiqueCalendar.vue'

interface ReviewTrade {
  id: number
  symbol: string
  direction: string
  entry_time: string
  exit_time: string | null
  entry_price: number | null
  exit_price: number | null
  lots: number | null
  return_amount: number | null
  result: string | null
  review: string | null
}
interface DailySummary {
  total: number
  closed: number
  pending: number
  wins: number
  losses: number
  flats: number
  net: number
  win_rate: number
  payoff: number | null
  total_lots: number
  max_loss_streak: number
  after_loss_lot_increase: number
  max_trades_60m: number
  avg_hold_seconds?: number | null
  min_hold_seconds?: number | null
}
interface ReviewProblem {
  title: string
  severity: 'high' | 'medium' | 'low'
  trade_ids: number[]
  detail: string
  fix: string
}
interface ReviewTradeItem {
  trade_id: number
  verdict: 'good' | 'mixed' | 'mistake' | 'unclear'
  issues: string[]
  comment: string
}
interface RuleCheckItem {
  rule: string
  status: 'kept' | 'broken' | 'partial' | 'unknown'
  trade_ids: number[]
  note: string
}
interface DisciplineReview {
  summary: string
  verdict: string
  problems: ReviewProblem[]
  trades: ReviewTradeItem[]
  tomorrow_rules: string[]
  rule_checks?: RuleCheckItem[]
  rule_check_source_date?: string
  cooling_line: string
}
interface ReviewData {
  date: string
  status: string
  summary: string
  verdict: string
  review: DisciplineReview | null
  markdown: string
  model: string | null
  data_source: string | null
  kline_meta: { provider?: string; warnings?: string[]; symbols?: Record<string, any> }
  note_memo_id: string | null
  note_url: string | null
  note_uploaded_at: string | null
  note_error: string | null
  is_partial?: boolean
  is_fallback?: boolean
  ai_error?: string | null
  verdict_counts?: { good: number; mixed: number; mistake: number; unclear: number }
  updated_at: string
}
interface ServiceHealth {
  ok: boolean
  configured: boolean
  detail: string
  latency_ms: number
}
interface ServiceStatusPayload {
  market: ServiceHealth
  yaf_note: ServiceHealth
  checked_at: string
  cached: boolean
}
interface ContextPayload {
  date: string
  today: string
  trades: ReviewTrade[]
  summary: DailySummary
  review: ReviewData | null
  recent: Array<{
    trade_date: string
    verdict: string
    summary: string
    model: string | null
    note_memo_id: string | null
    is_partial?: boolean
    is_fallback?: boolean
  }>
  config: { market: boolean; yaf_note: boolean }
}

const message = useMessage()
const dialog = useDialog()
const jobs = useJobsStore()

function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

const today = ref(beijingToday())
const date = ref(today.value)
const loading = ref(false)
// 分析状态直接读取全局后台任务中心：刷新网页后任务仍在跑时按钮依然保持加载中，不会误以为任务丢了。
const analyzing = computed(() => jobs.isKindActive('discipline_review', date.value))
const uploadingNote = computed(() => jobs.isKindActive('discipline_upload_note', date.value))
const analyzeStageText = computed(
  () =>
    jobs.activeTaskFor('discipline_review', date.value)?.stage || '正在拉取 K 线并调用 AI 分析（后台执行，刷新不中断）…'
)
const serviceStatus = ref<ServiceStatusPayload | null>(null)
const statusLoading = ref(false)
let statusSeq = 0
const context = ref<ContextPayload | null>(null)
const failure = ref('')
const overviewRefresh = ref(0)
let initialDateResolved = false

const summary = computed(() => context.value?.summary)
const trades = computed(() => context.value?.trades || [])
const review = computed(() => context.value?.review || null)
const hasTrades = computed(() => trades.value.length > 0)
const tradeMap = computed(() => new Map(trades.value.map((trade) => [trade.id, trade])))
const recent = computed(() => context.value?.recent || [])
const avgHoldText = computed(() => formatHoldDuration(summary.value?.avg_hold_seconds))
const minHoldText = computed(() => formatHoldDuration(summary.value?.min_hold_seconds))
function reviewTagType(item: ReviewData): 'success' | 'warning' | 'error' | 'default' {
  if (item.is_fallback) return 'warning'
  if (item.is_partial) return 'default'
  return verdictType(item.verdict)
}
function reviewTagLabel(item: ReviewData): string {
  if (item.is_fallback) return '规则兜底'
  if (item.is_partial) return '部分指正'
  return verdictLabel(item.verdict)
}

function servicePill(kind: 'market' | 'yaf_note') {
  const label = kind === 'yaf_note' ? '笔记' : '行情'
  if (statusLoading.value && !serviceStatus.value) {
    return { cls: '', text: `${label}：检测中…`, title: '正在真实请求服务检测连接状态' }
  }
  const item = serviceStatus.value?.[kind]
  if (!item) return { cls: 'warn', text: `${label}：点击检测`, title: '点击检测真实连接状态' }
  if (item.ok) return { cls: 'ok', text: `${label}：已连接`, title: `${item.detail} · 点击重新检测` }
  if (!item.configured) return { cls: 'warn', text: `${label}：未配置`, title: `${item.detail} · 点击重新检测` }
  return { cls: 'err', text: `${label}：连接异常`, title: `${item.detail} · 点击重新检测` }
}
const notePill = computed(() => servicePill('yaf_note'))
const marketPill = computed(() => servicePill('market'))

async function loadServiceStatus(refresh = false) {
  if (statusLoading.value && !refresh) return
  const seq = ++statusSeq
  statusLoading.value = true
  try {
    const data = await api.get<ServiceStatusPayload>(`/discipline/service-status${refresh ? '?refresh=1' : ''}`)
    if (seq === statusSeq) serviceStatus.value = data
  } catch (error) {
    if (seq === statusSeq) {
      const detail = error instanceof Error ? error.message : '状态检测接口请求失败'
      serviceStatus.value = {
        market: { ok: false, configured: true, detail, latency_ms: 0 },
        yaf_note: { ok: false, configured: true, detail, latency_ms: 0 },
        checked_at: new Date().toISOString(),
        cached: false
      }
    }
  } finally {
    if (seq === statusSeq) statusLoading.value = false
  }
}

function money(value: number | null | undefined) {
  if (value === null || value === undefined) return '—'
  const number = Number(value)
  return `${number >= 0 ? '+' : ''}${number.toFixed(2)}`
}
function pnlClass(value: number | null | undefined) {
  const number = Number(value || 0)
  return number > 0 ? 'positive' : number < 0 ? 'negative' : ''
}
function verdictLabel(value: string) {
  if (value === '合规') return '合规'
  if (value === '较差') return '较差'
  if (value === '一般') return '一般'
  return '待判断'
}
function verdictType(value: string): 'success' | 'warning' | 'error' | 'default' {
  if (value === '合规') return 'success'
  if (value === '较差') return 'error'
  if (value === '一般') return 'warning'
  return 'default'
}
function tradeVerdictLabel(value: ReviewTradeItem['verdict']) {
  if (value === 'good') return '合规'
  if (value === 'mixed') return '有瑕疵'
  if (value === 'mistake') return '错误'
  return '数据不足'
}
function tradeVerdictType(value: ReviewTradeItem['verdict']): 'success' | 'warning' | 'error' | 'default' {
  if (value === 'good') return 'success'
  if (value === 'mixed') return 'warning'
  if (value === 'mistake') return 'error'
  return 'default'
}
function severityLabel(value: string) {
  return value === 'high' ? '高' : value === 'medium' ? '中' : '低'
}
function severityType(value: string): 'error' | 'warning' | 'default' {
  return value === 'high' ? 'error' : value === 'medium' ? 'warning' : 'default'
}
function clock(value: string | null | undefined) {
  const text = String(value || '')
  return text.includes(' ') ? text.slice(11, 19) : text || '—'
}
function selectDate(next: string) {
  if (!next) return
  date.value = next
}

// 日历弹窗内重新生成逐笔指正后，同步刷新上方当日复盘卡片与降温/记忆模块。
function onCalendarReviewed() {
  void load()
  overviewRefresh.value += 1
}

async function load() {
  loading.value = true
  failure.value = ''
  try {
    const data = await api.get<ContextPayload>(`/discipline/context?date=${encodeURIComponent(date.value)}`)
    context.value = data
    // 默认打开时：如果今天还没录入交易，自动切到最近有复盘的交易日期，避免“重新分析”点到空日期。
    if (!initialDateResolved) {
      initialDateResolved = true
      const fallback = data.recent[0]?.trade_date
      if (!data.trades.length && fallback && fallback !== date.value) {
        date.value = fallback
        return
      }
    }
  } catch (error) {
    failure.value = error instanceof Error ? error.message : '加载失败'
  } finally {
    loading.value = false
  }
}

async function analyze(skipConfirm = false) {
  if (analyzing.value) return
  if (!hasTrades.value) return message.warning('这一天还没有交易记录')
  if (review.value && !skipConfirm) {
    const confirmed = await new Promise<boolean>((resolve) => {
      dialog.info({
        title: '重新分析这一天？',
        content:
          '任务会在服务端后台执行，刷新或离开网页都不会中断。若复盘有变化，会自动上传新版笔记并删除 YAF 旧版笔记（先传新版再删旧版）。',
        positiveText: '后台分析',
        negativeText: '取消',
        onPositiveClick: () => resolve(true),
        onNegativeClick: () => resolve(false),
        onClose: () => resolve(false),
        onMaskClick: () => resolve(false)
      })
    })
    if (!confirmed) return
  }
  failure.value = ''
  try {
    await jobs.startDisciplineReview(date.value)
  } catch (error) {
    failure.value = error instanceof Error ? error.message : '提交后台分析失败'
    message.error(failure.value)
  }
}

async function retryUpload() {
  if (uploadingNote.value) return
  try {
    await jobs.startUploadNote(date.value)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '上传笔记失败')
  }
}

watch(
  () => jobs.lastCompletedByKey[`discipline_review:${date.value}`],
  (task) => {
    if (!task || task.targetId !== date.value) return
    void load()
    overviewRefresh.value += 1
    void loadServiceStatus(Boolean(task.result?.note_upload_failed || task.result?.note_warning))
  }
)
watch(
  () => jobs.lastCompletedByKey[`discipline_upload_note:${date.value}`],
  (task) => {
    if (!task || task.targetId !== date.value) return
    void load()
    overviewRefresh.value += 1
  }
)

const disciplineSettings = reactive({
  ai_review_enabled: true,
  single_analysis_enabled: true,
  auto_upload_note: true,
  module_index_enabled: true,
  calendar_enabled: true,
  cooling_enabled: true,
  errors_enabled: true,
  recent_enabled: true,
  memory_enabled: true,
  label_enabled: true,
  auto_mistake_tags_enabled: true
})
const overviewEnabledModules = computed(() => ({
  cooling: disciplineSettings.cooling_enabled,
  errors: disciplineSettings.errors_enabled,
  recent: disciplineSettings.recent_enabled,
  memory: disciplineSettings.memory_enabled,
  label: disciplineSettings.label_enabled
}))
function ruleCheckMeta(status: string): { label: string; type: 'success' | 'error' | 'warning' | 'default' } {
  if (status === 'kept') return { label: '已遵守', type: 'success' }
  if (status === 'broken') return { label: '违反', type: 'error' }
  if (status === 'partial') return { label: '部分违反', type: 'warning' }
  return { label: '待核对', type: 'default' }
}

async function loadDisciplineSettings() {
  try {
    const data = await api.get<{ settings: Partial<typeof disciplineSettings> }>('/discipline/settings')
    if (data?.settings) Object.assign(disciplineSettings, data.settings)
  } catch {
    // 读取设置失败时保持默认开启，不影响复盘浏览
  }
}

onMounted(() => {
  void load()
  void loadServiceStatus()
  void loadDisciplineSettings()
})
watch(date, () => void load())
</script>

<template>
  <div class="discipline-panel">
    <div id="disc-daily-review" class="discipline-daily-wrap">
      <div class="panel discipline-toolbar">
        <div class="discipline-intro">
          <strong>纪律复盘</strong>
          <p>
            AI 会分析当天全部交易，并拉取当天及前两天的 1 分钟 K 线作为背景来指正执行问题。K
            线只在分析时临时使用，不保存到数据库；分析完成后自动上传到笔记
            <code>#交易日志/纪律复盘</code> 方便阅读。
          </p>
          <div class="discipline-config">
            <button
              type="button"
              class="discipline-pill status-pill note-status-pill"
              :class="notePill.cls"
              :title="notePill.title"
              @click="loadServiceStatus(true)"
            >
              <i class="status-dot" aria-hidden="true"></i>{{ notePill.text }}
            </button>
            <button
              type="button"
              class="discipline-pill status-pill market-status-pill"
              :class="marketPill.cls"
              :title="marketPill.title"
              @click="loadServiceStatus(true)"
            >
              <i class="status-dot" aria-hidden="true"></i>{{ marketPill.text }}
            </button>
          </div>
        </div>
        <div class="discipline-controls">
          <label>
            <span>复盘日期</span>
            <input v-model="date" class="native-input" type="date" :max="today" aria-label="选择复盘日期" />
          </label>
          <n-button
            type="primary"
            :loading="analyzing"
            :disabled="loading || !hasTrades || !disciplineSettings.ai_review_enabled"
            @click="analyze()"
          >
            {{ review && !review.is_partial ? '重新分析' : '分析这一天' }}
          </n-button>
        </div>
        <p v-if="!disciplineSettings.ai_review_enabled" class="ai-disabled-hint">
          AI 纪律复盘已在「设置 → 纪律复盘」中关闭，开启后才能生成分析。
        </p>
        <div v-if="recent.length" class="discipline-history">
          <span>已有复盘</span>
          <button
            v-for="item in recent.slice(0, 8)"
            :key="item.trade_date"
            type="button"
            :class="{ active: item.trade_date === date }"
            @click="selectDate(item.trade_date)"
          >
            {{ item.trade_date.slice(5) }}
          </button>
        </div>
      </div>

      <div v-if="loading" class="loading-center" style="min-height: 220px"><n-spin size="large" /></div>
      <template v-else>
        <div v-if="failure" class="discipline-error panel">{{ failure }}</div>

        <div v-if="review && analyzing" class="panel discipline-analyzing">
          <n-spin size="small" /><span>{{ analyzeStageText }}</span>
        </div>

        <template v-if="summary">
          <div class="discipline-stats">
            <div class="panel">
              <span>当日交易</span><strong>{{ summary.total }}</strong
              ><small>已出结果 {{ summary.closed }} · 待定 {{ summary.pending }}</small>
            </div>
            <div class="panel">
              <span>净盈亏</span><strong :class="pnlClass(summary.net)">{{ money(summary.net) }}</strong
              ><small>胜 {{ summary.wins }} / 负 {{ summary.losses }} / 平 {{ summary.flats }}</small>
            </div>
            <div class="panel">
              <span>胜率</span><strong>{{ summary.win_rate }}%</strong><small>已出结果交易口径</small>
            </div>
            <div class="panel">
              <span>盈亏比（利润因子）</span><strong>{{ summary.payoff === null ? '—' : summary.payoff }}</strong
              ><small>总盈利 ÷ 总亏损</small>
            </div>
            <div class="panel">
              <span>总手数</span><strong>{{ summary.total_lots }}</strong
              ><small>连亏 {{ summary.max_loss_streak }} 笔 · 亏后加码 {{ summary.after_loss_lot_increase }} 次</small>
            </div>
            <div class="panel discipline-hold-card" title="按已出平仓时间的交易计算平均与最短持仓时长（精确到秒）">
              <span>平均持仓时长</span><strong>{{ avgHoldText }}</strong
              ><small :title="`最短持仓 ${minHoldText}`">最短 {{ minHoldText }}</small>
            </div>
          </div>
        </template>

        <div v-if="!hasTrades" class="panel empty-box discipline-empty">
          <strong>这一天没有交易记录</strong>
          <p>换一个日期，或者先去交易记录里录入当天的交易。</p>
        </div>

        <template v-else-if="review && review.review">
          <div class="panel discipline-result-head">
            <div class="discipline-verdict">
              <div class="discipline-verdict-row">
                <n-tag :type="reviewTagType(review)" size="medium" round :bordered="false">{{
                  reviewTagLabel(review)
                }}</n-tag>
                <a
                  v-if="review.note_url"
                  class="discipline-review-title"
                  :href="review.note_url"
                  target="_blank"
                  rel="noopener noreferrer"
                  title="在新标签页打开 YAF 纪律复盘笔记"
                >
                  <strong>{{ date }} 纪律复盘</strong><span class="discipline-review-ext" aria-hidden="true">↗</span>
                </a>
                <strong v-else>{{ date }} 纪律复盘</strong>
              </div>
              <small class="discipline-verdict-meta"
                >{{ review.updated_at }} · {{ review.is_fallback ? '本地规则统计（非 AI）' : review.model || 'AI' }} ·
                {{ review.data_source || '无行情数据' }}</small
              >
              <div v-if="review.verdict_counts && !review.is_partial && !review.is_fallback" class="verdict-breakdown">
                逐笔分布：合规 {{ review.verdict_counts.good }} · 有瑕疵 {{ review.verdict_counts.mixed }} · 失误
                {{ review.verdict_counts.mistake
                }}<template v-if="review.verdict_counts.unclear">
                  · 待核实 {{ review.verdict_counts.unclear }}</template
                >
              </div>
            </div>
            <div class="discipline-note-state">
              <template v-if="review.note_memo_id">
                <a
                  v-if="review.note_url"
                  class="discipline-note-link"
                  :href="review.note_url"
                  target="_blank"
                  rel="noopener noreferrer"
                  title="在新标签页打开 YAF 笔记"
                >
                  <n-tag type="success" :bordered="false">已上传到笔记</n-tag>
                </a>
                <n-tag v-else type="success" :bordered="false">已上传到笔记</n-tag>
                <small>标签 #交易日志/纪律复盘</small>
              </template>
              <template v-else>
                <n-tag type="warning" :bordered="false">尚未上传笔记</n-tag>
                <small v-if="review.note_error">{{ review.note_error }}</small>
                <n-button size="small" :loading="uploadingNote" @click="retryUpload">重新上传笔记</n-button>
              </template>
            </div>
          </div>

          <div
            v-if="review.review.rule_checks && review.review.rule_checks.length"
            class="panel discipline-rule-checks"
          >
            <div class="rule-checks-head">
              <h3>昨日规则今日验收</h3>
              <small>{{
                review.review.rule_check_source_date
                  ? `对照 ${review.review.rule_check_source_date} 定下的规则逐条核对`
                  : '对照上一交易日定下的规则逐条核对'
              }}</small>
            </div>
            <ul class="rule-check-list">
              <li v-for="(item, index) in review.review.rule_checks" :key="index" class="rule-check-item">
                <div class="rule-check-top">
                  <n-tag size="small" :type="ruleCheckMeta(item.status).type" :bordered="false" round>
                    {{ ruleCheckMeta(item.status).label }}
                  </n-tag>
                  <strong>{{ item.rule }}</strong>
                </div>
                <p v-if="item.note">{{ item.note }}</p>
                <div v-if="item.trade_ids.length" class="rule-check-ids">
                  <span v-for="id in item.trade_ids" :key="id">#{{ id }}</span>
                </div>
              </li>
            </ul>
          </div>

          <n-alert
            v-if="review.is_fallback"
            type="warning"
            :bordered="false"
            class="discipline-fallback-alert"
            title="本次 AI 未成功完成，以下不是 AI 评级"
          >
            <div class="alert-inline-row">
              <span>
                {{ review.ai_error || 'AI 接口超时或未返回有效内容' }}。当前展示本地规则统计供参考，未自动上传或覆盖 YAF
                笔记。
              </span>
              <n-button size="small" type="warning" secondary :loading="analyzing" @click="analyze(true)">
                重新 AI 分析
              </n-button>
            </div>
          </n-alert>
          <n-alert
            v-else-if="review.is_partial"
            type="info"
            :bordered="false"
            class="discipline-fallback-alert"
            title="当前仅为单笔 AI 指正，尚未做整日评级"
          >
            已有
            {{ review.review?.trades?.length || 0 }} 笔单笔点评。点击右上角「分析这一天」即可生成完整的整日纪律复盘。
          </n-alert>

          <div class="panel discipline-summary">
            <h3>{{ review.is_fallback ? '规则统计概览' : '今日结论' }}</h3>
            <p>{{ review.review.summary }}</p>
            <div v-if="review.review.cooling_line" class="cooling-line">
              <span>降温提醒</span>
              <strong>{{ review.review.cooling_line }}</strong>
            </div>
          </div>

          <div v-if="review.review.problems.length" class="discipline-problems">
            <article v-for="(problem, index) in review.review.problems" :key="index" class="panel discipline-problem">
              <div class="problem-head">
                <span class="problem-index">{{ index + 1 }}</span>
                <h3>{{ problem.title }}</h3>
                <n-tag size="small" :type="severityType(problem.severity)" :bordered="false">{{
                  severityLabel(problem.severity)
                }}</n-tag>
              </div>
              <div v-if="problem.trade_ids.length" class="problem-ids">
                <span v-for="id in problem.trade_ids" :key="id">#{{ id }}</span>
              </div>
              <p v-if="problem.detail"><b>证据</b>{{ problem.detail }}</p>
              <p v-if="problem.fix"><b>改法</b>{{ problem.fix }}</p>
            </article>
          </div>

          <div v-if="review.review.tomorrow_rules.length" class="panel discipline-rules">
            <h3>明日规则</h3>
            <ul>
              <li v-for="(rule, index) in review.review.tomorrow_rules" :key="index">{{ rule }}</li>
            </ul>
          </div>
        </template>

        <div v-else-if="hasTrades && !review" class="panel discipline-prompt">
          <n-spin v-if="analyzing" size="small" />
          <div>
            <strong>{{ analyzing ? '正在分析…' : '这一天还没做纪律复盘' }}</strong>
            <p>
              {{
                analyzing
                  ? '正在拉取当天及前两天的 1 分钟 K 线，并让 AI 逐笔指正今天的问题，通常需要 10–30 秒。'
                  : `当天有 ${summary?.total || 0} 笔交易，点击“分析这一天”生成复盘；完成后会自动保存到笔记。`
              }}
            </p>
          </div>
        </div>
      </template>
      <DisciplineCritiqueCalendar
        v-if="disciplineSettings.calendar_enabled"
        :refresh-key="overviewRefresh"
        @reviewed="onCalendarReviewed"
      />
    </div>

    <div class="discipline-secondary">
      <DisciplineOverview
        :date="date"
        :reviewing="analyzing"
        :refresh-key="overviewRefresh"
        :module-index-enabled="disciplineSettings.module_index_enabled"
        :auto-mistake-tags-enabled="disciplineSettings.auto_mistake_tags_enabled"
        :enabled-modules="overviewEnabledModules"
        @reanalyze="analyze()"
      />
    </div>
  </div>
</template>
