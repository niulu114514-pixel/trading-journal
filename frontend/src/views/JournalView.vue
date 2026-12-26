<script setup lang="ts">
import { computed, h, onMounted, reactive, ref, watch } from 'vue'
import { NButton, NPopover, NSpace, NTag, useDialog, useMessage, type DataTableColumns } from 'naive-ui'
import { api, ApiError } from '../services/api'
import { useSettingsStore } from '../stores/settings'
import { useRoute, useRouter } from 'vue-router'
import type { Trade } from '../types'
import DashboardShareDialog from '../components/DashboardShareDialog.vue'
import DashboardImageDialog from '../components/DashboardImageDialog.vue'
import TradeDetailDialog from '../components/TradeDetailDialog.vue'
import DailyChartAutoModal from '../components/DailyChartAutoModal.vue'
import ImageLightbox from '../components/ImageLightbox.vue'
import { buildTvChartUrl, marketOpenBeijing } from '../lib/tv'
import { uploadImageWithRetry } from '../lib/upload-image'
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
  sort_order?: number
  label?: string | null
  created_at?: string
  updated_at?: string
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
const loading = ref(false),
  saving = ref(false),
  trades = ref<Trade[]>([]),
  total = ref(0),
  page = ref(1),
  showForm = ref(false),
  showDetail = ref(false),
  editingId = ref<number | null>(null),
  detailTradeId = ref<number | null>(null)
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
  dailyCharts = ref<DailyChart[]>([]),
  showAutoChart = ref(false),
  showChartLightbox = ref(false),
  chartLightboxIndex = ref(0),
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
function viewTrade(row: Trade) {
  detailTradeId.value = row.id
  showDetail.value = true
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
const dailyChart = computed(() => dailyCharts.value[0] || null)
async function loadDailyChart() {
  loadingDailyChart.value = true
  try {
    const data = await api.get<{ charts?: DailyChart[]; chart: DailyChart | null }>(
      `/daily-charts/${dailyChartDate.value}`
    )
    dailyCharts.value = data.charts || (data.chart ? [data.chart] : [])
  } catch {
    dailyCharts.value = []
  } finally {
    loadingDailyChart.value = false
  }
}
async function loadMissingChartDates() {
  try {
    const data = await api.get<{ dates: string[] }>('/daily-charts/missing-dates')
    missingChartDates.value = data.dates || []
  } catch {
    /* 接口不可用时保留默认日期 */
  }
}
async function refreshDailyChartState() {
  await Promise.all([loadDailyChart(), loadMissingChartDates(), load()])
}
async function uploadDailyChart(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files || [])
  if (!files.length) return
  const oversize = files.find((file) => file.size > 10 * 1024 * 1024)
  if (oversize) {
    message.error(`图片 ${oversize.name} 超过 10MB`)
    input.value = ''
    return
  }
  uploadingDailyChart.value = true
  try {
    for (const file of files) {
      const body = new FormData()
      body.append('file', file)
      body.append('caption', `${dailyChartDate.value} 全天K线走势`)
      body.append('display_name', `${dailyChartDate.value} 全天K线走势`)
      body.append('tags', `日K线,${dailyChartDate.value}`)
      // Telegram 图床连续多张上传容易触发限流：自动重试并在多张之间留 1.1 秒间隔。
      const result = await uploadImageWithRetry(body)
      await api.post(`/daily-charts/${dailyChartDate.value}`, { image_id: result.id })
      await new Promise((resolve) => setTimeout(resolve, 1100))
    }
    await refreshDailyChartState()
    message.success(`${dailyChartDate.value} 已添加 ${files.length} 张 K 线（当天共 ${dailyCharts.value.length} 张）`)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '全天K线上传失败')
    await refreshDailyChartState()
  } finally {
    uploadingDailyChart.value = false
    input.value = ''
  }
}
function removeOneDailyChart(item: DailyChart) {
  dialog.warning({
    title: '移除这张 K 线关联',
    content: `只移除 ${dailyChartDate.value} 的这一张 K 线关联吗？图片仍会保留在图床中。`,
    positiveText: '移除这张',
    negativeText: '取消',
    async onPositiveClick() {
      try {
        await api.del(`/daily-charts/${dailyChartDate.value}/items/${item.id}`)
        await refreshDailyChartState()
        message.success('已移除该张 K 线关联')
      } catch (error) {
        message.error(error instanceof Error ? error.message : '移除失败')
      }
    }
  })
}
function removeDailyChart() {
  dialog.warning({
    title: '清空当日 K 线关联',
    content: `移除 ${dailyChartDate.value} 的全部 ${dailyCharts.value.length} 张K线关联吗？图片仍会保留在图床中。`,
    positiveText: '全部移除',
    negativeText: '取消',
    async onPositiveClick() {
      try {
        await api.del(`/daily-charts/${dailyChartDate.value}`)
        await refreshDailyChartState()
        message.success('当日 K 线关联已清空')
      } catch (error) {
        message.error(error instanceof Error ? error.message : '移除失败')
      }
    }
  })
}
const chartLightboxImages = computed(() =>
  dailyCharts.value.map((item) => ({
    url: item.image_url,
    label: item.label || `${dailyChartDate.value} 全天走势`
  }))
)
const journalTvSymbol = computed(() => {
  if (filters.symbol) return filters.symbol
  const found = trades.value.find((t) => String(t.entry_time || '').slice(0, 10) === dailyChartDate.value && t.symbol)
  return found ? String(found.symbol) : 'XAUUSD'
})
const journalTvOpen = computed(() => marketOpenBeijing(journalTvSymbol.value, dailyChartDate.value))
const journalTvUrl = computed(() =>
  buildTvChartUrl({
    symbol: journalTvSymbol.value,
    interval: '5min',
    date: dailyChartDate.value
  })
)
function onJournalTvClick() {
  window.open(journalTvUrl.value, '_blank', 'noopener,noreferrer')
  const text = journalTvOpen.value.dateTimeText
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
function openChartLightbox(index: number) {
  chartLightboxIndex.value = index
  showChartLightbox.value = true
}
function onAutoChartSaved(payload: { date: string; count: number }) {
  if (payload.date !== dailyChartDate.value) dailyChartDate.value = payload.date
  void refreshDailyChartState()
}
// 从看板「当日详情」跳转过来时（?trade=ID），直接打开这笔交易的详情。
function openTradeFromQuery() {
  const id = Number(route.query.trade)
  if (!Number.isInteger(id) || id <= 0) return
  detailTradeId.value = id
  showDetail.value = true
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
        {
          default: () =>
            Number(r.daily_chart_count || (r.daily_chart_image ? 1 : 0)) > 1
              ? `K线×${r.daily_chart_count}`
              : r.daily_chart_image
                ? '已上传'
                : '待上传'
        }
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
        <p>记录交易与复盘反馈</p>
      </div>
      <div class="page-actions">
        <n-button @click="showShare = true">分享看板</n-button
        ><n-dropdown trigger="click" :options="DASHBOARD_IMAGE_OPTIONS" @select="openImageDialog"
          ><n-button>下载图片</n-button></n-dropdown
        ><n-button type="primary" @click="open()">新增交易</n-button>
      </div>
    </header>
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
          >每天可上传多张不同品种/周期的 K 线图，自动关联到当日全部交易；也可一键自动获取带买卖点的 K 线图。{{
            missingChartDates.length ? `当前有 ${missingChartDates.length} 个交易日待补K线，日期输入框已列出。` : ''
          }}</span
        >
      </div>
      <div class="daily-chart-controls">
        <div class="daily-date-row">
          <label for="daily-chart-date-input" class="daily-date-label">日期</label>
          <input
            id="daily-chart-date-input"
            v-model="dailyChartDate"
            class="native-input daily-date-input"
            type="date"
            :max="todayKey"
            list="daily-chart-dates"
            aria-label="选择每日K线日期"
          />
          <n-tag class="daily-chart-status-tag" :type="dailyCharts.length ? 'success' : 'default'" :bordered="false">
            {{ loadingDailyChart ? '读取中' : dailyCharts.length ? `已上传 ${dailyCharts.length} 张` : '待上传' }}
          </n-tag>
        </div>
        <datalist id="daily-chart-dates">
          <option v-for="date in missingChartDates" :key="date" :value="date" />
        </datalist>
        <div class="daily-actions-row">
          <n-button type="primary" class="auto-kline-open-btn" @click="showAutoChart = true">自动获取K线</n-button>
          <a
            class="tv-direct-link"
            :href="journalTvUrl"
            target="_blank"
            rel="noopener noreferrer"
            :title="`跳转 TradingView 查看 ${journalTvOpen.dateTimeText} 开盘行情（北京时间）`"
            data-testid="journal-tv-link"
            @click.prevent="onJournalTvClick"
          >
            TradingView 在线行情
          </a>
          <label class="daily-chart-upload">
            <input type="file" multiple accept="image/png,image/jpeg,image/gif,image/webp" @change="uploadDailyChart" />
            <n-button tag="span" secondary :loading="uploadingDailyChart">
              {{ uploadingDailyChart ? '上传中…' : '上传K线图（可多选）' }}
            </n-button>
          </label>
          <n-button v-if="dailyCharts.length" text type="error" @click="removeDailyChart">清空关联</n-button>
        </div>
      </div>
      <div v-if="dailyCharts.length" class="daily-chart-preview-grid" :class="{ single: dailyCharts.length === 1 }">
        <div v-for="(item, index) in dailyCharts" :key="item.id" class="daily-chart-thumb-card">
          <button
            type="button"
            class="daily-chart-thumb-btn"
            :aria-label="`查看第 ${index + 1} 张 K 线大图`"
            @click="openChartLightbox(index)"
          >
            <img
              class="daily-chart-thumb-img"
              :src="item.image_url"
              loading="lazy"
              :alt="`${dailyChartDate} K线走势图 ${index + 1}`"
            />
          </button>
          <div class="daily-chart-thumb-foot">
            <span :title="item.label || '全天走势'">{{ item.label || '全天走势' }}</span>
            <n-button size="tiny" text type="error" @click.stop="removeOneDailyChart(item)">移除这张</n-button>
          </div>
        </div>
      </div>
      <p class="daily-chart-hint" style="margin: 10px 0 0; color: var(--muted); font-size: 12px">
        {{
          dailyChart
            ? '同一天的所有交易详情都会展示上述图片，可左右翻页预览。'
            : '这一天还没有关联 K 线图，可上传多张或点「自动获取K线」生成。'
        }}
      </p>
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
              ><span>{{
                Number(t.daily_chart_count || (t.daily_chart_image ? 1 : 0)) > 1
                  ? `日K线×${t.daily_chart_count}`
                  : t.daily_chart_image
                    ? '日K线已传'
                    : '日K线待传'
              }}</span>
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
    <TradeDetailDialog v-model:show="showDetail" :trade-id="detailTradeId" />
    <DashboardShareDialog v-model:show="showShare" />
    <DashboardImageDialog
      v-model:show="showImageDialog"
      :kind="imageKind"
      :months="calendarMonths"
      :month="calendarMonths[0]"
      @confirm="exportImage"
    />
    <DailyChartAutoModal v-model:show="showAutoChart" :default-date="dailyChartDate" @saved="onAutoChartSaved" />
    <ImageLightbox v-model:show="showChartLightbox" :images="chartLightboxImages" :start-index="chartLightboxIndex" />
  </section>
</template>
