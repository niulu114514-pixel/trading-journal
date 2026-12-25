<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useMessage, useDialog } from 'naive-ui'
import { api } from '../services/api'
import DisciplineOverview from './DisciplineOverview.vue'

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
interface DisciplineReview {
  summary: string
  verdict: string
  problems: ReviewProblem[]
  trades: ReviewTradeItem[]
  tomorrow_rules: string[]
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
  note_uploaded_at: string | null
  note_error: string | null
  updated_at: string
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
  }>
  config: { market: boolean; yaf_note: boolean }
}

const message = useMessage()
const dialog = useDialog()

function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

const today = ref(beijingToday())
const date = ref(today.value)
const loading = ref(false)
const analyzing = ref(false)
const uploadingNote = ref(false)
const context = ref<ContextPayload | null>(null)
const failure = ref('')
const overviewRefresh = ref(0)
type OverviewExpose = {
  openSection: (key: 'cooling' | 'errors' | 'recent' | 'memory' | 'label') => void
  setAllSections: (open: boolean) => void
}
const overviewRef = ref<OverviewExpose | null>(null)
const showAllReviewTrades = ref(false)
const reviewTradeItems = computed(() => review.value?.review?.trades || [])
const visibleReviewTrades = computed(() =>
  showAllReviewTrades.value ? reviewTradeItems.value : reviewTradeItems.value.slice(0, 5)
)
function scrollToDaily() {
  document.getElementById('disc-daily-review')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}
let initialDateResolved = false

const summary = computed(() => context.value?.summary)
const trades = computed(() => context.value?.trades || [])
const review = computed(() => context.value?.review || null)
const hasTrades = computed(() => trades.value.length > 0)
const tradeMap = computed(() => new Map(trades.value.map((trade) => [trade.id, trade])))
const recent = computed(() => context.value?.recent || [])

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
        content: '将重新拉取 K 线并调用 AI；如果结果有变化，会在笔记里新增一条最新版本（笔记接口不支持覆盖旧笔记）。',
        positiveText: '重新分析',
        negativeText: '取消',
        onPositiveClick: () => resolve(true),
        onNegativeClick: () => resolve(false),
        onClose: () => resolve(false),
        onMaskClick: () => resolve(false)
      })
    })
    if (!confirmed) return
  }
  analyzing.value = true
  failure.value = ''
  try {
    await api.post<ReviewData>('/discipline/reviews', { date: date.value })
    await load()
    overviewRefresh.value += 1
    showAllReviewTrades.value = false
    const failedNote = context.value?.review?.note_error
    if (context.value?.review?.note_memo_id) message.success('AI 复盘完成，已上传到笔记')
    else if (failedNote) message.warning('AI 复盘完成，但笔记上传失败：' + failedNote)
    else message.success('AI 复盘完成')
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'AI 分析失败'
    message.error(failure.value)
  } finally {
    analyzing.value = false
  }
}

async function retryUpload() {
  if (uploadingNote.value) return
  uploadingNote.value = true
  try {
    await api.post(`/discipline/reviews/${encodeURIComponent(date.value)}/upload-note`, {})
    await load()
    overviewRefresh.value += 1
    message.success('已上传到笔记')
  } catch (error) {
    message.error(error instanceof Error ? error.message : '上传笔记失败')
  } finally {
    uploadingNote.value = false
  }
}

onMounted(load)
watch(date, () => {
  showAllReviewTrades.value = false
  void load()
})
</script>

<template>
  <div class="discipline-panel">
    <nav class="panel discipline-jump-bar" aria-label="纪律复盘快捷跳转">
      <button type="button" class="jump-primary" @click="scrollToDaily">当日复盘</button>
      <button type="button" @click="overviewRef?.openSection('cooling')">降温卡</button>
      <button type="button" @click="overviewRef?.openSection('errors')">错误档案</button>
      <button type="button" @click="overviewRef?.openSection('recent')">近期错误</button>
      <button type="button" @click="overviewRef?.openSection('memory')">AI 记忆</button>
      <button type="button" @click="overviewRef?.openSection('label')">历史补标</button>
    </nav>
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
            <span class="discipline-pill" :class="context?.config.yaf_note ? 'ok' : 'warn'">{{
              context?.config.yaf_note ? '笔记：已连接' : '笔记：未配置'
            }}</span>
            <span class="discipline-pill" :class="context?.config.market ? 'ok' : 'warn'">{{
              context?.config.market ? '行情：FX 行情 MCP' : '行情：未配置'
            }}</span>
            <span class="discipline-pill">K 线不落库</span>
          </div>
        </div>
        <div class="discipline-controls">
          <label>
            <span>复盘日期</span>
            <input v-model="date" class="native-input" type="date" :max="today" aria-label="选择复盘日期" />
          </label>
          <n-button type="primary" :loading="analyzing" :disabled="loading || !hasTrades" @click="analyze()">
            {{ review ? '重新分析' : '分析这一天' }}
          </n-button>
        </div>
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
          <n-spin size="small" /><span>正在重新拉取 K 线并调用 AI 分析，请稍候…</span>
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
          </div>
        </template>

        <div v-if="!hasTrades" class="panel empty-box discipline-empty">
          <strong>这一天没有交易记录</strong>
          <p>换一个日期，或者先去交易记录里录入当天的交易。</p>
        </div>

        <template v-else-if="review && review.review">
          <div class="panel discipline-result-head">
            <div class="discipline-verdict">
              <n-tag :type="verdictType(review.verdict)" size="large" round>{{ verdictLabel(review.verdict) }}</n-tag>
              <div>
                <strong>{{ date }} 纪律复盘</strong>
                <small
                  >{{ review.updated_at }} · {{ review.model || 'AI' }} ·
                  {{ review.data_source || '无行情数据' }}</small
                >
              </div>
            </div>
            <div class="discipline-note-state">
              <template v-if="review.note_memo_id">
                <n-tag type="success" :bordered="false">已上传到笔记</n-tag>
                <small>标签 #交易日志/纪律复盘</small>
              </template>
              <template v-else>
                <n-tag type="warning" :bordered="false">尚未上传笔记</n-tag>
                <small v-if="review.note_error">{{ review.note_error }}</small>
                <n-button size="small" :loading="uploadingNote" @click="retryUpload">重新上传笔记</n-button>
              </template>
            </div>
          </div>

          <div v-if="review.kline_meta?.warnings?.length" class="discipline-warnings">
            <span v-for="(warning, index) in review.kline_meta.warnings" :key="index">· {{ warning }}</span>
          </div>

          <div class="panel discipline-summary">
            <h3>今日结论</h3>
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

          <div v-if="review.review.trades.length" class="panel discipline-trades">
            <div class="panel-head">
              <div>
                <h3>逐笔指正</h3>
                <span class="subtle">共 {{ review.review.trades.length }} 笔</span>
              </div>
              <n-button
                v-if="review.review.trades.length > 5"
                size="small"
                quaternary
                type="primary"
                @click="showAllReviewTrades = !showAllReviewTrades"
                >{{ showAllReviewTrades ? '收起列表' : `展开全部 ${review.review.trades.length} 笔` }}</n-button
              >
            </div>
            <div class="discipline-trade-list">
              <article v-for="item in visibleReviewTrades" :key="item.trade_id" class="discipline-trade">
                <div class="discipline-trade-top">
                  <span class="trade-id">#{{ item.trade_id }}</span>
                  <template v-if="tradeMap.get(item.trade_id)">
                    <time
                      >{{ clock(tradeMap.get(item.trade_id)!.entry_time)
                      }}<template v-if="tradeMap.get(item.trade_id)!.exit_time"
                        >–{{ clock(tradeMap.get(item.trade_id)!.exit_time) }}</template
                      ></time
                    >
                    <strong>{{ tradeMap.get(item.trade_id)!.symbol }}</strong>
                    <span
                      >{{ tradeMap.get(item.trade_id)!.direction }} · {{ tradeMap.get(item.trade_id)!.lots }} 手</span
                    >
                    <b :class="pnlClass(tradeMap.get(item.trade_id)!.return_amount)">{{
                      money(tradeMap.get(item.trade_id)!.return_amount)
                    }}</b>
                  </template>
                  <n-tag size="small" :type="tradeVerdictType(item.verdict)" :bordered="false">{{
                    tradeVerdictLabel(item.verdict)
                  }}</n-tag>
                </div>
                <div v-if="item.issues.length" class="trade-issues">
                  <span v-for="issue in item.issues" :key="issue">{{ issue }}</span>
                </div>
                <p v-if="item.comment">{{ item.comment }}</p>
              </article>
            </div>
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
    </div>

    <div class="discipline-secondary">
      <DisciplineOverview
        ref="overviewRef"
        :date="date"
        :reviewing="analyzing"
        :refresh-key="overviewRefresh"
        @reanalyze="analyze()"
      />
    </div>
  </div>
</template>
