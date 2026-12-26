<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { useMessage } from 'naive-ui'
import EquityChart from '../components/EquityChart.vue'
import DashboardImageDialog from '../components/DashboardImageDialog.vue'
import DashboardAnalysis from '../components/DashboardAnalysis.vue'
import TradeDetailDialog from '../components/TradeDetailDialog.vue'
import {
  buildEquityPoints,
  computeDrawdownStats,
  computeLosingStreak,
  filterTradesInRange,
  type EquityGranularity,
  type EquityRange,
  type EquityTrade
} from '../lib/equity'
import {
  DASHBOARD_IMAGE_OPTIONS,
  buildMonthList,
  exportDashboardImage,
  waitForPaint,
  type DashboardImageKind,
  type DashboardImageOptions
} from '../lib/dashboard-export'

interface Overview {
  total: number
  total_return: number
  wins: number
  losses: number
  breakevens: number
  avg_rr: number
  expectancy: number
  gross_profit: number
  gross_loss: number
  best_trade: number
  worst_trade: number
  total_lots: number
  avg_win: number
  avg_loss: number
  rr_count: number
}
interface SeriesItem {
  period: string
  trades: number
  wins: number
  losses: number
  total_return: number
}
interface SymbolStat {
  symbol: string
  trades: number
  wins?: number
  total_return: number
  avg_rr: number
}
interface PublicTrade {
  id: number
  symbol: string
  code: string | null
  entry_time: string
  exit_time?: string | null
  lots: number
  entry_price: number | null
  exit_price: number | null
  direction: string
  timeframe: string | null
  trade_type: string | null
  market_cycle: string | null
  patterns: string | null
  trade_logic: string | null
  exit_type: string | null
  return_amount: number | null
  risk_reward_ratio: number | null
  effective_rr: number | null
  result: string | null
  review: string | null
  daily_chart_image?: string | null
  created_at: string
  updated_at: string
}
interface DaySummary {
  total: number
  wins: number
  losses: number
  breakevens: number
  total_return: number
  total_lots: number
  expectancy: number
  avg_win: number
  avg_loss: number
  best_trade: number
  worst_trade: number
  avg_rr: number | null
}
interface PublicEquityTrade {
  id: number
  symbol: string
  direction: string
  lots: number
  entry_time: string
  return_amount: number | null
  result: string | null
  timeframe?: string | null
  trade_type?: string | null
  market_cycle?: string | null
  patterns?: string | null
  exit_type?: string | null
}
interface PublicSummaryPayload {
  title: string
  expires_at: string | null
  created_at: string
  data: { overview: Partial<Overview>; symbols: SymbolStat[]; days: SeriesItem[]; equity_trades?: PublicEquityTrade[] }
}
interface PublicTradesPayload {
  trades: PublicTrade[]
  total: number
  page: number
  limit: number
}
interface PublicDayPayload {
  date: string
  summary: DaySummary
  trades: PublicTrade[]
}

const route = useRoute()
const message = useMessage()
const token = String(route.params.token || '')
const loading = ref(true)
const error = ref('')
const payload = ref<PublicSummaryPayload | null>(null)
const trades = ref<PublicTrade[]>([])
const tradesTotal = ref(0)
const downloading = ref<DashboardImageKind | ''>('')
const exporting = ref(false)
const showAllMetrics = ref(window.innerWidth >= 1024)
const showImageDialog = ref(false)
const imageKind = ref<DashboardImageKind | null>(null)
const weekdays = ['一', '二', '三', '四', '五', '六', '日']

const emptyOverview: Overview = {
  total: 0,
  total_return: 0,
  wins: 0,
  losses: 0,
  breakevens: 0,
  avg_rr: 0,
  expectancy: 0,
  gross_profit: 0,
  gross_loss: 0,
  best_trade: 0,
  worst_trade: 0,
  total_lots: 0,
  avg_win: 0,
  avg_loss: 0,
  rr_count: 0
}
const overview = computed<Overview>(() => ({ ...emptyOverview, ...(payload.value?.data?.overview || {}) }))
const symbols = computed<SymbolStat[]>(() => payload.value?.data?.symbols || [])
const series = computed<SeriesItem[]>(() => payload.value?.data?.days || [])

// ---------- 收益曲线（与登录看板同一套纯函数计算） ----------
const equityRange = ref<EquityRange>('all')
const equityGranularity = ref<EquityGranularity>('day')
const equityRanges: Array<{ value: EquityRange; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'ytd', label: '今年' },
  { value: '90d', label: '近 90 天' },
  { value: '30d', label: '近 30 天' }
]
const equityGranularities: Array<{ value: EquityGranularity; label: string }> = [
  { value: 'day', label: '按日' },
  { value: 'trade', label: '按笔' }
]
const equityTrades = computed<EquityTrade[]>(() =>
  (payload.value?.data?.equity_trades || [])
    .filter((trade) => trade.return_amount !== null && trade.return_amount !== undefined)
    .map((trade) => ({
      id: trade.id,
      symbol: trade.symbol,
      direction: trade.direction,
      lots: trade.lots,
      entry_time: trade.entry_time,
      return_amount: trade.return_amount as number,
      result: trade.result,
      timeframe: trade.timeframe,
      trade_type: trade.trade_type,
      market_cycle: trade.market_cycle,
      patterns: trade.patterns,
      exit_type: trade.exit_type
    }))
)
const equityScoped = computed(() => filterTradesInRange(equityTrades.value, equityRange.value))
const equityPoints = computed(() => buildEquityPoints(equityScoped.value, equityGranularity.value))
const equityNet = computed(() =>
  equityPoints.value.length ? equityPoints.value[equityPoints.value.length - 1].value : 0
)
const equityDrawdown = computed(() => computeDrawdownStats(equityPoints.value))
const equityStreak = computed(() => computeLosingStreak(equityPoints.value))
const equityOutcome = computed(() => {
  let wins = 0
  let losses = 0
  for (const trade of equityScoped.value) {
    const amount = Number(trade.return_amount) || 0
    if (amount > 0) wins += 1
    else if (amount < 0) losses += 1
  }
  return { wins, losses }
})
const equityUnderwater = computed(() => {
  const stats = equityDrawdown.value
  if (equityGranularity.value === 'trade') return stats.longestPoints ? `${stats.longestPoints} 笔` : '—'
  return stats.longestDays ? `${stats.longestDays} 天` : stats.longestPoints ? '不到 1 天' : '—'
})

// ---------- 指标与日历 ----------
const winRate = computed(() => (overview.value.total ? (overview.value.wins / overview.value.total) * 100 : 0))
const profitFactor = computed(() =>
  overview.value.gross_loss
    ? overview.value.gross_profit / overview.value.gross_loss
    : overview.value.gross_profit
      ? Infinity
      : 0
)
const totalLots = computed(() => Number(overview.value.total_lots || 0))
const bestSymbol = computed(() => [...symbols.value].sort((a, b) => Number(b.total_return) - Number(a.total_return))[0])
const calendarMonth = ref(toMonthKey(new Date()))
const calendarMonths = computed(() => {
  let earliest = ''
  for (const item of series.value) {
    const key = String(item.period || '').slice(0, 7)
    if (key && (!earliest || key < earliest)) earliest = key
  }
  return buildMonthList(earliest)
})
const monthSeries = computed(() =>
  series.value.filter((item) => String(item.period).startsWith(`${calendarMonth.value}-`))
)
const maxDailyReturn = computed(() =>
  Math.max(1, ...monthSeries.value.map((item) => Math.abs(Number(item.total_return))))
)
const calendarTitle = computed(() => {
  const [year, month] = calendarMonth.value.split('-').map(Number)
  return `${year}年${month}月`
})
const calendarDays = computed(() => {
  const [year, month] = calendarMonth.value.split('-').map(Number)
  const first = new Date(year, month - 1, 1)
  const offset = (first.getDay() + 6) % 7
  const daysInMonth = new Date(year, month, 0).getDate()
  const cellCount = Math.ceil((offset + daysInMonth) / 7) * 7
  const items = new Map(monthSeries.value.map((item) => [item.period, item]))
  const today = new Date()
  const todayKey = toDateKey(today)
  return Array.from({ length: cellCount }, (_, index) => {
    const date = new Date(year, month - 1, index - offset + 1)
    const key = toDateKey(date)
    const item = items.get(key)
    return {
      key,
      day: date.getDate(),
      inMonth: date.getMonth() === month - 1,
      isToday: key === todayKey,
      item,
      intensity: item ? Math.max(0.16, (Math.abs(Number(item.total_return)) / maxDailyReturn.value) * 0.72) : 0
    }
  })
})

// ---------- 当天详情（按日从分享接口单独获取） ----------
const showDay = ref(false)
const dayDate = ref('')
const dayLoading = ref(false)
let dayRequest = 0
const daySummary = ref<DaySummary | null>(null)
const dayTrades = ref<PublicTrade[]>([])
const showTradeDetail = ref(false)
const selectedTrade = ref<PublicTrade | null>(null)
const dayWinRate = computed(() =>
  daySummary.value?.total ? (daySummary.value.wins / daySummary.value.total) * 100 : 0
)
const dayTitle = computed(() => (dayDate.value ? `${dayDate.value} ${weekdayLabel(dayDate.value)}` : '当日详情'))

// ---------- 交易记录与日志分页（服务端分页，每次只取当前页） ----------
const logPageSize = 20
const logPage = ref(1)
const logLoading = ref(false)
let logRequest = 0
const logPages = computed(() => Math.max(1, Math.ceil(tradesTotal.value / logPageSize)))

function toMonthKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}
function toDateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
function weekdayLabel(key: string) {
  const [year, month, day] = key.split('-').map(Number)
  return `周${weekdays[(new Date(year, month - 1, day).getDay() + 6) % 7]}`
}
function money(value: number | null | undefined) {
  const n = Number(value || 0)
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}`
}
function shortDate(key: string | null) {
  return key ? key.slice(5) : '—'
}
function tradeMoney(value: number | null | undefined) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? '—' : money(value)
}
function ratio(value: number | null | undefined) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? '—' : Number(value).toFixed(2)
}
function price(value: number | null | undefined) {
  return value === null || value === undefined || !Number.isFinite(Number(value))
    ? '—'
    : Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 8 })
}
function signClass(value: number | null | undefined) {
  return Number(value || 0) >= 0 ? 'positive' : 'negative'
}
function symbolWinRate(item: SymbolStat) {
  return item.trades ? (Number(item.wins || 0) / item.trades) * 100 : 0
}
function resultType(result: string | null) {
  return result === '胜' ? 'success' : result === '败' ? 'error' : 'default'
}
function tradeClock(entryTime: string) {
  const match = /(?:T| )(\d{2}:\d{2}(?::\d{2})?)/.exec(entryTime || '')
  return match ? match[1] : '—'
}
function splitTimeframes(value: unknown) {
  return [
    ...new Set(
      String(value ?? '')
        .split(/[,，]/)
        .map((v) => v.trim())
        .filter(Boolean)
    )
  ]
}
function changeMonth(offset: number) {
  const [year, month] = calendarMonth.value.split('-').map(Number)
  calendarMonth.value = toMonthKey(new Date(year, month - 1 + offset, 1))
}
function dayHint(day: { key: string; item?: SeriesItem }) {
  return day.item
    ? `${day.key} · ${day.item.trades} 笔 · ${money(day.item.total_return)}，点击查看详情`
    : `${day.key} · 无交易`
}
function dayStyle(day: { item?: SeriesItem; intensity: number }) {
  if (!day.item) return undefined
  const token = Number(day.item.total_return) > 0 ? '--green' : Number(day.item.total_return) < 0 ? '--red' : '--muted'
  return { background: `color-mix(in srgb, var(${token}) ${Math.round(day.intensity * 100)}%, transparent)` }
}
function expiryLabel(value?: string | null) {
  return value ? `有效至 ${new Date(`${value.replace(' ', 'T')}Z`).toLocaleString()}` : '永久有效'
}
function openPublicTrade(trade: PublicTrade) {
  selectedTrade.value = trade
  showTradeDetail.value = true
}
async function openDay(key: string) {
  dayDate.value = key
  showDay.value = true
  dayLoading.value = true
  daySummary.value = null
  dayTrades.value = []
  const request = ++dayRequest
  try {
    const response = await fetch(`/api/public/dashboard-shares/${token}/day?date=${encodeURIComponent(key)}`, {
      credentials: 'same-origin'
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data?.error || '当日详情加载失败')
    if (request !== dayRequest) return
    const result = data as PublicDayPayload
    daySummary.value = result.summary
    dayTrades.value = result.trades || []
  } catch (reason) {
    if (request === dayRequest) message.error(reason instanceof Error ? reason.message : '当日详情加载失败')
  } finally {
    if (request === dayRequest) dayLoading.value = false
  }
}
async function loadTrades(page: number) {
  const request = ++logRequest
  logLoading.value = true
  try {
    const response = await fetch(`/api/public/dashboard-shares/${token}/trades?page=${page}&limit=${logPageSize}`, {
      credentials: 'same-origin'
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data?.error || '交易日志加载失败')
    if (request !== logRequest) return
    const result = data as PublicTradesPayload
    trades.value = result.trades || []
    tradesTotal.value = Number(result.total || 0)
    logPage.value = page
  } catch (reason) {
    if (request === logRequest) message.error(reason instanceof Error ? reason.message : '交易日志加载失败')
  } finally {
    if (request === logRequest) logLoading.value = false
  }
}
function changeLogPage(page: number) {
  if (page < 1 || page > logPages.value || page === logPage.value || logLoading.value) return
  void loadTrades(page)
}
function selectDownload(kind: DashboardImageKind) {
  imageKind.value = kind
  showImageDialog.value = true
}
async function download(kind: DashboardImageKind, options: DashboardImageOptions) {
  if (downloading.value) return
  downloading.value = kind
  const previous = { range: equityRange.value, granularity: equityGranularity.value, month: calendarMonth.value }
  // 按导出选项临时切换页面状态，截图后恢复，避免改变访客正在看的内容。
  equityRange.value = options.range
  equityGranularity.value = options.granularity
  calendarMonth.value = options.month
  exporting.value = true
  try {
    await nextTick()
    await waitForPaint()
    await exportDashboardImage(kind, { blocks: options.blocks })
    message.success('图片已开始下载')
  } catch (reason) {
    message.error(reason instanceof Error ? reason.message : '导出图片失败')
  } finally {
    exporting.value = false
    equityRange.value = previous.range
    equityGranularity.value = previous.granularity
    calendarMonth.value = previous.month
    downloading.value = ''
  }
}
async function confirmDownload(options: DashboardImageOptions) {
  const kind = imageKind.value
  showImageDialog.value = false
  if (kind) await download(kind, options)
}
async function load() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch(`/api/public/dashboard-shares/${token}/summary`, { credentials: 'same-origin' })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data?.error || '看板分享加载失败')
    payload.value = data as PublicSummaryPayload
    document.title = `${data.title} · 数据看板分享`
    await loadTrades(1)
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '看板分享加载失败'
  } finally {
    loading.value = false
  }
}
onMounted(load)
</script>

<template>
  <main class="public-share-page dashboard-share-page">
    <header class="public-share-brand dashboard-share-top">
      <div class="dashboard-share-brand"><span>◫</span><strong>交易日志分享</strong></div>
      <n-dropdown v-if="payload" trigger="click" :options="DASHBOARD_IMAGE_OPTIONS" @select="selectDownload">
        <n-button size="small" :loading="Boolean(downloading)">下载图片</n-button>
      </n-dropdown>
    </header>

    <div v-if="loading" class="loading-center" style="min-height: 60vh"><n-spin size="large" /></div>
    <section v-else-if="error" class="share-state-card">
      <div class="share-state-icon">!</div>
      <h1>无法访问</h1>
      <p>{{ error }}</p>
    </section>
    <template v-else-if="payload">
      <header class="shared-content-head dashboard-share-head">
        <div>
          <span>数据看板 · 只读分享</span>
          <h1>{{ payload.title }}</h1>
          <p>{{ expiryLabel(payload.expires_at) }} · 无需登录，可查看看板、交易记录与复盘日志</p>
        </div>
      </header>

      <div class="dashboard-export" :class="{ 'is-exporting': exporting }">
        <div class="metrics-overview">
          <div class="metric-grid" :class="{ 'show-all': showAllMetrics }">
            <div class="panel metric-card core">
              <div class="metric-label">总盈亏</div>
              <div class="metric-value" :class="signClass(overview.total_return)">
                {{ money(overview.total_return) }}
              </div>
              <div class="metric-note">共 {{ overview.total || 0 }} 笔交易</div>
            </div>
            <div class="panel metric-card core">
              <div class="metric-label">胜率</div>
              <div class="metric-value positive">{{ winRate.toFixed(1) }}%</div>
              <div class="metric-note">
                胜 {{ overview.wins }} / 败 {{ overview.losses }} / 平 {{ overview.breakevens }}
              </div>
            </div>
            <div class="panel metric-card core">
              <div class="metric-label">利润因子</div>
              <div class="metric-value">{{ profitFactor === Infinity ? '∞' : profitFactor.toFixed(2) }}</div>
              <div class="metric-note">总盈利 ÷ 总亏损</div>
            </div>
            <div class="panel metric-card core">
              <div class="metric-label">单笔期望</div>
              <div class="metric-value" :class="signClass(overview.expectancy)">{{ money(overview.expectancy) }}</div>
              <div class="metric-note">平均每笔交易结果</div>
            </div>
            <div class="panel metric-card extra">
              <div class="metric-label">总交易</div>
              <div class="metric-value">{{ overview.total || 0 }}</div>
              <div class="metric-note">
                胜 {{ overview.wins }} / 败 {{ overview.losses }} / 平 {{ overview.breakevens }}
              </div>
            </div>
            <div class="panel metric-card extra">
              <div class="metric-label">总手数</div>
              <div class="metric-value">{{ totalLots.toFixed(2) }}</div>
              <div class="metric-note">全部交易手数合计</div>
            </div>
            <div class="panel metric-card extra">
              <div class="metric-label">平均风险/回报比</div>
              <div class="metric-value">{{ ratio(overview.avg_rr) }}</div>
              <div class="metric-note">
                {{
                  overview.rr_count
                    ? `盈利单平均幅度 ÷ 亏损单平均幅度 · ${overview.rr_count} 笔`
                    : '需同时填写开仓价和平仓价'
                }}
              </div>
            </div>
          </div>
          <button
            type="button"
            class="metric-toggle"
            data-export-ignore
            :aria-expanded="showAllMetrics"
            @click="showAllMetrics = !showAllMetrics"
          >
            {{ showAllMetrics ? '收起指标' : '更多指标（总交易、总手数、平均风险/回报比）' }}
            <span>{{ showAllMetrics ? '↑' : '↓' }}</span>
          </button>
          <div class="dashboard-insights panel">
            <div>
              <span>最佳单笔</span><strong class="positive">{{ money(overview.best_trade) }}</strong>
            </div>
            <div>
              <span>最差单笔</span><strong class="negative">{{ money(overview.worst_trade) }}</strong>
            </div>
            <div>
              <span>{{ calendarTitle }}盈亏</span
              ><strong :class="signClass(monthSeries.reduce((sum, item) => sum + Number(item.total_return || 0), 0))">{{
                money(monthSeries.reduce((sum, item) => sum + Number(item.total_return || 0), 0))
              }}</strong
              ><small>{{ monthSeries.reduce((sum, item) => sum + Number(item.trades || 0), 0) }} 笔交易</small>
            </div>
            <div>
              <span>表现最佳品种</span><strong>{{ bestSymbol?.symbol || '—' }}</strong
              ><small v-if="bestSymbol">{{ money(bestSymbol.total_return) }}</small>
            </div>
          </div>
        </div>
        <div class="panel equity-panel">
          <div class="panel-head equity-head">
            <div>
              <h3>收益曲线</h3>
              <span class="subtle">累计盈亏 · 按开仓时间顺序</span>
            </div>
            <div class="equity-switch">
              <div class="equity-segments" role="group" aria-label="时间范围">
                <button
                  v-for="item in equityRanges"
                  :key="item.value"
                  type="button"
                  :class="{ active: equityRange === item.value }"
                  :aria-pressed="equityRange === item.value"
                  @click="equityRange = item.value"
                >
                  {{ item.label }}
                </button>
              </div>
              <div class="equity-segments" role="group" aria-label="曲线粒度">
                <button
                  v-for="item in equityGranularities"
                  :key="item.value"
                  type="button"
                  :class="{ active: equityGranularity === item.value }"
                  :aria-pressed="equityGranularity === item.value"
                  @click="equityGranularity = item.value"
                >
                  {{ item.label }}
                </button>
              </div>
            </div>
          </div>
          <template v-if="equityPoints.length">
            <div class="equity-stats">
              <div class="equity-stat">
                <span>区间净盈亏</span><strong :class="signClass(equityNet)">{{ money(equityNet) }}</strong
                ><small
                  >{{ equityScoped.length }} 笔 · 胜 {{ equityOutcome.wins }} / 败 {{ equityOutcome.losses }}</small
                >
              </div>
              <div class="equity-stat">
                <span>最大回撤</span
                ><strong :class="equityDrawdown.maxAmount > 0 ? 'negative' : ''">{{
                  equityDrawdown.maxAmount > 0 ? money(-equityDrawdown.maxAmount) : '0.00'
                }}</strong
                ><small v-if="equityDrawdown.maxAmount > 0"
                  >{{ shortDate(equityDrawdown.peakDate) }} → {{ shortDate(equityDrawdown.troughDate) }} · 高点
                  {{ money(equityDrawdown.maxPeak) }}</small
                ><small v-else>区间内没有出现回撤</small>
              </div>
              <div class="equity-stat">
                <span>最长回撤期</span><strong>{{ equityUnderwater }}</strong
                ><small v-if="equityDrawdown.longestPoints"
                  >{{ shortDate(equityDrawdown.longestStartDate) }} 起 ·
                  {{ equityDrawdown.longestRecovered ? '已收复' : '尚未收复' }}</small
                ><small v-else>区间内没有出现回撤</small>
              </div>
              <div class="equity-stat">
                <span>最长连亏</span
                ><strong :class="equityStreak.count ? 'negative' : ''">{{
                  equityStreak.count ? `${equityStreak.count} ${equityGranularity === 'day' ? '个交易日' : '笔'}` : '—'
                }}</strong
                ><small v-if="equityStreak.count"
                  >合计 {{ money(equityStreak.amount) }} · 至 {{ shortDate(equityStreak.endDate) }}</small
                ><small v-else>没有连续亏损</small>
              </div>
            </div>
            <div class="equity-body">
              <EquityChart :points="equityPoints" :granularity="equityGranularity" :positive="equityNet >= 0" />
            </div>
          </template>
          <div v-else class="empty-box equity-empty">
            <strong>{{ equityTrades.length ? '该范围内没有已出结果的交易' : '还没有可统计的交易' }}</strong>
            <p>{{ equityTrades.length ? '换一个时间范围试试' : '给交易填上盈亏后，这里会显示累计收益' }}</p>
          </div>
        </div>
        <div class="content-grid">
          <div class="panel calendar-panel">
            <div class="panel-head calendar-head">
              <div>
                <h3>盈亏日历</h3>
                <span class="subtle">点击有交易的日期查看当天详情</span>
              </div>
              <div class="calendar-nav">
                <n-button quaternary size="tiny" aria-label="上个月" @click="changeMonth(-1)">‹</n-button
                ><button type="button" @click="calendarMonth = toMonthKey(new Date())">{{ calendarTitle }}</button
                ><n-button quaternary size="tiny" aria-label="下个月" @click="changeMonth(1)">›</n-button>
              </div>
            </div>
            <div class="panel-body calendar-body">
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
                    today: day.isToday && !exporting,
                    profit: Number(day.item?.total_return) > 0,
                    loss: Number(day.item?.total_return) < 0,
                    flat: day.item && Number(day.item.total_return) === 0
                  }"
                  :style="dayStyle(day)"
                  :disabled="!day.inMonth || !day.item"
                  :aria-label="dayHint(day)"
                  :title="dayHint(day)"
                  @click="openDay(day.key)"
                >
                  <span>{{ day.day }}</span><strong v-if="day.item">{{ money(day.item.total_return) }}</strong
                  ><small v-if="day.item">{{ day.item.trades }} 笔</small>
                </button>
              </div>
              <div class="calendar-legend">
                <span><i class="loss"></i>亏损</span><span><i class="empty"></i>无交易</span
                ><span><i class="profit"></i>盈利</span>
              </div>
            </div>
          </div>
          <div class="panel symbols-panel">
            <div class="panel-head">
              <h3>品种统计</h3>
              <span class="subtle">按交易次数</span>
            </div>
            <div class="symbol-list">
              <div
                v-for="item in symbols"
                :key="item.symbol"
                class="symbol-row"
                :title="`${item.symbol} · ${item.trades} 笔 · 胜率 ${symbolWinRate(item).toFixed(0)}%`"
              >
                <strong>{{ item.symbol }}</strong><span>{{ item.trades }} 笔</span
                ><span class="symbol-win">{{ symbolWinRate(item).toFixed(0) }}%</span
                ><b :class="signClass(item.total_return)">{{ money(item.total_return) }}</b
                ><small>RR {{ ratio(item.avg_rr) }}</small>
              </div>
              <div v-if="!symbols.length" class="empty-box"><strong>暂无品种数据</strong></div>
            </div>
          </div>
        </div>
        <DashboardAnalysis :trades="equityTrades" />
      </div>

      <section class="panel public-log-panel">
        <div class="panel-head">
          <div>
            <h3>交易记录与日志</h3>
            <span class="subtle">共 {{ tradesTotal }} 笔</span>
          </div>
          <span class="subtle">只读展示 · 点击查看详情</span>
        </div>
        <div class="public-log-list" :class="{ loading: logLoading }">
          <article
            v-for="trade in trades"
            :key="trade.id"
            class="public-log-card public-log-clickable"
            role="button"
            tabindex="0"
            @click="openPublicTrade(trade)"
            @keydown.enter.prevent="openPublicTrade(trade)"
          >
            <div class="public-log-top">
              <time
                >{{ trade.entry_time }}<template v-if="trade.exit_time"> → {{ trade.exit_time }}</template></time
              >
              <strong>{{ trade.symbol }}</strong>
              <n-tag size="small" :type="trade.direction === '多' ? 'success' : 'error'" :bordered="false">{{
                trade.direction
              }}</n-tag>
              <span>{{ trade.lots }} 手</span>
              <b class="public-log-return" :class="signClass(trade.return_amount)">{{
                tradeMoney(trade.return_amount)
              }}</b>
            </div>
            <div class="public-log-meta">
              <n-tag size="small" :type="resultType(trade.result)" :bordered="false">{{
                trade.result || '待定'
              }}</n-tag>
              <span v-if="trade.timeframe">{{ splitTimeframes(trade.timeframe).join(' / ') }}</span>
              <span v-if="trade.trade_type">{{ trade.trade_type }}</span>
              <span v-if="trade.market_cycle">{{ trade.market_cycle }}</span>
              <span v-if="trade.exit_type">出场：{{ trade.exit_type }}</span>
              <span>RR {{ ratio(trade.effective_rr ?? trade.risk_reward_ratio) }}</span>
              <span v-if="trade.entry_price !== null">开 {{ price(trade.entry_price) }}</span>
              <span v-if="trade.exit_price !== null">平 {{ price(trade.exit_price) }}</span>
              <span v-if="trade.code">{{ trade.code }}</span>
              <span class="public-log-more">详情 ›</span>
            </div>
            <div v-if="trade.patterns || trade.trade_logic || trade.review" class="public-log-detail">
              <p v-if="trade.patterns"><em>形态</em>{{ trade.patterns }}</p>
              <p v-if="trade.trade_logic"><em>交易逻辑</em>{{ trade.trade_logic }}</p>
              <p v-if="trade.review" class="public-log-review"><em>复盘日志</em>{{ trade.review }}</p>
            </div>
          </article>
          <div v-if="!trades.length" class="empty-box compact"><strong>暂无交易记录</strong></div>
        </div>
        <div v-if="logPages > 1" class="public-log-pager">
          <n-button size="small" :disabled="logLoading || logPage <= 1" @click="changeLogPage(logPage - 1)"
            >上一页</n-button
          >
          <span>第 {{ logPage }} / {{ logPages }} 页</span>
          <n-button size="small" :disabled="logLoading || logPage >= logPages" @click="changeLogPage(logPage + 1)"
            >下一页</n-button
          >
        </div>
      </section>
    </template>

    <n-modal v-model:show="showDay" preset="card" :title="dayTitle" class="day-modal">
      <div v-if="dayLoading" class="loading-center" style="min-height: 180px"><n-spin size="small" /></div>
      <template v-else-if="daySummary">
        <div class="day-stats">
          <div>
            <span>交易笔数</span><strong>{{ daySummary.total || 0 }}</strong>
          </div>
          <div>
            <span>胜率</span><strong class="positive">{{ dayWinRate.toFixed(1) }}%</strong>
          </div>
          <div>
            <span>胜 / 败 / 平</span
            ><strong
              >{{ daySummary.wins || 0 }} / {{ daySummary.losses || 0 }} / {{ daySummary.breakevens || 0 }}</strong
            >
          </div>
          <div>
            <span>净盈亏</span
            ><strong :class="signClass(daySummary.total_return)">{{ money(daySummary.total_return) }}</strong>
          </div>
          <div>
            <span>总手数</span><strong>{{ Number(daySummary.total_lots || 0).toFixed(2) }}</strong>
          </div>
          <div>
            <span>平均每笔</span
            ><strong :class="signClass(daySummary.expectancy)">{{ money(daySummary.expectancy) }}</strong>
          </div>
          <div>
            <span>平均风险/回报比</span><strong>{{ ratio(daySummary.avg_rr) }}</strong>
          </div>
          <div>
            <span>最佳 / 最差</span
            ><strong
              ><b class="positive">{{ money(daySummary.best_trade) }}</b> /
              <b class="negative">{{ money(daySummary.worst_trade) }}</b></strong
            >
          </div>
        </div>
        <div class="day-trade-list">
          <button
            v-for="trade in dayTrades"
            :key="trade.id"
            type="button"
            class="day-trade public-day-trade"
            @click="openPublicTrade(trade)"
          >
            <div class="day-trade-main">
              <time
                >{{ tradeClock(trade.entry_time)
                }}<template v-if="trade.exit_time">–{{ tradeClock(trade.exit_time) }}</template></time
              >
              <strong>{{ trade.symbol }}</strong>
              <n-tag size="small" :type="trade.direction === '多' ? 'success' : 'error'" :bordered="false">{{
                trade.direction
              }}</n-tag>
              <span>{{ trade.lots }} 手</span>
              <n-tag size="small" :type="resultType(trade.result)" :bordered="false">{{
                trade.result || '待定'
              }}</n-tag>
              <b class="day-trade-return" :class="signClass(trade.return_amount)">{{
                tradeMoney(trade.return_amount)
              }}</b>
            </div>
            <div class="day-trade-meta">
              <span>{{ splitTimeframes(trade.timeframe).join(' / ') || '—' }}</span>
              <span v-if="trade.exit_type">出场：{{ trade.exit_type }}</span>
              <span>RR {{ ratio(trade.effective_rr ?? trade.risk_reward_ratio) }}</span>
            </div>
          </button>
          <div v-if="!dayTrades.length" class="empty-box compact"><strong>当天没有交易</strong></div>
        </div>
        <p v-if="dayTrades.length" class="day-hint">点击任意一笔在当前页弹出详情</p>
      </template>
    </n-modal>
    <TradeDetailDialog v-model:show="showTradeDetail" :public-trade="selectedTrade" :public-share-token="token" />

    <DashboardImageDialog
      v-model:show="showImageDialog"
      :kind="imageKind"
      :months="calendarMonths"
      :month="calendarMonth"
      :range="equityRange"
      :granularity="equityGranularity"
      @confirm="confirmDownload"
    />
  </main>
</template>
