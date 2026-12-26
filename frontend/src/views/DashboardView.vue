<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'
import EquityChart from '../components/EquityChart.vue'
import DashboardAnalysis from '../components/DashboardAnalysis.vue'
import {
  DISPLAY_CURRENCY_CACHE_KEY,
  formatDashboardCalendarAmount,
  type CurrencyOverviewResponse,
  type DisplayCurrency
} from '../lib/currency'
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

interface Overview {
  total: number
  total_return: number
  wins: number
  losses: number
  breakevens: number
  avg_rr: number | null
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
  wins: number
  total_return: number
  avg_rr: number | null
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
interface DayTrade {
  id: number
  symbol: string
  direction: string
  lots: number
  entry_time: string
  return_amount: number | null
  risk_reward_ratio: number | null
  effective_rr: number | null
  result: string | null
  timeframe: string | null
  exit_type: string | null
}

const route = useRoute()
const message = useMessage()
// 看板显示币种由「设置 → 币种与汇率」决定，页面本身不提供 Tab，版式始终是同一套原版看板。
const displayCurrency = ref<DisplayCurrency>('USD')
const isCny = computed(() => displayCurrency.value === 'CNY')
const cnyData = ref<CurrencyOverviewResponse | null>(null)
const today = new Date()
const exporting = ref(false)
const showAllMetrics = ref(window.innerWidth >= 1024)
const loading = ref(true)
const calendarLoading = ref(false)
const calendarMonth = ref(validMonth(route.query.month) || toMonthKey(today))
const overview = ref<Overview>({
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
})
const series = ref<SeriesItem[]>([])
const symbols = ref<SymbolStat[]>([])
const weekdays = ['一', '二', '三', '四', '五', '六', '日']
let calendarRequest = 0
const showDay = ref(false)
const dayLoading = ref(false)
const dayDate = ref('')
const daySummary = ref<DaySummary | null>(null)
const dayTrades = ref<DayTrade[]>([])
const showTradeDetail = ref(false)
const detailTradeId = ref<number | null>(null)
let dayRequest = 0

// 收益曲线：接口一次性取回全部已出结果的交易，切换时间范围 / 粒度都在前端即时重算。
const equityTrades = ref<EquityTrade[]>([])
const equityFailed = ref(false)
const equityRange = ref<EquityRange>(validRange(route.query.range))
const equityGranularity = ref<EquityGranularity>(validGranularity(route.query.granularity))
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

const winRate = computed(() => (overview.value.total ? (overview.value.wins / overview.value.total) * 100 : 0))
const profitFactor = computed(() =>
  overview.value.gross_loss
    ? overview.value.gross_profit / overview.value.gross_loss
    : overview.value.gross_profit
      ? Infinity
      : 0
)
const totalLots = computed(() => Number(overview.value.total_lots || 0))
const dayWinRate = computed(() =>
  daySummary.value?.total ? (daySummary.value.wins / daySummary.value.total) * 100 : 0
)
const bestSymbol = computed(() => [...symbols.value].sort((a, b) => Number(b.total_return) - Number(a.total_return))[0])
const monthReturn = computed(() => series.value.reduce((sum, item) => sum + Number(item.total_return || 0), 0))
const monthTrades = computed(() => series.value.reduce((sum, item) => sum + Number(item.trades || 0), 0))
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
// 回撤期的长短按粒度换算单位：按日看持续了多少天，按笔看连续多少笔没有创新高。
const equityUnderwater = computed(() => {
  const stats = equityDrawdown.value
  if (equityGranularity.value === 'trade') return stats.longestPoints ? `${stats.longestPoints} 笔` : '—'
  return stats.longestDays ? `${stats.longestDays} 天` : stats.longestPoints ? '不到 1 天' : '—'
})
const maxDailyReturn = computed(() => Math.max(1, ...series.value.map((v) => Math.abs(Number(v.total_return)))))
const calendarTitle = computed(() => {
  const [year, month] = calendarMonth.value.split('-').map(Number)
  return `${year}年${month}月`
})
const dayTitle = computed(() => {
  if (!dayDate.value) return '当日详情'
  return `${dayDate.value} ${weekdayLabel(dayDate.value)}${isCny.value ? ' · CNY' : ''}`
})
const calendarDays = computed(() => {
  const [year, month] = calendarMonth.value.split('-').map(Number)
  const first = new Date(year, month - 1, 1)
  const offset = (first.getDay() + 6) % 7
  const daysInMonth = new Date(year, month, 0).getDate()
  const cellCount = Math.ceil((offset + daysInMonth) / 7) * 7
  const items = new Map(series.value.map((item) => [item.period, item]))

  return Array.from({ length: cellCount }, (_, index) => {
    const date = new Date(year, month - 1, index - offset + 1)
    const key = toDateKey(date)
    const item = items.get(key)
    return {
      key,
      day: date.getDate(),
      inMonth: date.getMonth() === month - 1,
      isToday: key === toDateKey(today),
      item,
      cellText: item ? formatDashboardCalendarAmount(item.total_return) : '',
      intensity: item ? Math.max(0.16, (Math.abs(Number(item.total_return)) / maxDailyReturn.value) * 0.72) : 0
    }
  })
})

function toMonthKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}
function validRange(value: unknown): EquityRange {
  return value === 'all' || value === 'ytd' || value === '90d' || value === '30d' ? value : 'all'
}
function validGranularity(value: unknown): EquityGranularity {
  return value === 'trade' ? 'trade' : 'day'
}
function validMonth(value: unknown): string | null {
  const text = String(value || '')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) return null
  const current = toMonthKey(today)
  return text > current ? current : text
}
function toDateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
function nextMonthKey(monthKey: string) {
  const [year, month] = monthKey.split('-').map(Number)
  return toMonthKey(new Date(year, month, 1))
}
function weekdayLabel(key: string) {
  const [year, month, day] = key.split('-').map(Number)
  return `周${weekdays[(new Date(year, month - 1, day).getDay() + 6) % 7]}`
}
function money(value: number | null | undefined) {
  const n = Number(value || 0)
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}`
}
// 收益曲线指标里的小字空间有限，日期省去年份。
function shortDate(key: string | null) {
  return key ? key.slice(5) : '—'
}
// 单笔交易可能还没有结果，null 要显示为「—」而不是 +0.00。
function tradeMoney(value: number | null | undefined) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? '—' : money(value)
}
function ratio(value: number | null | undefined) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? '—' : Number(value).toFixed(2)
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
  const unit = isCny.value ? 'CNY ' : ''
  return day.item
    ? `${day.key} · ${day.item.trades} 笔 · ${unit}${money(day.item.total_return)}，点击查看详情`
    : `${day.key} · 无交易`
}
function dayStyle(day: { item?: SeriesItem; intensity: number }) {
  if (!day.item) return undefined
  const token = Number(day.item.total_return) > 0 ? '--green' : Number(day.item.total_return) < 0 ? '--red' : '--muted'
  return { background: `color-mix(in srgb, var(${token}) ${Math.round(day.intensity * 100)}%, transparent)` }
}

async function openDay(key: string) {
  dayDate.value = key
  showDay.value = true
  dayLoading.value = true
  daySummary.value = null
  dayTrades.value = []
  const request = ++dayRequest
  if (isCny.value && cnyData.value) {
    daySummary.value = cnyData.value.day_summaries?.[key] || null
    dayTrades.value = (cnyData.value.day_trades || []).filter((t) => String(t.entry_time || '').slice(0, 10) === key)
    dayLoading.value = false
    return
  }
  try {
    const data = await api.get<{ summary: DaySummary; trades: DayTrade[] }>(`/stats/day?date=${key}`)
    if (request !== dayRequest) return
    daySummary.value = data.summary
    dayTrades.value = data.trades || []
  } catch (error) {
    if (request === dayRequest) message.error(error instanceof Error ? error.message : '当日详情加载失败')
  } finally {
    if (request === dayRequest) dayLoading.value = false
  }
}
function openTrade(id: number) {
  // 保留当天日历弹窗，直接在其上方弹出交易详情与 AI 逐笔指正，不跳转页面。
  detailTradeId.value = id
  showTradeDetail.value = true
}

async function loadCalendar() {
  const request = ++calendarRequest
  calendarLoading.value = true
  const from = `${calendarMonth.value}-01`
  if (isCny.value && cnyData.value) {
    const to = `${nextMonthKey(calendarMonth.value)}-01`
    series.value = (cnyData.value.daily_series || [])
      .filter((item) => item.period >= from && item.period < to)
      .sort((a, b) => b.period.localeCompare(a.period))
    calendarLoading.value = false
    return
  }
  try {
    const result = await api.get<{ series: SeriesItem[] }>(
      `/stats/series?granularity=day&from=${from}&to=${nextMonthKey(calendarMonth.value)}-01&limit=31`
    )
    if (request === calendarRequest) series.value = result.series
  } finally {
    if (request === calendarRequest) calendarLoading.value = false
  }
}
async function loadEquity() {
  equityFailed.value = false
  try {
    const data = await api.get<{ trades: EquityTrade[] }>('/stats/equity')
    equityTrades.value = data.trades || []
  } catch {
    // 曲线加载失败只影响这一块，不能拖垮同页的指标卡、日历和品种统计。
    equityFailed.value = true
  }
}
function applyCnyOverview(data: CurrencyOverviewResponse) {
  cnyData.value = data
  overview.value = { ...overview.value, ...data.overview }
  symbols.value = data.symbols || []
  equityFailed.value = false
  equityTrades.value = (data.trades || []).map((t) => ({
    id: t.id,
    symbol: t.symbol,
    direction: t.direction,
    lots: Number(t.lots || 0),
    entry_time: t.entry_time,
    return_amount: t.return_amount,
    result: t.result,
    timeframe: t.timeframe,
    trade_type: t.trade_type,
    market_cycle: t.market_cycle,
    patterns: t.patterns,
    exit_type: t.exit_type
  }))
  void loadCalendar()
}

function saveCachedCurrency(value: DisplayCurrency) {
  try {
    localStorage.setItem(DISPLAY_CURRENCY_CACHE_KEY, value)
  } catch {
    /* ignore */
  }
}

function readCachedCurrency(): DisplayCurrency {
  try {
    return localStorage.getItem(DISPLAY_CURRENCY_CACHE_KEY) === 'CNY' ? 'CNY' : 'USD'
  } catch {
    return 'USD'
  }
}

async function loadUsd() {
  cnyData.value = null
  const [o, sy] = await Promise.all([
    api.get<Overview>('/stats/overview'),
    api.get<SymbolStat[]>('/stats/symbols'),
    loadCalendar(),
    loadEquity()
  ])
  overview.value = o
  symbols.value = sy
}

async function load() {
  loading.value = true
  try {
    if (readCachedCurrency() === 'CNY') {
      // 本地缓存提示为 CNY 时并行预取设置与折算数据，避免串行往返造成整页长转圈；最终以服务端设置为准。
      const [settingsResult, overviewResult] = await Promise.allSettled([
        api.get<{ settings: { display_currency?: string } }>('/currency/settings'),
        api.get<CurrencyOverviewResponse>('/currency/overview')
      ])
      const serverCurrency =
        settingsResult.status === 'fulfilled' && settingsResult.value.settings?.display_currency === 'CNY'
          ? 'CNY'
          : 'USD'
      displayCurrency.value = serverCurrency
      saveCachedCurrency(serverCurrency)
      if (serverCurrency === 'CNY') {
        if (overviewResult.status === 'fulfilled') {
          applyCnyOverview(overviewResult.value)
        } else {
          message.error(
            overviewResult.reason instanceof Error ? overviewResult.reason.message : '人民币折算数据加载失败'
          )
        }
        return
      }
    } else {
      try {
        const settingRes = await api.get<{ settings: { display_currency?: string } }>('/currency/settings')
        const nextCurrency: DisplayCurrency = settingRes.settings?.display_currency === 'CNY' ? 'CNY' : 'USD'
        displayCurrency.value = nextCurrency
        saveCachedCurrency(nextCurrency)
        if (nextCurrency === 'CNY') {
          try {
            const data = await api.get<CurrencyOverviewResponse>('/currency/overview')
            applyCnyOverview(data)
          } catch (error) {
            cnyData.value = null
            message.error(error instanceof Error ? error.message : '人民币折算数据加载失败')
          }
          return
        }
      } catch {
        displayCurrency.value = 'USD'
      }
    }

    await loadUsd()
  } finally {
    loading.value = false
  }
}

// 多标签页/跨页同步：若设置页已在同一浏览器改了币种，回到本标签页时自动按新币种刷新。
function syncCurrencyFromCache() {
  const cached = readCachedCurrency()
  if (cached !== displayCurrency.value && !loading.value) void load()
}

watch(calendarMonth, loadCalendar)
onMounted(() => {
  window.addEventListener('focus', syncCurrencyFromCache)
  void load()
})
onBeforeUnmount(() => {
  window.removeEventListener('focus', syncCurrencyFromCache)
})
</script>

<template>
  <section class="page">
    <header class="page-head">
      <div>
        <h1>数据看板</h1>
        <p>
          {{ isCny ? '交易绩效、收益曲线、盈亏日历与复盘洞察 · 人民币 CNY' : '交易绩效、收益曲线、盈亏日历与复盘洞察' }}
        </p>
      </div>
    </header>
    <div v-if="loading" class="loading-center"><n-spin size="large" /></div>
    <template v-else>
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
              ><strong :class="signClass(monthReturn)">{{ money(monthReturn) }}</strong
              ><small>{{ monthTrades }} 笔交易</small>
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
            <strong>{{
              equityFailed
                ? '收益曲线加载失败'
                : equityTrades.length
                  ? '该范围内没有已出结果的交易'
                  : '还没有可统计的交易'
            }}</strong>
            <p>
              {{
                equityFailed
                  ? '请刷新页面重试'
                  : equityTrades.length
                    ? '换一个时间范围试试'
                    : '给交易填上盈亏后，这里会显示累计收益'
              }}
            </p>
          </div>
        </div>
        <div class="content-grid">
          <div class="panel calendar-panel" :class="{ 'calendar-cny': isCny }">
            <div class="panel-head calendar-head">
              <div>
                <h3>盈亏日历</h3>
                <span class="subtle">点击有交易的日期查看当天详情</span>
              </div>
              <div class="calendar-nav">
                <n-button quaternary size="tiny" aria-label="上个月" @click="changeMonth(-1)">‹</n-button
                ><button type="button" @click="calendarMonth = toMonthKey(today)">{{ calendarTitle }}</button
                ><n-button quaternary size="tiny" aria-label="下个月" @click="changeMonth(1)">›</n-button>
              </div>
            </div>
            <div class="panel-body calendar-body" :class="{ loading: calendarLoading }">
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
                  <span>{{ day.day }}</span><strong v-if="day.item">{{ day.cellText }}</strong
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
            class="day-trade"
            @click="openTrade(trade.id)"
          >
            <div class="day-trade-main">
              <time>{{ tradeClock(trade.entry_time) }}</time>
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
        <p v-if="dayTrades.length" class="day-hint">点击任意一笔在当前页查看完整详情与 AI 指正</p>
        <p v-if="isCny" class="day-hint">金额已折算为人民币（CNY）；单笔详情显示原始 USD 金额。</p>
      </template>
    </n-modal>
    <TradeDetailDialog v-model:show="showTradeDetail" :trade-id="detailTradeId" />
  </section>
</template>

<style scoped>
.calendar-day > strong {
  white-space: nowrap;
  overflow-wrap: normal;
  word-break: keep-all;
}

/* 仅在人民币模式下为窄屏收紧日历格内边距与字号，保证金额完整落在小卡片内；USD 完全保持原样式。 */
@media (max-width: 720px) {
  .calendar-cny .calendar-day {
    padding-left: 3px;
    padding-right: 3px;
  }
  .calendar-cny .calendar-day > strong {
    font-size: 8px;
    letter-spacing: -0.15px;
  }
}
</style>
