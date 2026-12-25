<script setup lang="ts">
import { computed, h, onMounted, reactive, ref, watch } from 'vue'
import { NButton, NPopover, NSpace, NTag, useDialog, useMessage, type DataTableColumns } from 'naive-ui'
import { api, ApiError } from '../services/api'
import { useSettingsStore } from '../stores/settings'
import { useRoute, useRouter } from 'vue-router'
import type { Trade } from '../types'
import DashboardShareDialog from '../components/DashboardShareDialog.vue'
import DashboardImageDialog from '../components/DashboardImageDialog.vue'
import DisciplineReviewPanel from '../components/DisciplineReviewPanel.vue'
import {
  DASHBOARD_IMAGE_OPTIONS,
  buildMonthList,
  type DashboardImageKind,
  type DashboardImageOptions
} from '../lib/dashboard-export'

interface DailyChart {
  id: number
  trade_date: string
  image_id: number
  image_url: string
  created_at: string
  updated_at: string
}
function localDateKey(date: Date) {
  const year = date.getFullYear(),
    month = String(date.getMonth() + 1).padStart(2, '0'),
    day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}
function clockText(date: Date) {
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((v) => String(v).padStart(2, '0')).join(':')
}
function splitTradeTime(value: unknown) {
  const text = String(value || '').trim()
  if (!text) return { date: '', clock: '' }
  const [date, clock = ''] = text.split(/[ T]/)
  return { date, clock }
}
function joinTradeTime(date: unknown, clock: unknown) {
  const day = String(date || '').trim()
  const rawClock = String(clock || '').trim()
  if (!day) return ''
  if (!rawClock) return day
  const parts = rawClock.split(':')
  const [hour = '0', minute = '0', second = '0'] = parts.map((part) => part.padStart(2, '0'))
  return `${day} ${hour}:${minute}:${second}`
}
function formatTradeTime(value: unknown) {
  const parts = splitTradeTime(value)
  if (!parts.date) return '—'
  return parts.clock ? `${parts.date} ${parts.clock}` : parts.date
}
const todayKey = localDateKey(new Date()),
  yesterday = new Date()
yesterday.setDate(yesterday.getDate() - 1)
const message = useMessage(),
  dialog = useDialog(),
  settings = useSettingsStore(),
  route = useRoute(),
  router = useRouter()
const view = ref<'records' | 'review'>(route.query.tab === 'review' ? 'review' : 'records')
function switchView(next: 'records' | 'review') {
  view.value = next
  void router.replace({
    path: route.path,
    query: next === 'review' ? { tab: 'review' } : route.query.trade ? { trade: String(route.query.trade) } : {}
  })
}
const loading = ref(false),
  saving = ref(false),
  deletingReview = ref(false),
  trades = ref<Trade[]>([]),
  total = ref(0),
  page = ref(1),
  showForm = ref(false),
  showDetail = ref(false),
  editingId = ref<number | null>(null),
  detail = ref<Trade | null>(null)
const showShare = ref(false),
  showImageDialog = ref(false),
  imageKind = ref<DashboardImageKind | null>(null),
  calendarMonths = ref(buildMonthList(''))
async function openImageDialog(kind: DashboardImageKind) {
  imageKind.value = kind
  showImageDialog.value = true
  if (kind === 'calendar' || kind === 'all' || kind === 'custom') {
    try {
      const data = await api.get<{ series: Array<{ period: string }> }>('/stats/series?granularity=month&limit=120')
      const earliest = data.series?.length ? String(data.series[data.series.length - 1].period).slice(0, 7) : ''
      calendarMonths.value = buildMonthList(earliest)
    } catch {
      /* 保留默认的近 12 个月 */
    }
  }
}
function exportImage(options: DashboardImageOptions) {
  const kind = imageKind.value
  if (!kind) return
  showImageDialog.value = false
  router.push({
    path: '/dashboard',
    query: {
      export: kind,
      range: options.range,
      granularity: options.granularity,
      month: options.month,
      blocks: options.blocks.join(',')
    }
  })
}
const dailyChartDate = ref(localDateKey(yesterday)),
  dailyChart = ref<DailyChart | null>(null),
  loadingDailyChart = ref(false),
  uploadingDailyChart = ref(false),
  missingChartDates = ref<string[]>([])
const filters = reactive({ symbol: null as string | null, result: '', direction: '', timeframe: null as string | null })
const form = reactive<any>({
  symbol: null,
  lots: 1,
  entry_price: null,
  exit_price: null,
  direction: '多',
  entry_date: todayKey,
  entry_clock: '',
  exit_date: '',
  exit_clock: '',
  timeframe: [] as string[],
  trade_type: null,
  market_cycle: null,
  patterns: [],
  trade_logic: '',
  exit_type: null,
  return_amount: null,
  risk_reward_ratio: null,
  review: ''
})
const options = (key: string) =>
  computed(() =>
    (settings.groups[key] || []).filter((v) => v.is_active).map((v) => ({ label: v.label, value: v.value }))
  )
const symbols = options('symbol'),
  timeframes = options('timeframe'),
  tradeTypes = options('trade_type'),
  cycles = options('market_cycle'),
  patterns = options('pattern'),
  exitTypes = options('exit_type')
const formSymbols = computed(() => {
  const result = [...symbols.value]
  const current = String(form.symbol || '').trim()
  if (current && !result.some((item) => item.value === current))
    result.unshift({ label: `${current}（历史品种）`, value: current })
  return result
})
const pageReturn = computed(() => trades.value.reduce((sum, item) => sum + Number(item.return_amount || 0), 0))
const pageWinRate = computed(() =>
  trades.value.length ? (trades.value.filter((v) => v.result === '胜').length / trades.value.length) * 100 : 0
)
function money(v: number | null | undefined) {
  if (v === null || v === undefined) return '—'
  return `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)}`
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
function displayTimeframes(value: unknown) {
  return splitTimeframes(value).join(' / ') || '—'
}
function formatRatio(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 4 })
}
function formatPrice(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 8 })
}
async function load() {
  loading.value = true
  try {
    const q = new URLSearchParams({ page: String(page.value), limit: '30' })
    if (filters.symbol) q.set('symbol', filters.symbol)
    if (filters.result) q.set('result', filters.result)
    if (filters.direction) q.set('direction', filters.direction)
    if (filters.timeframe) q.set('timeframe', filters.timeframe)
    const data = await api.get<{ trades: Trade[]; total: number }>(`/trades?${q}`)
    trades.value = data.trades
    total.value = data.total
  } finally {
    loading.value = false
  }
}
async function open(trade?: Trade) {
  await settings.load(true)
  const source = trade ? await api.get<Trade>(`/trades/${trade.id}`) : null
  editingId.value = source?.id || null
  const entryParts = splitTradeTime(source?.entry_time)
  const exitParts = splitTradeTime(source?.exit_time)
  Object.assign(
    form,
    source
      ? {
          ...source,
          entry_date: entryParts.date || todayKey,
          entry_clock: entryParts.clock,
          exit_date: exitParts.date,
          exit_clock: exitParts.clock,
          timeframe: splitTimeframes(source.timeframe),
          patterns: source.patterns ? source.patterns.split(',').map((v) => v.trim()) : []
        }
      : {
          symbol: symbols.value[0]?.value || null,
          lots: 1,
          entry_price: null,
          exit_price: null,
          direction: '多',
          entry_date: todayKey,
          entry_clock: clockText(new Date()),
          exit_date: '',
          exit_clock: '',
          timeframe: timeframes.value[0]?.value ? [timeframes.value[0].value] : [],
          trade_type: null,
          market_cycle: null,
          patterns: [],
          trade_logic: '',
          exit_type: null,
          return_amount: null,
          risk_reward_ratio: null,
          review: ''
        }
  )
  showForm.value = true
}
function optionalText(value: unknown) {
  const text = String(value ?? '').trim()
  return text || null
}
async function save() {
  if (!String(form.symbol || '').trim()) return message.error('请填写交易品种')
  if (!String(form.entry_date || '').trim()) return message.error('请选择开仓日期')
  const entryTime = joinTradeTime(form.entry_date, form.entry_clock)
  let exitDate = String(form.exit_date || '').trim()
  const exitClock = String(form.exit_clock || '').trim()
  if (exitDate && !exitClock) return message.error('请填写平仓时间（时:分:秒），或清空平仓日期')
  if (!exitDate && exitClock) exitDate = String(form.entry_date).trim()
  const exitTime = exitDate && exitClock ? joinTradeTime(exitDate, exitClock) : null
  if (exitTime && entryTime && exitTime < entryTime) return message.error('平仓时间不能早于开仓时间')
  if (!Number(form.lots) || Number(form.lots) <= 0) return message.error('手数必须大于 0')
  if (!Array.isArray(form.timeframe) || !form.timeframe.length) return message.error('请至少选择一个时间级别')
  const returnAmount = form.return_amount === null || form.return_amount === '' ? null : Number(form.return_amount)
  const riskRewardRatio =
    form.risk_reward_ratio === null || form.risk_reward_ratio === '' ? null : Number(form.risk_reward_ratio)
  const numberOrNull = (value: unknown) =>
    value === null || value === '' || value === undefined ? null : Number(value)
  const prices = [numberOrNull(form.entry_price), numberOrNull(form.exit_price)]
  if (prices.some((value) => value !== null && (!Number.isFinite(value) || value < 0)))
    return message.error('开仓和平仓价格必须是大于或等于 0 的数字')
  const payload = {
    symbol: String(form.symbol).trim(),
    code: optionalText(form.code),
    entry_time: entryTime,
    exit_time: exitTime,
    lots: Number(form.lots),
    entry_price: prices[0],
    exit_price: prices[1],
    direction: form.direction,
    timeframe: form.timeframe,
    trade_type: optionalText(form.trade_type),
    market_cycle: optionalText(form.market_cycle),
    patterns: Array.isArray(form.patterns) && form.patterns.length ? form.patterns.join(',') : null,
    trade_logic: optionalText(form.trade_logic),
    exit_type: optionalText(form.exit_type),
    return_amount: returnAmount,
    risk_reward_ratio: riskRewardRatio,
    result: returnAmount === null ? null : returnAmount > 0 ? '胜' : returnAmount < 0 ? '败' : '平',
    review: optionalText(form.review)
  }
  saving.value = true
  try {
    if (editingId.value) await api.put(`/trades/${editingId.value}`, payload)
    else await api.post('/trades', payload)
    message.success(editingId.value ? '交易已更新' : '交易已添加')
    showForm.value = false
    await load()
  } catch (error) {
    const detail = error instanceof ApiError && (error.data as any)?.issues?.[0]
    message.error(
      detail
        ? `${error.message}：${detail.path} ${detail.msg}`
        : error instanceof Error
          ? error.message
          : '保存交易失败'
    )
  } finally {
    saving.value = false
  }
}
function removeReview() {
  const current = detail.value
  if (!current?.id || !current.review) return
  dialog.warning({
    title: '删除这条复盘？',
    content: '只会清空这笔交易的复盘反馈文字，不会删除交易记录与价格、盈亏数据。',
    positiveText: '删除复盘',
    negativeText: '取消',
    async onPositiveClick() {
      deletingReview.value = true
      try {
        await api.put(`/trades/${current.id}`, { review: null })
        if (detail.value?.id === current.id) detail.value = { ...detail.value, review: null }
        const index = trades.value.findIndex((item) => item.id === current.id)
        if (index >= 0) trades.value[index] = { ...trades.value[index], review: null }
        message.success('复盘已删除')
      } catch (error) {
        message.error(error instanceof Error ? error.message : '删除复盘失败')
        return false
      } finally {
        deletingReview.value = false
      }
    }
  })
}
async function viewTrade(row: Trade) {
  try {
    detail.value = await api.get<Trade>(`/trades/${row.id}`)
    showDetail.value = true
  } catch (error) {
    message.error(error instanceof Error ? error.message : '交易详情加载失败')
  }
}
function tradeRowProps(row: Trade) {
  return {
    class: 'editable-row',
    title: '双击编辑交易',
    onDblclick: (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest('button,a')) return
      open(row)
    }
  }
}
function remove(row: Trade) {
  dialog.warning({
    title: '删除交易',
    content: `确定删除 ${row.symbol} 的这笔交易吗？`,
    positiveText: '删除',
    negativeText: '取消',
    async onPositiveClick() {
      try {
        await api.del(`/trades/${row.id}`)
        message.success('交易已删除')
        await load()
      } catch (error) {
        message.error(error instanceof Error ? error.message : '交易删除失败')
      }
    }
  })
}
async function loadDailyChart() {
  loadingDailyChart.value = true
  try {
    const data = await api.get<{ chart: DailyChart | null }>(`/daily-charts/${dailyChartDate.value}`)
    dailyChart.value = data.chart
  } finally {
    loadingDailyChart.value = false
  }
}
async function loadMissingChartDates() {
  try {
    const data = await api.get<{ dates: string[] }>('/daily-charts/missing-dates')
    missingChartDates.value = data.dates || []
    if (missingChartDates.value.length) dailyChartDate.value = missingChartDates.value[0]
  } catch {
    /* 接口不可用时保留默认日期 */
  }
}
async function uploadDailyChart(event: Event) {
  const input = event.target as HTMLInputElement,
    file = input.files?.[0]
  if (!file) return
  if (file.size > 10 * 1024 * 1024) {
    message.error('图片不能超过 10MB')
    input.value = ''
    return
  }
  uploadingDailyChart.value = true
  try {
    const body = new FormData()
    body.append('file', file)
    body.append('caption', `${dailyChartDate.value} 全天K线走势`)
    body.append('display_name', `${dailyChartDate.value} 全天K线走势`)
    body.append('tags', `日K线,${dailyChartDate.value}`)
    const result = await api.upload<{ id: number }>('/upload', body)
    await api.put(`/daily-charts/${dailyChartDate.value}`, { image_id: result.id })
    await Promise.all([loadDailyChart(), loadMissingChartDates(), load()])
    message.success(`${dailyChartDate.value} 的全天K线已关联到当日全部交易`)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '全天K线上传失败')
  } finally {
    uploadingDailyChart.value = false
    input.value = ''
  }
}
function removeDailyChart() {
  dialog.warning({
    title: '移除每日K线',
    content: `移除 ${dailyChartDate.value} 的K线关联吗？图片仍会保留在图床中。`,
    positiveText: '移除关联',
    negativeText: '取消',
    async onPositiveClick() {
      try {
        await api.del(`/daily-charts/${dailyChartDate.value}`)
        await Promise.all([loadDailyChart(), loadMissingChartDates(), load()])
        message.success('日期关联已移除')
      } catch (error) {
        message.error(error instanceof Error ? error.message : '移除失败')
      }
    }
  })
}
function chartForTrade(trade: Trade) {
  return trade.daily_chart_image || null
}
// 从看板「当日详情」跳转过来时（?trade=ID），直接打开这笔交易的详情。
async function openTradeFromQuery() {
  const id = Number(route.query.trade)
  if (!Number.isInteger(id) || id <= 0) return
  try {
    detail.value = await api.get<Trade>(`/trades/${id}`)
    showDetail.value = true
  } catch {
    /* 交易可能已被删除，停留在列表页即可 */
  }
}
function reviewCell(row: Trade) {
  const review = String(row.review || '').trim()
  if (!review) return '—'
  return h(
    NPopover,
    {
      trigger: 'hover',
      placement: 'top-start',
      showArrow: false,
      style: { maxWidth: 'min(420px, calc(100vw - 32px))' }
    },
    {
      trigger: () => h('span', { class: 'review-cell' }, review),
      default: () => h('div', { class: 'review-popover' }, review)
    }
  )
}
const columns: DataTableColumns<Trade> = [
  { title: '开仓时间', key: 'entry_time', width: 165, render: (r) => formatTradeTime(r.entry_time) },
  { title: '品种', key: 'symbol', width: 105, render: (r) => h('strong', r.symbol) },
  {
    title: '方向',
    key: 'direction',
    width: 65,
    render: (r) =>
      h(
        NTag,
        { size: 'small', type: r.direction === '多' ? 'success' : 'error', bordered: false },
        { default: () => r.direction }
      )
  },
  {
    title: '周期',
    key: 'timeframe',
    width: 110,
    ellipsis: { tooltip: true },
    render: (r) => displayTimeframes(r.timeframe)
  },
  { title: '复盘反馈', key: 'review', minWidth: 180, render: reviewCell },
  {
    title: '日K线',
    key: 'daily_chart_image',
    width: 82,
    render: (r) =>
      h(
        NTag,
        { size: 'small', type: r.daily_chart_image ? 'success' : 'default', bordered: false },
        { default: () => (r.daily_chart_image ? '已上传' : '待上传') }
      )
  },
  {
    title: '风险/回报比',
    key: 'risk_reward_ratio',
    width: 110,
    render: (r) => formatRatio(r.effective_rr ?? r.risk_reward_ratio)
  },
  {
    title: '回报',
    key: 'return_amount',
    width: 95,
    render: (r) =>
      h(
        'b',
        { class: r.return_amount !== null && Number(r.return_amount) >= 0 ? 'positive' : 'negative' },
        money(r.return_amount)
      )
  },
  {
    title: '结果',
    key: 'result',
    width: 70,
    render: (r) =>
      h(
        NTag,
        { size: 'small', type: r.result === '胜' ? 'success' : r.result === '败' ? 'error' : 'default' },
        { default: () => r.result || '—' }
      )
  },
  {
    title: '操作',
    key: 'actions',
    width: 168,
    fixed: 'right',
    render: (r) =>
      h(NSpace, { size: 5 }, () => [
        h(NButton, { size: 'tiny', onClick: () => viewTrade(r) }, { default: () => '查看' }),
        h(NButton, { size: 'tiny', onClick: () => open(r) }, { default: () => '编辑' }),
        h(NButton, { size: 'tiny', type: 'error', ghost: true, onClick: () => remove(r) }, { default: () => '删除' })
      ])
  }
]
watch(
  () => [filters.symbol, filters.result, filters.direction, filters.timeframe],
  () => {
    page.value = 1
    load()
  }
)
watch(page, load)
watch(dailyChartDate, loadDailyChart)
onMounted(async () => {
  await Promise.all([settings.load(true), load(), loadDailyChart(), loadMissingChartDates()])
  await openTradeFromQuery()
})
</script>
<template>
  <section class="page">
    <header class="page-head">
      <div>
        <h1>交易日志</h1>
        <p>{{ view === 'review' ? 'AI 分析当天交易与 K 线，结果自动上传到笔记' : '记录交易与复盘反馈' }}</p>
      </div>
      <div v-if="view === 'records'" class="page-actions">
        <n-button @click="showShare = true">分享看板</n-button
        ><n-dropdown trigger="click" :options="DASHBOARD_IMAGE_OPTIONS" @select="openImageDialog"
          ><n-button>下载图片</n-button></n-dropdown
        ><n-button type="primary" @click="open()">新增交易</n-button>
      </div>
    </header>
    <div class="journal-tabs" role="tablist" aria-label="交易日志功能">
      <button
        type="button"
        role="tab"
        :aria-selected="view === 'records'"
        :class="{ active: view === 'records' }"
        @click="switchView('records')"
      >
        交易记录
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="view === 'review'"
        :class="{ active: view === 'review' }"
        @click="switchView('review')"
      >
        纪律复盘
      </button>
    </div>
    <template v-if="view === 'records'">
      <div class="journal-page-summary">
        <span>当前页 {{ loading ? '…' : trades.length }} 笔</span
        ><b :class="pageReturn >= 0 ? 'positive' : 'negative'">{{ loading ? '…' : money(pageReturn) }}</b
        ><span>胜率 {{ loading ? '…' : pageWinRate.toFixed(1) }}%</span
        ><small class="desktop-only">双击交易可直接编辑</small>
      </div>
      <div class="panel daily-chart-manager">
        <div class="daily-chart-copy">
          <strong>每日K线复盘</strong
          ><span
            >每天只上传一张全天走势，自动关联该日期的全部交易；可以在次日补传。{{
              missingChartDates.length ? `当前有 ${missingChartDates.length} 个交易日待补K线，日期输入框已列出。` : ''
            }}</span
          >
        </div>
        <div class="daily-chart-controls">
          <input
            v-model="dailyChartDate"
            class="native-input"
            type="date"
            :max="todayKey"
            list="daily-chart-dates"
            aria-label="选择每日K线日期"
          /><datalist id="daily-chart-dates">
            <option v-for="date in missingChartDates" :key="date" :value="date" /></datalist
          ><n-tag :type="dailyChart ? 'success' : 'default'" :bordered="false">{{
            loadingDailyChart ? '读取中' : dailyChart ? '已上传' : '待上传'
          }}</n-tag
          ><label class="daily-chart-upload"
            ><input
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              @change="uploadDailyChart"
            /><n-button tag="span" type="primary" secondary :loading="uploadingDailyChart">{{
              dailyChart ? '替换当日K线' : '上传当日K线'
            }}</n-button></label
          ><n-button v-if="dailyChart" text type="error" @click="removeDailyChart">移除关联</n-button>
        </div>
        <div v-if="dailyChart" class="daily-chart-preview">
          <n-image
            :src="dailyChart.image_url"
            :preview-src="dailyChart.image_url"
            object-fit="cover"
            :img-props="{ alt: `${dailyChartDate} 全天K线走势` }"
          />
          <div>
            <strong>{{ dailyChartDate }} 全天走势</strong><span>同一天的每笔交易都会显示这张图</span>
          </div>
        </div>
      </div>
      <div class="panel table-panel">
        <div class="table-tools">
          <div>
            <strong>交易记录</strong><span>{{ total }} 笔</span>
          </div>
          <n-space
            ><n-select
              v-model:value="filters.symbol"
              clearable
              filterable
              :options="symbols"
              placeholder="全部品种"
              style="width: 140px" /><n-select
              v-model:value="filters.result"
              :options="[
                { label: '全部结果', value: '' },
                { label: '胜', value: '胜' },
                { label: '败', value: '败' },
                { label: '平', value: '平' }
              ]"
              style="width: 105px" /><n-select
              v-model:value="filters.direction"
              :options="[
                { label: '全部方向', value: '' },
                { label: '多', value: '多' },
                { label: '空', value: '空' }
              ]"
              style="width: 105px" /><n-select
              v-model:value="filters.timeframe"
              clearable
              :options="timeframes"
              placeholder="全部周期"
              style="width: 110px"
          /></n-space>
        </div>
        <n-data-table
          class="journal-table"
          :columns="columns"
          :data="trades"
          :loading="loading"
          :bordered="false"
          :scroll-x="1260"
          :row-props="tradeRowProps"
        />
        <!-- 手机端：表格改为卡片列表，点卡片看详情，按钮直接操作 -->
        <div class="trade-cards">
          <div v-if="loading" class="loading-center" style="min-height: 160px"><n-spin size="small" /></div>
          <template v-else>
            <article v-for="t in trades" :key="t.id" class="trade-card" @click="viewTrade(t)">
              <div class="trade-card-top">
                <time>{{ formatTradeTime(t.entry_time) }}</time><strong>{{ t.symbol }}</strong
                ><n-tag size="small" :type="t.direction === '多' ? 'success' : 'error'" :bordered="false">{{
                  t.direction
                }}</n-tag
                ><span>{{ t.lots }} 手</span
                ><b
                  class="trade-card-return"
                  :class="t.return_amount !== null && Number(t.return_amount) >= 0 ? 'positive' : 'negative'"
                  >{{ money(t.return_amount) }}</b
                >
              </div>
              <div class="trade-card-meta">
                <n-tag
                  size="small"
                  :type="t.result === '胜' ? 'success' : t.result === '败' ? 'error' : 'default'"
                  :bordered="false"
                  >{{ t.result || '待定' }}</n-tag><span>{{ displayTimeframes(t.timeframe) }}</span
                ><span v-if="t.exit_time">平 {{ formatTradeTime(t.exit_time) }}</span
                ><span>RR {{ formatRatio(t.effective_rr ?? t.risk_reward_ratio) }}</span
                ><span>{{ t.daily_chart_image ? '日K线已传' : '日K线待传' }}</span>
              </div>
              <p v-if="t.review">{{ t.review }}</p>
              <div class="trade-card-actions">
                <n-button size="small" @click.stop="viewTrade(t)">查看</n-button
                ><n-button size="small" @click.stop="open(t)">编辑</n-button
                ><n-button size="small" type="error" ghost @click.stop="remove(t)">删除</n-button>
              </div>
            </article>
            <div v-if="!trades.length" class="empty-box compact"><strong>暂无交易</strong></div>
          </template>
        </div>
        <div class="table-pagination">
          <n-pagination v-model:page="page" :page-slot="5" :page-count="Math.max(1, Math.ceil(total / 30))" />
        </div>
      </div>
    </template>
    <DisciplineReviewPanel v-else />
    <n-modal v-model:show="showForm" preset="card" :title="editingId ? '编辑交易' : '新增交易'" class="trade-modal"
      ><n-form label-placement="top"
        ><n-grid responsive="screen" cols="1 s:2" :x-gap="12">
          <n-form-item-gi label="品种代码"
            ><n-select
              v-model:value="form.symbol"
              filterable
              :options="formSymbols"
              placeholder="请在设置中添加交易品种" /></n-form-item-gi
          ><n-form-item-gi label="开仓日期"
            ><input v-model="form.entry_date" class="native-input" type="date"
          /></n-form-item-gi>
          <n-form-item-gi label="开仓时间（时:分:秒）"
            ><input v-model="form.entry_clock" class="native-input" type="time" step="1"
          /></n-form-item-gi>
          <n-form-item-gi label="平仓日期（可选）"
            ><input v-model="form.exit_date" class="native-input" type="date"
          /></n-form-item-gi>
          <n-form-item-gi label="平仓时间（时:分:秒）"
            ><input v-model="form.exit_clock" class="native-input" type="time" step="1"
          /></n-form-item-gi>
          <n-form-item-gi label="方向"
            ><n-select
              v-model:value="form.direction"
              :options="[
                { label: '多', value: '多' },
                { label: '空', value: '空' }
              ]" /></n-form-item-gi
          ><n-form-item-gi label="手数"
            ><n-input-number v-model:value="form.lots" :min="0.01" :step="0.01" style="width: 100%"
          /></n-form-item-gi>
          <n-form-item-gi label="开仓价格"
            ><n-input-number
              v-model:value="form.entry_price"
              clearable
              :min="0"
              :step="0.00001"
              placeholder="直接填写开仓价"
              style="width: 100%" /></n-form-item-gi
          ><n-form-item-gi label="平仓价格"
            ><n-input-number
              v-model:value="form.exit_price"
              clearable
              :min="0"
              :step="0.00001"
              placeholder="直接填写平仓价"
              style="width: 100%"
          /></n-form-item-gi>
          <n-form-item-gi label="时间级别（多选）"
            ><n-select
              v-model:value="form.timeframe"
              multiple
              filterable
              :max-tag-count="'responsive'"
              :options="timeframes"
              placeholder="至少选择一个时间级别"
          /></n-form-item-gi>
          <n-form-item-gi label="交易类型"
            ><n-select v-model:value="form.trade_type" clearable :options="tradeTypes" /></n-form-item-gi
          ><n-form-item-gi label="市场周期"
            ><n-select v-model:value="form.market_cycle" clearable :options="cycles"
          /></n-form-item-gi>
          <n-form-item-gi label="出场方式"
            ><n-select v-model:value="form.exit_type" clearable :options="exitTypes" /></n-form-item-gi
          ><n-form-item-gi label="形态（多选）"
            ><n-select v-model:value="form.patterns" multiple filterable :options="patterns"
          /></n-form-item-gi>
          <n-form-item-gi label="回报"
            ><n-input-number v-model:value="form.return_amount" clearable style="width: 100%" /></n-form-item-gi
          ><n-form-item-gi label="风险/回报比"
            ><n-input-number
              v-model:value="form.risk_reward_ratio"
              clearable
              :min="0"
              :step="0.01"
              placeholder="留空按开平仓价自动计算"
              style="width: 100%"
          /></n-form-item-gi> </n-grid
        ><n-alert
          class="trade-result-preview"
          :type="
            form.return_amount === null || form.return_amount === ''
              ? 'default'
              : Number(form.return_amount) >= 0
                ? 'success'
                : 'error'
          "
          :bordered="false"
          >{{
            form.return_amount === null || form.return_amount === ''
              ? '待定'
              : Number(form.return_amount) > 0
                ? '胜'
                : Number(form.return_amount) < 0
                  ? '败'
                  : '平'
          }}
          · 回报 {{ money(form.return_amount) }}</n-alert
        ><n-form-item label="交易逻辑"
          ><n-input v-model:value="form.trade_logic" type="textarea" :rows="3" /></n-form-item
        ><n-alert type="info" :bordered="false" class="daily-chart-form-tip"
          >K线图改为按日期统一管理。保存交易后，可在日志顶部为该日期上传一张全天走势。</n-alert
        ><n-form-item label="复盘反馈"><n-input v-model:value="form.review" type="textarea" :rows="3" /></n-form-item>
        <div class="modal-actions">
          <n-button @click="showForm = false">取消</n-button
          ><n-button type="primary" :loading="saving" @click="save">保存</n-button>
        </div></n-form
      ></n-modal
    >
    <n-modal v-model:show="showDetail" preset="card" title="交易详情" class="form-modal trade-detail-modal"
      ><div v-if="detail" class="trade-detail">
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
          <span>时间级别</span><strong>{{ displayTimeframes(detail.timeframe) }}</strong>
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
        <div class="wide">
          <span>交易逻辑</span>
          <p>{{ detail.trade_logic || '—' }}</p>
        </div>
        <div class="wide review-detail-block">
          <div class="review-detail-head">
            <span>复盘反馈</span>
            <n-button
              v-if="detail.review"
              size="tiny"
              text
              type="error"
              :loading="deletingReview"
              class="delete-review-btn"
              @click="removeReview"
              >删除复盘</n-button
            >
          </div>
          <p>{{ detail.review || '—' }}</p>
        </div>
        <div v-if="chartForTrade(detail)" class="detail-image">
          <n-image
            :src="chartForTrade(detail)!"
            :preview-src="chartForTrade(detail)!"
            width="100%"
            object-fit="contain"
            show-toolbar-tooltip
            :img-props="{ alt: `${detail.entry_time?.slice(0, 10)} 全天K线走势` }"
          /><span class="detail-image-hint"
            >{{ detail.daily_chart_image ? '当日全部交易共用 · ' : '' }}点击图片放大查看</span
          >
        </div>
      </div></n-modal
    >
    <DashboardShareDialog v-model:show="showShare" />
    <DashboardImageDialog
      v-model:show="showImageDialog"
      :kind="imageKind"
      :months="calendarMonths"
      :month="calendarMonths[0]"
      @confirm="exportImage"
    />
  </section>
</template>
