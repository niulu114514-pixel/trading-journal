<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import {
  TV_INTERVAL_OPTIONS,
  TV_SOURCE_OPTIONS,
  TV_WIDGET_FALLBACK_HOST,
  TV_WIDGET_PRIMARY_HOST,
  buildTvChartUrl,
  buildTvWidgetIframeSrc,
  tvSymbolFor,
  type TvSource
} from '../lib/tv'

const props = withDefaults(
  defineProps<{
    /** 交易日 YYYY-MM-DD（用于跳转当天与复制日期） */
    date: string
    /** 初始品种（日志品种如 XAUUSD / NAS100，也可传完整 TV 代码） */
    symbol: string
    /** 初始周期（1min/5min/15min/30min/1h） */
    interval?: string
    /** 当天交易过的品种快捷切换 */
    symbols?: string[]
    /** 可选精确定位时间（如 entry_time） */
    focusTime?: string | null
  }>(),
  {
    interval: '5min',
    symbols: () => [],
    focusTime: null
  }
)

const message = useMessage()

const symbolInput = ref(props.symbol || 'XAUUSD')
const intervalValue = ref(props.interval || '5min')
const source = ref<TvSource>('oanda')
const host = ref(TV_WIDGET_PRIMARY_HOST)
const phase = ref<'loading' | 'ready' | 'error'>('loading')
const customSymbolInput = ref('')
let loadTimer: ReturnType<typeof setTimeout> | null = null

const resolvedTvSymbol = computed(() => tvSymbolFor(symbolInput.value, source.value))

const iframeSrc = computed(() =>
  buildTvWidgetIframeSrc({
    symbol: symbolInput.value,
    interval: intervalValue.value,
    source: source.value,
    timezone: 'Asia/Shanghai',
    theme: 'light',
    host: host.value
  })
)

const webChartUrl = computed(() =>
  buildTvChartUrl({
    symbol: symbolInput.value,
    interval: intervalValue.value,
    date: props.date,
    timeText: props.focusTime,
    source: source.value
  })
)

// 定位日期文案：优先用 focusTime 的时分，否则给当天日期提示
const dateLabel = computed(() => {
  const t = String(props.focusTime || '').slice(11, 16)
  return t ? `${props.date}（参考时刻 ${t}）` : props.date
})

function clearTimer() {
  if (loadTimer) {
    clearTimeout(loadTimer)
    loadTimer = null
  }
}

function startLoad(useFallbackHost = false) {
  clearTimer()
  host.value = useFallbackHost ? TV_WIDGET_FALLBACK_HOST : TV_WIDGET_PRIMARY_HOST
  phase.value = 'loading'
  loadTimer = setTimeout(() => {
    if (phase.value === 'ready') return
    if (!useFallbackHost) {
      // 主域超时后自动切换备用域再试一次
      startLoad(true)
    } else {
      phase.value = 'error'
    }
  }, 9000)
}

function onIframeLoad() {
  if (phase.value === 'error') return
  clearTimer()
  phase.value = 'ready'
}

function retry() {
  startLoad(false)
}

function selectSymbol(sym: string) {
  if (!sym || sym === symbolInput.value) return
  symbolInput.value = sym
}

function applyCustomSymbol() {
  const v = customSymbolInput.value.trim()
  if (!v) return
  selectSymbol(v)
  customSymbolInput.value = ''
}

async function copyDateHint() {
  const text = props.date
  try {
    await navigator.clipboard.writeText(text)
    message.success(`已复制日期 ${text}，在 TV 图表按 Alt+G 输入可直达当天`)
  } catch {
    message.info(`日期：${text}（在 TV 图表按 Alt+G 输入该日期）`)
  }
}

watch(
  () => [props.symbol, props.interval] as const,
  ([sym, iv]) => {
    if (sym) symbolInput.value = sym
    if (iv) intervalValue.value = iv
  }
)

watch(
  () => [symbolInput.value, intervalValue.value, source.value] as const,
  () => startLoad(false),
  { immediate: true }
)

onBeforeUnmount(() => {
  clearTimer()
})
</script>

<template>
  <div class="tv-panel">
    <div class="tv-toolbar">
      <div v-if="symbols.length" class="tv-symbol-chips">
        <span class="tv-label">品种</span>
        <button
          v-for="s in symbols"
          :key="s"
          type="button"
          class="tv-chip"
          :class="{ active: symbolInput === s }"
          @click="selectSymbol(s)"
        >
          {{ s }}
        </button>
      </div>
      <div class="tv-controls-row">
        <label class="tv-select-label">
          <span class="tv-label">周期</span>
          <select v-model="intervalValue" class="tv-select" aria-label="TradingView 周期">
            <option v-for="opt in TV_INTERVAL_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </label>
        <label class="tv-select-label">
          <span class="tv-label">行情源</span>
          <select v-model="source" class="tv-select" aria-label="TradingView 行情源">
            <option v-for="opt in TV_SOURCE_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </label>
      </div>
      <div class="tv-custom-row">
        <input
          v-model="customSymbolInput"
          class="tv-input"
          type="text"
          placeholder="自定义 TV 代码（如 OANDA:GBPUSD）"
          aria-label="自定义 TradingView 代码"
          @keyup.enter="applyCustomSymbol"
        />
        <n-button size="small" @click="applyCustomSymbol">切换</n-button>
      </div>
    </div>

    <div class="tv-actions-row">
      <div class="tv-link-buttons">
        <a
          :href="webChartUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="tv-external-btn"
          data-testid="tv-open-day-link"
        >
          在 TradingView 打开当天 ↗
        </a>
        <n-button size="small" secondary @click="copyDateHint">复制日期</n-button>
      </div>
      <small class="tv-current-code">{{ resolvedTvSymbol }} · 当前定位日 {{ dateLabel }}</small>
    </div>

    <div class="tv-frame-wrap" :class="`is-${phase}`">
      <iframe
        :key="iframeSrc"
        :src="iframeSrc"
        class="tv-iframe"
        title="TradingView 实时行情图表"
        loading="lazy"
        referrerpolicy="strict-origin-when-cross-origin"
        allowtransparency="true"
        @load="onIframeLoad"
      ></iframe>

      <div v-if="phase === 'loading'" class="tv-overlay-state">
        <span class="tv-spinner"></span>
        <strong>正在加载 TradingView 实时图表…</strong>
        <p>行情组件由 TradingView 官方服务器提供；若网络较慢会自动切换备用线路。</p>
      </div>

      <div v-else-if="phase === 'error'" class="tv-overlay-state is-error">
        <strong>TradingView 内嵌图表加载超时</strong>
        <p>
          当前网络可能无法直连 TradingView 图表服务器（不影响上方程序绘制的复盘图）。你可以重试，或直接在新窗口打开
          TradingView 查看当天走势。
        </p>
        <div class="tv-error-actions">
          <n-button size="small" @click="retry">重新加载内嵌</n-button>
          <a :href="webChartUrl" target="_blank" rel="noopener noreferrer" class="tv-external-btn small">
            在新窗口打开 TradingView ↗
          </a>
        </div>
      </div>
    </div>

    <p class="tv-footnote">
      提示：内嵌组件展示实时最新行情；查看历史当天请点击上方「在 TradingView 打开当天 ↗」，若未自动跳到当天，在 TV
      图表按
      <b>Alt+G</b>（手机点底部时间刻度）输入日期 <b>{{ props.date }}</b> 即可直达。
    </p>
  </div>
</template>
