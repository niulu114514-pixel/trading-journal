<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'
import { uploadImageWithRetry } from '../lib/upload-image'
import {
  drawKlineChart,
  intervalLabel,
  type ChartBar,
  type ChartTradePoint,
  type DrawKlineResult
} from '../lib/kline-chart'
import { isTimeAlignMode, type TimeAlignMode } from '../../../src/lib/market-time'

interface DailyChartContext {
  date: string
  symbol: string
  interval: string
  source_symbol: string
  is_proxy: boolean
  proxy_note: string | null
  day_symbols: string[]
  bars: ChartBar[]
  next_day_bars?: ChartBar[]
  warmup_bars: ChartBar[]
  trades: ChartTradePoint[]
  message: string | null
}

const props = defineProps<{ show: boolean; defaultDate: string }>()
const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
  (event: 'saved', payload: { date: string; count: number }): void
}>()

const message = useMessage()
const visible = computed({
  get: () => props.show,
  set: (value: boolean) => emit('update:show', value)
})

const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
const date = ref(props.defaultDate || today)
const symbol = ref('')
const interval = ref('5min')
const focusTrades = ref(false)
const savedAlign = typeof localStorage !== 'undefined' ? localStorage.getItem('kline_time_align') : null
const timeAlignMode = ref<TimeAlignMode>(isTimeAlignMode(savedAlign) ? savedAlign : 'mt5_auto')
const drawResult = ref<DrawKlineResult | null>(null)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const context = ref<DailyChartContext | null>(null)
const daySymbols = ref<string[]>([])
const canvasRef = ref<HTMLCanvasElement | null>(null)
let requestSeq = 0
let debounceTimer: ReturnType<typeof setTimeout> | null = null

const intervalOptions = [
  { label: '1 分钟（超精细，数据保留较短）', value: '1min' },
  { label: '5 分钟（推荐）', value: '5min' },
  { label: '15 分钟', value: '15min' },
  { label: '30 分钟', value: '30min' },
  { label: '1 小时（历史覆盖最长）', value: '1h' }
]
const symbolOptions = computed(() => {
  const base = daySymbols.value.length ? daySymbols.value : ['XAUUSD', 'NAS100', 'US30', 'EURUSD']
  return base.map((item) => ({ label: item, value: item }))
})
const summaryText = computed(() => {
  const ctx = context.value
  if (!ctx) return ''
  const base = `当日该品种交易 ${ctx.trades.length} 笔 · 已绘制全天 ${ctx.bars.length} 根 K 线`
  const r = drawResult.value
  if (!r || focusTrades.value) return base
  return `${base} · 已上图 ${r.locatedCount}/${r.totalTrades} 笔`
})

async function renderCanvas() {
  await nextTick()
  const canvas = canvasRef.value
  const ctx = context.value
  if (!canvas || !ctx) return
  drawResult.value = drawKlineChart(canvas, {
    date: ctx.date,
    symbol: ctx.symbol,
    interval: ctx.interval,
    sourceSymbol: ctx.source_symbol,
    isProxy: ctx.is_proxy,
    bars: [...ctx.bars, ...(ctx.next_day_bars || [])],
    warmupBars: ctx.warmup_bars,
    trades: ctx.trades,
    focusTrades: focusTrades.value,
    timeAlignMode: timeAlignMode.value
  })
}

async function loadPreview(preferDaySymbol = false) {
  if (!date.value || !symbol.value.trim()) return
  const seq = ++requestSeq
  loading.value = true
  error.value = ''
  try {
    const query = `date=${encodeURIComponent(date.value)}&symbol=${encodeURIComponent(symbol.value.trim())}&interval=${encodeURIComponent(interval.value)}`
    const data = await api.get<DailyChartContext>(`/market/daily-chart-context?${query}`)
    if (seq !== requestSeq) return
    context.value = data
    if (Array.isArray(data.day_symbols) && data.day_symbols.length) daySymbols.value = data.day_symbols
    if (preferDaySymbol && daySymbols.value.length && !daySymbols.value.includes(symbol.value)) {
      // 打开时优先展示当天实际做过的第一个品种，方便直接看到买卖点。
      symbol.value = daySymbols.value[0]
      return
    }
    await renderCanvas()
  } catch (reason) {
    if (seq !== requestSeq) return
    error.value = reason instanceof Error ? reason.message : '拉取 K 线数据失败'
    context.value = null
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

function scheduleLoad() {
  if (!props.show) return
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => void loadPreview(), 260)
}

watch(
  () => [props.show, props.defaultDate],
  ([show]) => {
    if (!show) return
    date.value = props.defaultDate || today
    error.value = ''
    context.value = null
    // 先用常见品种预填，返回当天品种列表后自动切到当天做过的品种。
    if (!symbol.value) symbol.value = 'XAUUSD'
    void loadPreview(true)
  }
)

watch([date, symbol, interval], scheduleLoad)
watch(timeAlignMode, (mode) => {
  try {
    localStorage.setItem('kline_time_align', mode)
  } catch {}
  void renderCanvas()
})

onBeforeUnmount(() => {
  if (debounceTimer) clearTimeout(debounceTimer)
})

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('生成图片失败'))), 'image/png')
  })
}

async function saveToDay() {
  const canvas = canvasRef.value
  const ctx = context.value
  if (!canvas || !ctx || !ctx.bars.length) return message.warning('当前没有可保存的 K 线画面')
  if (saving.value) return
  saving.value = true
  try {
    const blob = await canvasToBlob(canvas)
    const file = new File([blob], `${ctx.date}-${ctx.symbol}-${ctx.interval}-auto-kline.png`, { type: 'image/png' })
    const form = new FormData()
    form.append('file', file)
    form.append('caption', `${ctx.date} ${ctx.symbol} ${intervalLabel(ctx.interval)} 自动K线`)
    form.append('display_name', `${ctx.date} ${ctx.symbol} ${intervalLabel(ctx.interval)} K线`)
    form.append('tags', `日K线,${ctx.date}`)
    const uploaded = await uploadImageWithRetry(form)
    const linked = await api.post<{ charts?: unknown[] }>(`/daily-charts/${ctx.date}`, {
      image_id: uploaded.id,
      label: `${ctx.symbol} · ${ctx.interval}`
    })
    const count = linked.charts?.length || 1
    emit('saved', { date: ctx.date, count })
    message.success(`已保存并关联到 ${ctx.date}（当天现共 ${count} 张 K 线图）`)
  } catch (reason) {
    message.error(reason instanceof Error ? reason.message : '保存 K 线图失败')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <n-modal
    v-model:show="visible"
    preset="card"
    title="自动获取当日 K 线（带买卖点）"
    class="day-modal auto-kline-modal"
  >
    <p class="auto-kline-intro">
      从行情 MCP 拉取当天真实 K 线在本地画图，并标出该品种当天每笔交易的开仓/平仓点；K
      线原始数据不会存入数据库，确认后只保存一张 PNG 图片到图床并追加关联到当天。
    </p>
    <div class="auto-kline-controls">
      <label>
        <span>交易日期</span>
        <input v-model="date" type="date" class="native-input" :max="today" aria-label="自动K线日期" />
      </label>
      <label>
        <span>品种（可输入自定义）</span>
        <n-select
          v-model:value="symbol"
          :options="symbolOptions"
          filterable
          tag
          placeholder="选择或输入品种，如 XAUUSD"
          aria-label="自动K线品种"
        />
      </label>
      <label>
        <span>K 线周期</span>
        <n-select v-model:value="interval" :options="intervalOptions" aria-label="自动K线周期" />
      </label>
      <n-button :loading="loading" @click="loadPreview()">重新拉取</n-button>
    </div>

    <div class="auto-kline-symbols">
      <template v-if="context?.day_symbols?.length">
        <span>当天品种：</span>
        <n-button
          v-for="s in context.day_symbols"
          :key="s"
          size="tiny"
          :type="s === symbol ? 'primary' : 'default'"
          secondary
          @click="symbol = s"
          >{{ s }}</n-button
        >
        <span style="margin: 0 6px; opacity: 0.4">|</span>
      </template>
      <span>显示范围：</span>
      <n-radio-group
        :value="focusTrades"
        size="small"
        @update:value="
          (v: boolean) => {
            focusTrades = v
            void renderCanvas()
          }
        "
      >
        <n-radio-button :value="false">全天完整走势</n-radio-button>
        <n-radio-button :value="true">放大交易时段</n-radio-button>
      </n-radio-group>
      <span style="margin: 0 6px; opacity: 0.4">|</span>
      <span>时间对齐：</span>
      <select v-model="timeAlignMode" class="tv-select align-select" aria-label="时区对齐模式">
        <option value="mt5_auto">MT5 墙钟自动转北京（冬+6h/夏+5h）</option>
        <option value="none">不偏移（已是北京时间）</option>
      </select>
    </div>

    <n-alert v-if="context?.proxy_note" type="info" :bordered="false" class="auto-kline-note">
      该品种免费行情使用 {{ context.source_symbol }} ETF 走势作方向参考，点位与指数不同，图上标记按对齐后的时间画在对应
      K 线旁（空心序号圆）。若要按真实点位看盘，建议使用「TV 在线看图」。
    </n-alert>

    <div v-if="error" class="auto-kline-error">
      <strong>暂时无法生成 K 线图</strong>
      <p>{{ error }}</p>
      <n-button size="small" :loading="loading" @click="loadPreview()">重试</n-button>
    </div>
    <div v-else class="auto-kline-preview">
      <div v-if="loading" class="auto-kline-loading"><n-spin size="small" /><span>正在拉取 K 线并绘制…</span></div>
      <canvas ref="canvasRef" class="auto-kline-canvas" aria-label="自动生成的当日K线预览图"></canvas>
      <div v-if="context" class="auto-kline-meta">
        <span>{{ summaryText }}</span>
        <span v-if="context.message" class="warn-text">{{ context.message }}</span>
        <span v-else-if="!context.trades.length" class="muted-text">当天该品种没有录入交易，图里不会画买卖点</span>
        <span v-if="!focusTrades && drawResult && drawResult.unlocatedCount > 0" class="warn-text">
          有 {{ drawResult.unlocatedCount }} 笔交易时间超出当前 K 线范围未上图（可尝试切换「不偏移」模式核对）
        </span>
      </div>
    </div>

    <div class="auto-kline-footer">
      <n-button @click="visible = false">关闭</n-button>
      <n-button
        type="primary"
        :loading="saving"
        :disabled="loading || !!error || !context?.bars.length"
        @click="saveToDay"
        >保存并关联到 {{ date }}</n-button
      >
    </div>
  </n-modal>
</template>
