<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'
import EquityChart from './EquityChart.vue'
import DashboardImageDialog from './DashboardImageDialog.vue'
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
  calendarCellPalette,
  legendSwatches,
  type PosterData,
  type PosterExportOptions,
  type PosterSeriesItem
} from '../lib/poster'
import { computeCurrencyKpis, computeCnySymbolRows, formatCny, formatUsdRef, type CnyTradeInput } from '../lib/currency'
import { useTheme } from '../stores/theme'

type CurrencyMode = 'latest' | 'daily' | 'fixed'

interface DailyReconcileItem {
  date: string
  trade_count: number
  usd_net: number
  cny_net: number
  rate_avg: number
  mixed: boolean
  wins: number
  losses: number
}

interface CurrencyOverviewResponse {
  settings: { mode: CurrencyMode; fixed_rate: number | null }
  rate_info: {
    mode: CurrencyMode
    effective_rate: number
    source: string
    source_label: string
    rate_date: string | null
    fetched_at: string | null
    cached_days: number
    warning: string | null
  }
  trades: Array<{
    id: number
    symbol: string
    direction: string
    lots: number | null
    entry_time: string
    exit_time: string | null
    return_amount: number
    usd_amount: number
    rate_used: number
    rate_date: string | null
    result: string | null
  }>
  daily_reconcile: DailyReconcileItem[]
}

const message = useMessage()
const theme = useTheme()
const loading = ref(true)
const refreshing = ref(false)
const savingMode = ref(false)
const failure = ref('')
const data = ref<CurrencyOverviewResponse | null>(null)
const localMode = ref<CurrencyMode>('latest')
const fixedRateInput = ref('')
const showExport = ref(false)

const ranges: Array<{ label: string; value: EquityRange }> = [
  { label: '全部', value: 'all' },
  { label: '今年', value: 'ytd' },
  { label: '近90天', value: '90d' },
  { label: '近30天', value: '30d' }
]
const granularities: Array<{ label: string; value: EquityGranularity }> = [
  { label: '按日', value: 'day' },
  { label: '按笔', value: 'trade' }
]
const equityRange = ref<EquityRange>('all')
const equityGranularity = ref<EquityGranularity>('day')

function currentMonthKey(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}
const calendarMonth = ref(currentMonthKey())
const monthSelectOptions = computed(() => {
  const [y, m] = currentMonthKey().split('-').map(Number)
  const opts: Array<{ label: string; value: string }> = []
  for (let i = 0; i < 24; i += 1) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1))
    const val = d.toISOString().slice(0, 7)
    opts.push({ label: `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月`, value: val })
  }
  return opts
})
const showAllReconcile = ref(false)

async function loadOverview(options: { refresh?: boolean } = {}) {
  if (options.refresh) refreshing.value = true
  else loading.value = true
  failure.value = ''
  try {
    const res = await api.get<CurrencyOverviewResponse>(`/currency/overview${options.refresh ? '?refresh=1' : ''}`)
    data.value = res
    localMode.value = res.settings.mode
    if (res.settings.fixed_rate !== null) fixedRateInput.value = String(res.settings.fixed_rate)
  } catch (error) {
    failure.value = error instanceof Error ? error.message : '人民币看板数据加载失败'
  } finally {
    loading.value = false
    refreshing.value = false
  }
}

async function applyMode(mode: CurrencyMode) {
  if (savingMode.value) return
  if (mode === 'fixed') {
    // 已有固定汇率直接生效；未填时先切到输入界面等用户填入
    localMode.value = 'fixed'
    const existing = data.value?.settings.fixed_rate
    if (existing === null || existing === undefined) {
      message.info('请输入一个固定汇率（如 6.68），再点「应用固定汇率」')
      return
    }
    if (data.value?.settings.mode === 'fixed') return
  }
  await saveModeToServer({ mode })
}

async function applyFixedRate() {
  const value = Number(fixedRateInput.value)
  if (!Number.isFinite(value) || value < 1 || value > 50) {
    message.warning('请输入 1–50 之间的有效汇率数值（如 6.68）')
    return
  }
  await saveModeToServer({ mode: 'fixed', fixed_rate: value })
}

async function saveModeToServer(patch: { mode: CurrencyMode; fixed_rate?: number }) {
  savingMode.value = true
  try {
    await api.put('/currency/settings', patch)
    localMode.value = patch.mode
    await loadOverview()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存汇率口径失败')
    if (data.value) localMode.value = data.value.settings.mode
  } finally {
    savingMode.value = false
  }
}

onMounted(() => void loadOverview())

const cnyTrades = computed<CnyTradeInput[]>(() =>
  (data.value?.trades || []).map((t) => ({
    id: t.id,
    symbol: t.symbol,
    direction: t.direction,
    lots: Number(t.lots || 0),
    entry_time: t.entry_time,
    return_amount: Number(t.return_amount || 0),
    usd_amount: Number(t.usd_amount || 0),
    rate_used: Number(t.rate_used || 0),
    rate_date: t.rate_date,
    result: t.result ?? null
  }))
)
const usdTradesAsBase = computed<EquityTrade[]>(() =>
  cnyTrades.value.map((t) => ({ ...t, return_amount: t.usd_amount }))
)
const cnyTradesAsEquity = computed<EquityTrade[]>(() =>
  cnyTrades.value.map((t) => ({ ...t, return_amount: t.return_amount }))
)

const kpis = computed(() => computeCurrencyKpis(cnyTrades.value))
const symbolRows = computed(() => computeCnySymbolRows(cnyTrades.value, 8))

// 使用标准 buildEquityPoints 以保证按日/按笔粒度与 USD 完全一致
const fullCnyEquityPoints = computed(() => buildEquityPoints(cnyTradesAsEquity.value, 'day'))
const fullUsdEquityPoints = computed(() => buildEquityPoints(usdTradesAsBase.value, 'day'))
const totalMaxDrawdownCny = computed(() => computeDrawdownStats(fullCnyEquityPoints.value))
const totalMaxDrawdownUsd = computed(() => computeDrawdownStats(fullUsdEquityPoints.value))

const cnyScopedTrades = computed(() => filterTradesInRange(cnyTradesAsEquity.value, equityRange.value))
const usdScopedTrades = computed(() => filterTradesInRange(usdTradesAsBase.value, equityRange.value))
const cnyEquityPoints = computed(() => buildEquityPoints(cnyScopedTrades.value, equityGranularity.value))
const cnyRangeNet = computed(() =>
  cnyEquityPoints.value.length ? cnyEquityPoints.value[cnyEquityPoints.value.length - 1].value : 0
)
const usdRangeNet = computed(() => {
  const pts = buildEquityPoints(usdScopedTrades.value, equityGranularity.value)
  return pts.length ? pts[pts.length - 1].value : 0
})
const cnyDrawdown = computed(() => computeDrawdownStats(cnyEquityPoints.value))
const cnyStreak = computed(() => computeLosingStreak(cnyEquityPoints.value))

const signClass = (v: number | null | undefined) => (Number(v || 0) >= 0 ? 'positive' : 'negative')
const ratio = (v: number | null | undefined) => (v === null || v === undefined ? '—' : Number(v).toFixed(2))

// ---------- 盈亏日历 ----------
const weekdays = ['一', '二', '三', '四', '五', '六', '日']
function shiftMonth(key: string, delta: number): string {
  const [y, m] = key.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 + delta, 1))
  return d.toISOString().slice(0, 7)
}
const monthTitle = computed(() => {
  const [y, m] = calendarMonth.value.split('-').map(Number)
  return `${y}年${m}月`
})
const monthDayMap = computed(() => {
  const map = new Map<string, { cny: number; usd: number; count: number }>()
  for (const t of cnyTrades.value) {
    if (!t.entry_time.startsWith(calendarMonth.value)) continue
    const key = t.entry_time.slice(0, 10)
    const cur = map.get(key) || { cny: 0, usd: 0, count: 0 }
    cur.cny += t.return_amount
    cur.usd += t.usd_amount
    cur.count += 1
    map.set(key, cur)
  }
  return map
})
const calendarCells = computed(() => {
  const [y, m] = calendarMonth.value.split('-').map(Number)
  const firstDowMonday0 = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const cells: Array<{
    key: string
    day: number
    inMonth: boolean
    item?: { cny: number; usd: number; count: number }
    colors: ReturnType<typeof calendarCellPalette>
  }> = []
  const maxAbs = Math.max(1, ...[...monthDayMap.value.values()].map((v) => Math.abs(v.cny)))
  const resolved = theme.resolved.value === 'dark' ? 'dark' : 'light'
  for (let i = 0; i < firstDowMonday0; i += 1) {
    cells.push({ key: `pad-s-${i}`, day: 0, inMonth: false, colors: calendarCellPalette(null, 1, resolved) })
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    const key = `${calendarMonth.value}-${String(day).padStart(2, '0')}`
    const item = monthDayMap.value.get(key)
    cells.push({
      key,
      day,
      inMonth: true,
      item,
      colors: calendarCellPalette(item ? item.cny : null, maxAbs, resolved)
    })
  }
  let padEnd = 0
  while (cells.length % 7 !== 0) {
    padEnd += 1
    cells.push({ key: `pad-e-${padEnd}`, day: 0, inMonth: false, colors: calendarCellPalette(null, 1, resolved) })
  }
  return cells
})
const swatches = computed(() => legendSwatches(theme.resolved.value === 'dark' ? 'dark' : 'light'))
const monthSummaryCny = computed(() => {
  let cny = 0
  let usd = 0
  let tradedDays = 0
  let winDays = 0
  let lossDays = 0
  let best: { date: string; cny: number } | null = null
  let worst: { date: string; cny: number } | null = null
  for (const [date, v] of monthDayMap.value) {
    cny += v.cny
    usd += v.usd
    tradedDays += 1
    if (v.cny > 0) winDays += 1
    else if (v.cny < 0) lossDays += 1
    if (!best || v.cny > best.cny) best = { date, cny: v.cny }
    if (!worst || v.cny < worst.cny) worst = { date, cny: v.cny }
  }
  return {
    netCny: Math.round(cny * 100) / 100,
    netUsd: Math.round(usd * 100) / 100,
    tradedDays,
    winDays,
    lossDays,
    best: best && best.cny > 0 ? best : null,
    worst: worst && worst.cny < 0 ? worst : null
  }
})
function cellCompactText(value: number): string {
  return `${value >= 0 ? '+' : '-'}${Math.round(Math.abs(value)).toLocaleString('en-US')}`
}
function cellTitle(key: string): string {
  const item = monthDayMap.value.get(key)
  if (!item) return `${key}：无交易`
  return `${key}：人民币 ${formatCny(item.cny)}（USD ${item.usd >= 0 ? '+' : ''}${item.usd.toFixed(2)}），共 ${item.count} 笔`
}

// ---------- 汇率对账表 ----------
const reconcileRows = computed(() => {
  const all = data.value?.daily_reconcile || []
  return showAllReconcile.value ? all : all.slice(0, 31)
})
const hasMixedRateDay = computed(() => (data.value?.daily_reconcile || []).some((d) => d.mixed))

// ---------- 人民币海报导出 ----------
function loadCnyPosterData(_options: PosterExportOptions): Promise<PosterData> {
  const series: PosterSeriesItem[] = [...(data.value?.daily_reconcile || [])]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      period: d.date,
      trades: d.trade_count,
      wins: d.wins,
      losses: d.losses,
      total_return: d.cny_net
    }))
  return Promise.resolve({ trades: cnyTradesAsEquity.value, series })
}
</script>

<template>
  <div class="cny-dashboard-panel">
    <!-- 口径切换与导出 -->
    <div class="panel cny-toolbar">
      <div class="cny-toolbar-top">
        <div class="equity-segments" role="group" aria-label="汇率折算口径">
          <button
            type="button"
            :class="{ active: localMode === 'latest' }"
            :disabled="savingMode"
            @click="applyMode('latest')"
          >
            按最新汇率统一折算
          </button>
          <button
            type="button"
            :class="{ active: localMode === 'daily' }"
            :disabled="savingMode"
            @click="applyMode('daily')"
          >
            按平仓日历史汇率
          </button>
          <button
            type="button"
            :class="{ active: localMode === 'fixed' }"
            :disabled="savingMode"
            @click="applyMode('fixed')"
          >
            手动固定汇率
          </button>
        </div>
        <div class="cny-toolbar-actions">
          <n-button size="small" secondary :loading="refreshing" @click="loadOverview({ refresh: true })"
            >刷新汇率</n-button
          >
          <n-button size="small" type="primary" class="cny-export-btn" @click="showExport = true"
            >下载人民币报告</n-button
          >
        </div>
      </div>

      <div v-if="localMode === 'fixed'" class="cny-fixed-input-row">
        <label for="cny-fixed-rate-input">固定汇率（1 USD = ? CNY）</label>
        <input
          id="cny-fixed-rate-input"
          v-model="fixedRateInput"
          type="number"
          step="0.0001"
          min="1"
          max="50"
          class="native-input cny-fixed-input"
          placeholder="如 6.68"
        />
        <n-button type="primary" size="small" :loading="savingMode" @click="applyFixedRate">应用固定汇率</n-button>
      </div>

      <div v-if="data" class="cny-rate-info">
        <div class="cny-rate-main">
          <small>当前生效参考汇率</small>
          <strong>{{ data.rate_info.effective_rate > 0 ? data.rate_info.effective_rate.toFixed(4) : '—' }}</strong>
          <span class="cny-rate-source">{{ data.rate_info.source_label }}</span>
        </div>
        <div class="cny-rate-meta">
          <span>汇率日期：{{ localMode === 'fixed' ? '手动指定' : data.rate_info.rate_date || '—' }}</span>
          <span>最后更新（北京）：{{ data.rate_info.fetched_at || '—' }}</span>
          <span v-if="data.rate_info.cached_days"
            >已缓存历史汇率 {{ data.rate_info.cached_days }} 天（历史永久缓存，省接口额度）</span
          >
        </div>
      </div>
      <n-alert v-if="data?.rate_info.warning" type="warning" :bordered="false" class="cny-rate-warning">
        {{ data.rate_info.warning }}
      </n-alert>
    </div>

    <div v-if="loading" class="loading-center panel"><n-spin size="large" /></div>
    <div v-else-if="failure" class="panel cny-error-box">
      <strong>加载失败</strong>
      <p>{{ failure }}</p>
      <n-button type="primary" size="small" @click="loadOverview()">重试</n-button>
    </div>

    <template v-else-if="data">
      <!-- 核心指标卡 -->
      <div class="cny-kpi-grid">
        <div class="panel metric-card">
          <div class="metric-label">净盈亏（CNY）</div>
          <div class="metric-value" :class="signClass(kpis.netCny)">{{ formatCny(kpis.netCny) }}</div>
          <div class="metric-note">{{ formatUsdRef(kpis.netUsd) }} · 共 {{ kpis.count }} 笔</div>
        </div>
        <div class="panel metric-card">
          <div class="metric-label">胜率</div>
          <div class="metric-value positive">{{ kpis.winRate.toFixed(1) }}%</div>
          <div class="metric-note">
            胜 {{ kpis.wins }} / 败 {{ kpis.losses }} / 平 {{ kpis.breakevens }}（与 USD 一致）
          </div>
        </div>
        <div class="panel metric-card">
          <div class="metric-label">利润因子</div>
          <div class="metric-value">{{ ratio(kpis.profitFactor) }}</div>
          <div class="metric-note">总盈利 ÷ 总亏损</div>
        </div>
        <div class="panel metric-card">
          <div class="metric-label">单笔期望（CNY）</div>
          <div class="metric-value" :class="signClass(kpis.expectancyCny)">{{ formatCny(kpis.expectancyCny) }}</div>
          <div class="metric-note">{{ formatUsdRef(kpis.expectancyUsd) }}</div>
        </div>
        <div class="panel metric-card">
          <div class="metric-label">最大回撤（CNY）</div>
          <div class="metric-value negative">
            {{ totalMaxDrawdownCny.maxAmount > 0 ? formatCny(-totalMaxDrawdownCny.maxAmount) : '¥0.00' }}
          </div>
          <div class="metric-note">{{ formatUsdRef(-totalMaxDrawdownUsd.maxAmount) }}</div>
        </div>
        <div class="panel metric-card">
          <div class="metric-label">总手数（不换算）</div>
          <div class="metric-value">{{ kpis.totalLots.toFixed(2) }}</div>
          <div class="metric-note">手数与 USD 看板完全相同</div>
        </div>
      </div>

      <!-- 收益曲线 -->
      <div class="panel equity-panel cny-equity-panel">
        <div class="panel-head equity-head">
          <div>
            <h3>收益曲线（人民币 ¥）</h3>
            <span class="subtle">累计人民币盈亏 · 手数与价格不参与换算</span>
          </div>
          <div class="equity-switch">
            <div class="equity-segments" role="group" aria-label="人民币曲线时间范围">
              <button
                v-for="item in ranges"
                :key="item.value"
                type="button"
                :class="{ active: equityRange === item.value }"
                @click="equityRange = item.value"
              >
                {{ item.label }}
              </button>
            </div>
            <div class="equity-segments" role="group" aria-label="人民币曲线粒度">
              <button
                v-for="item in granularities"
                :key="item.value"
                type="button"
                :class="{ active: equityGranularity === item.value }"
                @click="equityGranularity = item.value"
              >
                {{ item.label }}
              </button>
            </div>
          </div>
        </div>
        <template v-if="cnyEquityPoints.length">
          <div class="equity-stats">
            <div class="equity-stat">
              <span>区间净盈亏（CNY）</span>
              <strong :class="signClass(cnyRangeNet)">{{ formatCny(cnyRangeNet) }}</strong>
              <small>{{ formatUsdRef(usdRangeNet) }}</small>
            </div>
            <div class="equity-stat">
              <span>最大回撤（CNY）</span>
              <strong :class="cnyDrawdown.maxAmount > 0 ? 'negative' : ''">
                {{ cnyDrawdown.maxAmount > 0 ? formatCny(-cnyDrawdown.maxAmount) : '¥0.00' }}
              </strong>
              <small>{{
                cnyDrawdown.maxAmount > 0
                  ? `${cnyDrawdown.peakDate?.slice(5)} → ${cnyDrawdown.troughDate?.slice(5)}`
                  : '区间内未出现回撤'
              }}</small>
            </div>
            <div class="equity-stat">
              <span>最长回撤期</span>
              <strong>{{ cnyDrawdown.longestPoints ? `${cnyDrawdown.longestPoints} 个节点` : '—' }}</strong>
              <small>{{ cnyDrawdown.longestRecovered ? '已收复高点' : '尚未收复' }}</small>
            </div>
            <div class="equity-stat">
              <span>最长连亏</span>
              <strong :class="cnyStreak.count ? 'negative' : ''">{{
                cnyStreak.count ? `${cnyStreak.count} ${equityGranularity === 'day' ? '日' : '笔'}` : '—'
              }}</strong>
              <small v-if="cnyStreak.count">合计 {{ formatCny(cnyStreak.amount) }}</small>
              <small v-else>没有连续亏损</small>
            </div>
          </div>
          <div class="equity-body">
            <EquityChart :points="cnyEquityPoints" :granularity="equityGranularity" :positive="cnyRangeNet >= 0" />
          </div>
        </template>
        <div v-else class="empty-box equity-empty"><strong>该范围内没有已出结果的交易</strong></div>
      </div>

      <!-- 盈亏日历 -->
      <div class="panel cny-calendar-panel">
        <div class="panel-head cny-cal-head">
          <div>
            <h3>盈亏日历（人民币 ¥）</h3>
            <span class="subtle">格子内为整数人民币金额，悬停查看精确 CNY 与 USD 对照</span>
          </div>
          <div class="cny-month-nav">
            <n-button size="small" secondary @click="calendarMonth = shiftMonth(calendarMonth, -1)">‹ 上月</n-button>
            <input
              v-model="calendarMonth"
              type="month"
              class="native-input cny-month-input"
              aria-label="人民币日历月份"
            />
            <n-button size="small" secondary @click="calendarMonth = shiftMonth(calendarMonth, 1)">下月 ›</n-button>
          </div>
        </div>

        <div class="cny-month-summary">
          <div>
            <span>本月净盈亏</span>
            <strong :class="signClass(monthSummaryCny.netCny)">{{ formatCny(monthSummaryCny.netCny) }}</strong>
            <small>{{ formatUsdRef(monthSummaryCny.netUsd) }}</small>
          </div>
          <div>
            <span>交易天数</span>
            <strong>{{ monthSummaryCny.tradedDays }} 天</strong>
            <small>{{ monthTitle }}</small>
          </div>
          <div>
            <span>盈 / 亏天数</span>
            <strong>{{ monthSummaryCny.winDays }} 盈 / {{ monthSummaryCny.lossDays }} 亏</strong>
            <small>按人民币当日盈亏方向</small>
          </div>
          <div>
            <span>最佳交易日</span>
            <strong class="positive">{{ monthSummaryCny.best ? formatCny(monthSummaryCny.best.cny) : '—' }}</strong>
            <small>{{ monthSummaryCny.best?.date || '本月暂无盈利日' }}</small>
          </div>
          <div>
            <span>最差交易日</span>
            <strong class="negative">{{ monthSummaryCny.worst ? formatCny(monthSummaryCny.worst.cny) : '—' }}</strong>
            <small>{{ monthSummaryCny.worst?.date || '本月无亏损日' }}</small>
          </div>
        </div>

        <div class="cny-cal-weekdays">
          <span v-for="w in weekdays" :key="w">周{{ w }}</span>
        </div>
        <div class="cny-cal-grid">
          <div
            v-for="cell in calendarCells"
            :key="cell.key"
            class="cny-cal-cell"
            :class="{ 'is-out': !cell.inMonth, 'has-trades': Boolean(cell.item) }"
            :style="
              cell.inMonth
                ? { background: cell.colors.bg, borderColor: cell.colors.border }
                : { background: 'transparent' }
            "
            :title="cell.inMonth ? cellTitle(cell.key) : ''"
          >
            <template v-if="cell.inMonth">
              <span class="cny-cal-day" :style="{ color: cell.colors.day }">{{ cell.day }}</span>
              <template v-if="cell.item">
                <strong class="cny-cal-val" :style="{ color: cell.colors.value }">{{
                  cellCompactText(cell.item.cny)
                }}</strong>
                <small class="cny-cal-count" :style="{ color: cell.colors.sub }">{{ cell.item.count }} 笔</small>
              </template>
              <small v-else class="cny-cal-none">—</small>
            </template>
          </div>
        </div>
        <div class="cny-cal-legend">
          <span>亏损</span>
          <i v-for="(color, i) in swatches" :key="i" :style="{ background: color }"></i>
          <span>盈利</span>
        </div>
      </div>

      <!-- 品种人民币盈亏 -->
      <div class="panel cny-symbols-panel">
        <div class="panel-head">
          <div>
            <h3>品种盈亏排行（人民币 ¥）</h3>
            <span class="subtle">按人民币净盈亏从高到低排列，右侧小字为 USD 原值</span>
          </div>
        </div>
        <div v-if="symbolRows.length" class="cny-symbol-list">
          <div v-for="row in symbolRows" :key="row.symbol" class="cny-symbol-row">
            <div class="cny-symbol-name">
              <strong>{{ row.symbol }}</strong>
              <small>{{ row.count }} 笔 · 胜率 {{ row.winRate.toFixed(0) }}% · {{ row.lots.toFixed(2) }} 手</small>
            </div>
            <div class="cny-symbol-values">
              <b :class="signClass(row.netCny)">{{ formatCny(row.netCny) }}</b>
              <small>{{ formatUsdRef(row.netUsd) }}</small>
            </div>
          </div>
        </div>
        <div v-else class="empty-box compact"><strong>暂无已出结果的品种交易</strong></div>
      </div>

      <!-- 汇率对账明细表 -->
      <div class="panel cny-reconcile-panel">
        <div class="panel-head">
          <div>
            <h3>汇率对账明细（按日汇总）</h3>
            <span class="subtle">
              日期与原 USD 看板日历完全一致（按开仓自然日汇总）；USD × 折算汇率 = CNY 人民币金额
            </span>
          </div>
          <n-button
            v-if="(data.daily_reconcile?.length || 0) > 31"
            size="small"
            secondary
            @click="showAllReconcile = !showAllReconcile"
          >
            {{ showAllReconcile ? '收起为近 31 天' : `查看全部 ${data.daily_reconcile.length} 天` }}
          </n-button>
        </div>
        <p v-if="hasMixedRateDay" class="cny-mixed-tip">
          带 * 的日期含跨日平仓（同日各笔采用不同历史汇率），显示加权平均汇率。
        </p>
        <div class="cny-reconcile-scroll">
          <table class="cny-reconcile-table">
            <thead>
              <tr>
                <th>日期</th>
                <th class="num">笔数</th>
                <th class="num">USD 净盈亏</th>
                <th class="num">折算汇率</th>
                <th class="num">CNY 净盈亏</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in reconcileRows" :key="row.date">
                <td>{{ row.date }}</td>
                <td class="num">{{ row.trade_count }}</td>
                <td class="num" :class="signClass(row.usd_net)">
                  {{ row.usd_net >= 0 ? '+' : '' }}{{ row.usd_net.toFixed(2) }}
                </td>
                <td class="num">{{ row.rate_avg.toFixed(4) }}{{ row.mixed ? '*' : '' }}</td>
                <td class="num strong" :class="signClass(row.cny_net)">{{ formatCny(row.cny_net) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td>合计</td>
                <td class="num">{{ kpis.count }}</td>
                <td class="num" :class="signClass(kpis.netUsd)">
                  {{ kpis.netUsd >= 0 ? '+' : '' }}{{ kpis.netUsd.toFixed(2) }}
                </td>
                <td class="num">—</td>
                <td class="num strong" :class="signClass(kpis.netCny)">{{ formatCny(kpis.netCny) }}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </template>

    <DashboardImageDialog v-model:show="showExport" kind="all" :load-data="loadCnyPosterData" currency-symbol="¥" />
  </div>
</template>

<style scoped>
.cny-dashboard-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.cny-toolbar {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cny-toolbar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.cny-toolbar-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.cny-fixed-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.cny-fixed-input-row label {
  font-size: 12.5px;
  color: var(--text-2);
}
.cny-fixed-input {
  width: 160px;
}
.cny-rate-info {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}
.cny-rate-main {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.cny-rate-main small {
  color: var(--muted);
  font-size: 12px;
}
.cny-rate-main strong {
  font-size: 24px;
  color: var(--text-strong);
  font-variant-numeric: tabular-nums;
}
.cny-rate-source {
  font-size: 12px;
  color: var(--accent);
  background: var(--accent-soft);
  padding: 3px 8px;
  border-radius: 6px;
}
.cny-rate-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  font-size: 11.5px;
  color: var(--muted);
}
.cny-error-box {
  text-align: center;
  padding: 30px 16px;
}
.cny-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(192px, 1fr));
  gap: 12px;
}
.cny-kpi-grid .metric-value {
  font-size: 24px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.cny-month-select {
  width: 134px;
}
.metric-note {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.45;
}
.cny-calendar-panel,
.cny-symbols-panel,
.cny-reconcile-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cny-cal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.cny-month-nav {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cny-month-input {
  width: 148px;
  min-height: 32px;
  font-size: 13px;
}
.cny-month-summary {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
  background: var(--panel-2);
  border-radius: 12px;
  padding: 12px;
}
.cny-month-summary > div {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.cny-month-summary span {
  font-size: 11.5px;
  color: var(--muted);
}
.cny-month-summary strong {
  font-size: 16px;
  font-variant-numeric: tabular-nums;
}
.cny-month-summary small {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cny-cal-weekdays,
.cny-cal-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 8px;
}
.cny-cal-weekdays span {
  text-align: center;
  font-size: 12px;
  color: var(--muted);
  font-weight: 600;
}
.cny-cal-cell {
  min-height: 78px;
  border-radius: 10px;
  border: 1px solid transparent;
  padding: 8px 9px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 3px;
}
.cny-cal-cell.is-out {
  opacity: 0;
}
.cny-cal-cell.has-trades {
  cursor: default;
}
.cny-cal-day {
  font-size: 11.5px;
  font-weight: 600;
}
.cny-cal-val {
  font-size: 14.5px;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
.cny-cal-count,
.cny-cal-none {
  font-size: 10.5px;
  opacity: 0.85;
}
.cny-cal-none {
  color: var(--muted);
}
.cny-cal-legend {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  font-size: 11px;
  color: var(--muted);
}
.cny-cal-legend i {
  width: 16px;
  height: 10px;
  border-radius: 3px;
  display: inline-block;
}
.cny-symbol-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cny-symbol-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--panel-2);
}
.cny-symbol-name {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.cny-symbol-name strong {
  font-size: 13.5px;
}
.cny-symbol-name small {
  font-size: 11.5px;
  color: var(--muted);
}
.cny-symbol-values {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
}
.cny-symbol-values b {
  font-size: 15px;
  font-variant-numeric: tabular-nums;
}
.cny-symbol-values small {
  font-size: 11px;
  color: var(--muted);
}
.cny-mixed-tip {
  margin: -4px 0 0;
  font-size: 11.5px;
  color: var(--muted);
}
.cny-reconcile-scroll {
  overflow-x: auto;
}
.cny-reconcile-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.cny-reconcile-table th,
.cny-reconcile-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
  text-align: left;
  white-space: nowrap;
}
.cny-reconcile-table th {
  color: var(--muted);
  font-weight: 600;
  font-size: 12px;
  background: var(--panel-2);
}
.cny-reconcile-table .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.cny-reconcile-table td.strong {
  font-weight: 700;
}
.cny-reconcile-table tfoot td {
  font-weight: 700;
  border-top: 2px solid var(--line);
  border-bottom: none;
}
@media (max-width: 767px) {
  .cny-rate-meta {
    align-items: flex-start;
  }
  .cny-month-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .cny-cal-weekdays,
  .cny-cal-grid {
    gap: 4px;
  }
  .cny-cal-cell {
    min-height: 64px;
    padding: 5px 5px;
    border-radius: 7px;
  }
  .cny-cal-val {
    font-size: 11.5px;
  }
  .cny-cal-count {
    font-size: 9.5px;
  }
  .cny-cal-head {
    flex-direction: column;
    align-items: stretch;
  }
  .cny-month-nav {
    justify-content: space-between;
  }
}
</style>
