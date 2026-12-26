<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import {
  DASHBOARD_EXPORT_BLOCKS,
  currentMonthKey,
  monthLabel,
  type DashboardExportBlock,
  type DashboardImageKind
} from '../lib/dashboard-export'
import {
  calendarMonthsLabel,
  defaultPosterTitle,
  resolveCalendarMonths,
  type PosterData,
  type PosterExportOptions,
  type PosterThemeName
} from '../lib/poster'
import { downloadPosterPng, fetchPrivatePosterData, renderPosterBlob } from '../lib/poster-exporter'
import type { EquityGranularity, EquityRange } from '../lib/equity'
import { api } from '../services/api'
import type { CurrencyMode, CurrencySettings, DisplayCurrency } from '../lib/currency'

const props = withDefaults(
  defineProps<{
    show: boolean
    kind: DashboardImageKind | null
    range?: EquityRange
    granularity?: EquityGranularity
    month?: string
    months?: string[]
    loadData?: (options: PosterExportOptions) => Promise<PosterData>
    currencySymbol?: string
    /** 是否允许在弹窗内选择 USD / CNY（私有入口开启；公开分享页保持 USD 不开启）。 */
    currencySelectable?: boolean
  }>(),
  {
    range: 'all',
    granularity: 'day',
    month: '',
    months: () => [],
    loadData: undefined,
    currencySymbol: '',
    currencySelectable: false
  }
)
const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
  (event: 'downloaded', filename: string): void
}>()

const message = useMessage()

const rangeOptions: Array<{ label: string; value: EquityRange }> = [
  { label: '全部时间', value: 'all' },
  { label: '今年', value: 'ytd' },
  { label: '近 90 天', value: '90d' },
  { label: '近 30 天', value: '30d' }
]
const granularityOptions: Array<{ label: string; value: EquityGranularity }> = [
  { label: '按日', value: 'day' },
  { label: '按笔', value: 'trade' }
]

const form = reactive({
  currency: 'USD' as DisplayCurrency,
  range: 'all' as EquityRange,
  granularity: 'day' as EquityGranularity,
  selectedMonths: [] as string[],
  blocks: [] as DashboardExportBlock[],
  theme: 'light' as PosterThemeName,
  title: '',
  hideAmounts: false,
  capital: null as number | null,
  markToday: false
})
const rateMode = ref<CurrencyMode>('latest')
let currencyTouched = false

const activeCurrency = computed<DisplayCurrency>(() => {
  if (props.currencySelectable) return form.currency
  return props.currencySymbol === '¥' ? 'CNY' : 'USD'
})
const rateModeLabel = computed(() =>
  rateMode.value === 'daily' ? '按平仓日历史汇率' : rateMode.value === 'fixed' ? '手动固定汇率' : '按最新汇率统一折算'
)
const capitalLabel = computed(() => {
  if (!props.currencySelectable) return '本金（可选，用于显示收益率 %）'
  return form.currency === 'CNY'
    ? '本金（人民币 CNY，可选，用于显示收益率 %）'
    : '本金（美元 USD，可选，用于显示收益率 %）'
})

const visible = computed({ get: () => props.show, set: (value: boolean) => emit('update:show', value) })
const title = computed(() => (props.kind === 'all' ? '下载全部看板' : '下载复盘报告图片'))
const showEquityOptions = computed(() => form.blocks.includes('equity') || form.blocks.includes('overview'))
const showCalendarOptions = computed(() => form.blocks.includes('calendar'))
const canSubmit = computed(
  () => form.blocks.length > 0 && (!form.blocks.includes('calendar') || form.selectedMonths.length > 0)
)

const monthOptions = computed(() => {
  const keys = props.months?.length ? [...props.months] : [currentMonthKey()]
  for (const m of form.selectedMonths) {
    if (m && !keys.includes(m)) keys.push(m)
  }
  keys.sort((a, b) => b.localeCompare(a))
  return keys.map((key) => ({ label: monthLabel(key), value: key }))
})

function defaultBlocksFor(kind: DashboardImageKind | null): DashboardExportBlock[] {
  if (kind === 'equity') return ['equity']
  if (kind === 'calendar') return ['calendar']
  return [...DASHBOARD_EXPORT_BLOCKS.map((b) => b.key)]
}

const currentOptions = computed<PosterExportOptions>(() => {
  const sorted = resolveCalendarMonths({ calendarMonths: form.selectedMonths })
  return {
    kind: props.kind || 'custom',
    range: form.range,
    granularity: form.granularity,
    month: sorted[0] || currentMonthKey(),
    calendarMonths: sorted,
    blocks: [...form.blocks],
    theme: form.theme,
    title: form.title,
    hideAmounts: form.hideAmounts,
    capital: form.capital && form.capital > 0 ? form.capital : null,
    markToday: form.markToday,
    currency: activeCurrency.value,
    currencySymbol:
      activeCurrency.value === 'CNY' ? '¥' : props.currencySelectable ? undefined : props.currencySymbol || undefined
  }
})

const placeholderTitle = computed(() =>
  defaultPosterTitle(
    props.kind || 'custom',
    form.blocks,
    calendarMonthsLabel(form.selectedMonths),
    resolveCalendarMonths({ calendarMonths: form.selectedMonths }).length
  )
)

function selectQuickMonths(range: '3m' | '6m' | 'ytd' | 'all' | 'none') {
  const keys = monthOptions.value.map((item) => item.value)
  if (range === 'none') {
    form.selectedMonths = []
    return
  }
  if (range === '3m') form.selectedMonths = keys.slice(0, 3)
  else if (range === '6m') form.selectedMonths = keys.slice(0, 6)
  else if (range === 'ytd') {
    const year = currentMonthKey().slice(0, 4)
    const yearKeys = keys.filter((key) => key.startsWith(`${year}-`))
    form.selectedMonths = yearKeys.length ? yearKeys : keys.slice(0, 1)
  } else form.selectedMonths = [...keys]
}

function resolveDataLoader(options: PosterExportOptions): Promise<PosterData> {
  return props.loadData ? props.loadData(options) : fetchPrivatePosterData(options)
}

// ---------- 实时预览（预解码 + 双层交叉淡化动画，彻底消除切换 src 时的闪白/闪烁） ----------
const previewUrl = ref('')
const fadingOutUrl = ref('')
const fadeOutActive = ref(false)
const baseVisible = ref(false)
const previewLoading = ref(false)
const previewError = ref('')
const previewSettledKey = ref('')
function optionsSnapshotKey(opts: PosterExportOptions): string {
  return JSON.stringify([
    opts.range,
    opts.granularity,
    opts.calendarMonths,
    opts.blocks,
    opts.theme,
    opts.title,
    opts.hideAmounts,
    opts.capital,
    opts.markToday,
    opts.currency || 'USD',
    opts.currencySymbol || ''
  ])
}
const previewInputsKey = computed(() => optionsSnapshotKey(currentOptions.value))

// 多选标签与预览统一按时间升序展示（去重防重复）
watch(
  () => [...form.selectedMonths],
  (list) => {
    const sorted = [...new Set(list)].sort()
    if (sorted.join(',') !== list.join(',')) form.selectedMonths = sorted
  },
  { deep: true }
)
const previewSyncing = computed(() => previewLoading.value || previewSettledKey.value !== previewInputsKey.value)

let previewSeq = 0
let previewTimer: number | undefined
let fadeTimer: number | undefined
let fadeResolver: (() => void) | null = null
let previewRunning = false
let previewQueued = false

function revokeFadeResources() {
  if (fadeTimer !== undefined) {
    window.clearTimeout(fadeTimer)
    fadeTimer = undefined
  }
  if (fadeResolver) {
    const resolve = fadeResolver
    fadeResolver = null
    resolve()
  }
}

function clearPreviewResources() {
  revokeFadeResources()
  if (fadingOutUrl.value) {
    URL.revokeObjectURL(fadingOutUrl.value)
    fadingOutUrl.value = ''
  }
  if (previewUrl.value) {
    URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = ''
  }
  fadeOutActive.value = false
  baseVisible.value = false
  previewSettledKey.value = ''
}

/** 预加载并完成解码后再交给 DOM，杜绝浏览器边解码边显示导致的白闪。 */
function preloadAndDecode(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      if (typeof img.decode === 'function')
        img.decode().then(
          () => resolve(),
          () => resolve()
        )
      else resolve()
    }
    img.onerror = () => reject(new Error('预览图片解码失败'))
    img.src = url
  })
}

function nextFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    const step = () => {
      if (count <= 0) resolve()
      else {
        count -= 1
        requestAnimationFrame(step)
      }
    }
    requestAnimationFrame(step)
  })
}

async function applyPreviewBlob(blob: Blob, keySnapshot: string) {
  const url = URL.createObjectURL(blob)
  try {
    await preloadAndDecode(url)
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
  if (!props.show) {
    URL.revokeObjectURL(url)
    return
  }

  // 清理上一轮可能尚未结束的淡出层资源。
  revokeFadeResources()
  if (fadingOutUrl.value) {
    URL.revokeObjectURL(fadingOutUrl.value)
    fadingOutUrl.value = ''
  }

  const hadPrevious = Boolean(previewUrl.value) && baseVisible.value
  if (hadPrevious) {
    // 新图在底层全不透明就绪，旧图盖在上层做淡出动画：全程没有任何空白帧或白屏。
    fadingOutUrl.value = previewUrl.value
    previewUrl.value = url
    baseVisible.value = true
    fadeOutActive.value = false
    await nextTick()
    await nextFrames(2)
  } else {
    // 首次生成：从柔和底色淡入，避免突兀弹出。
    previewUrl.value = url
    baseVisible.value = false
    await nextTick()
    await nextFrames(2)
  }

  await new Promise<void>((resolve) => {
    fadeResolver = resolve
    // 双保险兜底：即使切到后台 rAF/定时器节流，最长 900ms 也一定会结束本次过渡状态。
    fadeTimer = window.setTimeout(() => {
      fadeTimer = undefined
      fadeResolver = null
      if (fadingOutUrl.value) {
        URL.revokeObjectURL(fadingOutUrl.value)
        fadingOutUrl.value = ''
      }
      fadeOutActive.value = false
      baseVisible.value = true
      previewSettledKey.value = keySnapshot
      resolve()
    }, 380)
    // 触发 CSS transition（若 rAF 因后台标签暂停，上面的定时器兜底直接收尾为可见）。
    requestAnimationFrame(() => {
      if (!props.show) return
      if (hadPrevious) fadeOutActive.value = true
      else baseVisible.value = true
    })
  })
}

async function runPreviewOnce() {
  const seq = ++previewSeq
  if (!canSubmit.value) {
    clearPreviewResources()
    previewLoading.value = false
    return
  }
  previewLoading.value = true
  previewError.value = ''
  try {
    const opts = currentOptions.value
    const data = await resolveDataLoader(opts)
    if (seq !== previewSeq) return
    const blob = await renderPosterBlob(opts, data, 1)
    if (seq !== previewSeq) return
    const keySnapshot = optionsSnapshotKey(opts)
    await applyPreviewBlob(blob, keySnapshot)
  } catch (error) {
    if (seq === previewSeq) previewError.value = error instanceof Error ? error.message : '预览生成失败'
  } finally {
    if (seq === previewSeq) previewLoading.value = false
  }
}

async function requestPreviewNow() {
  window.clearTimeout(previewTimer)
  if (previewRunning) {
    previewQueued = true
    return
  }
  previewRunning = true
  try {
    do {
      previewQueued = false
      await runPreviewOnce()
    } while (previewQueued)
  } finally {
    previewRunning = false
  }
}

function schedulePreview(delay = 460) {
  window.clearTimeout(previewTimer)
  if (!props.show) return
  previewTimer = window.setTimeout(() => {
    void requestPreviewNow()
  }, delay)
}

watch(previewInputsKey, () => schedulePreview())

watch(
  () => props.show,
  (show) => {
    window.clearTimeout(previewTimer)
    previewSeq += 1
    if (!show) {
      clearPreviewResources()
      previewLoading.value = false
      return
    }
    form.range = props.range || 'all'
    form.granularity = props.granularity || 'day'
    form.selectedMonths = [props.month || props.months?.[0] || currentMonthKey()]
    form.blocks = defaultBlocksFor(props.kind)
    form.title = ''
    clearPreviewResources()
    previewError.value = ''
    // 主题、隐藏金额、本金、标注今天与报告币种记忆上次偏好；未选过币种时跟随设置里的看板币种
    let savedCurrency = ''
    try {
      const saved = JSON.parse(localStorage.getItem('trading-journal:poster-prefs') || '{}')
      if (saved.theme === 'light' || saved.theme === 'dark') form.theme = saved.theme
      if (typeof saved.hideAmounts === 'boolean') form.hideAmounts = saved.hideAmounts
      if (typeof saved.capital === 'number') form.capital = saved.capital
      if (typeof saved.markToday === 'boolean') form.markToday = saved.markToday
      if (saved.currency === 'USD' || saved.currency === 'CNY') {
        form.currency = saved.currency
        savedCurrency = saved.currency
      } else {
        form.currency = 'USD'
      }
    } catch {
      form.currency = 'USD'
    }
    currencyTouched = false
    schedulePreview(120)

    if (props.currencySelectable) {
      void api
        .get<{ settings: CurrencySettings }>('/currency/settings')
        .then((res) => {
          rateMode.value =
            res.settings?.mode === 'daily' || res.settings?.mode === 'fixed' ? res.settings.mode : 'latest'
          if (!currencyTouched && !savedCurrency && props.show) {
            form.currency = res.settings?.display_currency === 'CNY' ? 'CNY' : 'USD'
          }
        })
        .catch(() => {
          /* 读取默认币种失败时保持当前选择，不影响导出 */
        })
    }
  }
)

function persistPrefs() {
  try {
    const prev = JSON.parse(localStorage.getItem('trading-journal:poster-prefs') || '{}')
    localStorage.setItem(
      'trading-journal:poster-prefs',
      JSON.stringify({
        ...prev,
        theme: form.theme,
        hideAmounts: form.hideAmounts,
        capital: form.capital,
        markToday: form.markToday,
        currency: props.currencySelectable ? form.currency : prev.currency || 'USD'
      })
    )
  } catch {
    /* ignore */
  }
}

function selectCurrency(value: DisplayCurrency) {
  currencyTouched = true
  form.currency = value
  persistPrefs()
}

function selectAll() {
  form.blocks = DASHBOARD_EXPORT_BLOCKS.map((b) => b.key)
}
function clearBlocks() {
  form.blocks = []
}

// ---------- 高清下载与复制 ----------
const downloading = ref(false)
const copying = ref(false)

async function download() {
  if (!canSubmit.value || downloading.value) return
  downloading.value = true
  persistPrefs()
  try {
    const opts = currentOptions.value
    const data = await resolveDataLoader(opts)
    const { filename } = await downloadPosterPng(opts, data)
    message.success(`高清图片已导出：${filename}`, { duration: 5000 })
    emit('downloaded', filename)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '导出图片失败，请重试')
  } finally {
    downloading.value = false
  }
}

async function copyToClipboard() {
  if (!canSubmit.value || copying.value) return
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    message.warning('当前浏览器不支持直接复制图片，请点击下载 PNG')
    return
  }
  copying.value = true
  try {
    const opts = currentOptions.value
    const data = await resolveDataLoader(opts)
    const blob = await renderPosterBlob(opts, data)
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    message.success('图片已复制到剪贴板，可直接粘贴发送')
  } catch {
    message.warning('浏览器拦截了剪贴板写入，请改用「下载高清 PNG」')
  } finally {
    copying.value = false
  }
}

onBeforeUnmount(() => {
  window.clearTimeout(previewTimer)
  clearPreviewResources()
})
</script>

<template>
  <n-modal v-model:show="visible" preset="card" :title="title" class="dashboard-image-dialog">
    <div class="poster-dialog-grid">
      <div class="poster-dialog-form">
        <n-form label-placement="top" class="dashboard-image-form" @submit.prevent>
          <n-form-item v-if="currencySelectable" label="报告币种">
            <div class="currency-field-wrap">
              <div class="poster-currency-picker" role="radiogroup" aria-label="报告币种">
                <button
                  type="button"
                  class="poster-currency-btn usd"
                  :class="{ active: form.currency === 'USD' }"
                  role="radio"
                  :aria-checked="form.currency === 'USD'"
                  @click="selectCurrency('USD')"
                >
                  <strong>USD 美元</strong>
                  <small>原始美元金额</small>
                </button>
                <button
                  type="button"
                  class="poster-currency-btn cny"
                  :class="{ active: form.currency === 'CNY' }"
                  role="radio"
                  :aria-checked="form.currency === 'CNY'"
                  @click="selectCurrency('CNY')"
                >
                  <strong>CNY 人民币 ¥</strong>
                  <small>按设置汇率折算</small>
                </button>
              </div>
              <p class="currency-field-hint">
                {{
                  form.currency === 'CNY'
                    ? `当前按「${rateModeLabel}」换算；汇率口径可在「设置 → 币种与汇率」中调整。`
                    : '使用原始美元盈亏生成报告，不做汇率换算。'
                }}
              </p>
            </div>
          </n-form-item>

          <div class="image-block-field">
            <div class="image-block-head">
              <span>导出内容（可多选，按报告版式合并）</span>
              <div>
                <button type="button" @click="selectAll">全选</button>
                <button type="button" @click="clearBlocks">清空</button>
              </div>
            </div>
            <n-checkbox-group v-model:value="form.blocks">
              <div class="image-block-options">
                <n-checkbox
                  v-for="block in DASHBOARD_EXPORT_BLOCKS"
                  :key="block.key"
                  :value="block.key"
                  class="image-block-option"
                >
                  {{ block.label }}
                </n-checkbox>
              </div>
            </n-checkbox-group>
            <p v-if="!form.blocks.length" class="image-block-error">请至少勾选一项导出内容</p>
          </div>

          <n-form-item label="报告配色风格">
            <div class="poster-theme-picker" role="radiogroup" aria-label="报告配色风格">
              <button
                type="button"
                class="poster-theme-btn light"
                :class="{ active: form.theme === 'light' }"
                role="radio"
                :aria-checked="form.theme === 'light'"
                @click="form.theme = 'light'"
              >
                <i></i>
                <span><strong>浅色纸感</strong><small>暖白清爽，打印/归档友好</small></span>
              </button>
              <button
                type="button"
                class="poster-theme-btn dark"
                :class="{ active: form.theme === 'dark' }"
                role="radio"
                :aria-checked="form.theme === 'dark'"
                @click="form.theme = 'dark'"
              >
                <i></i>
                <span><strong>深色专业</strong><small>石墨底高亮，适合晒单</small></span>
              </button>
            </div>
          </n-form-item>

          <template v-if="showEquityOptions">
            <n-grid responsive="screen" cols="1 s:2" :x-gap="10">
              <n-form-item-gi label="收益曲线时间范围">
                <n-select v-model:value="form.range" :options="rangeOptions" />
              </n-form-item-gi>
              <n-form-item-gi label="收益曲线粒度">
                <n-select v-model:value="form.granularity" :options="granularityOptions" />
              </n-form-item-gi>
            </n-grid>
          </template>

          <n-form-item v-if="showCalendarOptions" label="盈亏日历月份（可多选）">
            <div class="month-multi-wrap">
              <n-select
                v-model:value="form.selectedMonths"
                multiple
                filterable
                clearable
                :max-tag-count="2"
                :options="monthOptions"
                placeholder="选择一个或多个月份"
                class="month-multi-select"
              />
              <div class="month-quick-picks">
                <button type="button" @click="selectQuickMonths('3m')">近 3 个月</button>
                <button type="button" @click="selectQuickMonths('6m')">近 6 个月</button>
                <button type="button" @click="selectQuickMonths('ytd')">今年</button>
                <button type="button" @click="selectQuickMonths('none')">清空</button>
              </div>
              <p class="month-multi-tip">
                {{
                  form.selectedMonths.length > 1
                    ? `已选 ${form.selectedMonths.length} 个月，每张月份独立成卡按时间顺序排列`
                    : '点下拉框可继续加选多个月份，每个选中的月份生成一张独立月卡'
                }}
              </p>
              <p v-if="!form.selectedMonths.length" class="image-block-error">请至少选择一个日历月份</p>
            </div>
          </n-form-item>

          <n-form-item label="自定义报告标题（可选）">
            <n-input v-model:value="form.title" maxlength="40" :placeholder="placeholderTitle" clearable />
          </n-form-item>

          <div class="poster-privacy-box">
            <div class="poster-switch-row">
              <div>
                <strong>隐藏具体金额</strong>
                <small>只显示胜率、笔数、盈亏色阶与走势，方便公开分享</small>
              </div>
              <n-switch v-model:value="form.hideAmounts" />
            </div>
            <div class="poster-switch-row">
              <div>
                <strong>日历标注今天</strong>
                <small>开启后当月今天格显示「今天」小标记</small>
              </div>
              <n-switch v-model:value="form.markToday" />
            </div>
            <label class="poster-capital-field">
              <span>{{ capitalLabel }}</span>
              <n-input-number
                v-model:value="form.capital"
                :min="0"
                :show-button="false"
                placeholder="不填则不显示收益率"
                clearable
              />
            </label>
          </div>
        </n-form>
      </div>

      <div class="poster-preview-pane">
        <div class="poster-preview-head">
          <div>
            <strong>实时预览</strong>
            <span
              >{{ activeCurrency === 'CNY' ? '人民币 CNY' : '美元 USD' }} ·
              {{ form.theme === 'light' ? '浅色纸感' : '深色专业' }} · 高清 3x 导出（预览为快速缩略）</span
            >
          </div>
          <button type="button" class="poster-refresh-btn" :disabled="previewLoading" @click="requestPreviewNow">
            {{ previewLoading ? '平滑更新中…' : '刷新预览' }}
          </button>
        </div>
        <div
          class="poster-preview-stage"
          :class="{ dark: form.theme === 'dark' }"
          :data-syncing="previewSyncing ? '1' : '0'"
        >
          <div v-if="previewUrl" class="preview-img-wrap">
            <img
              :src="previewUrl"
              alt="导出报告预览图"
              class="export-preview-img preview-base-img"
              :style="{ opacity: baseVisible ? 1 : 0 }"
            />
            <img
              v-if="fadingOutUrl"
              :src="fadingOutUrl"
              alt=""
              aria-hidden="true"
              class="preview-fade-img"
              :class="{ 'is-fading': fadeOutActive }"
            />
          </div>
          <div v-else class="poster-preview-placeholder">
            <n-spin v-if="(previewLoading || previewSyncing) && !previewError" size="medium" />
            <p v-if="!form.blocks.length">勾选导出内容后将自动生成预览</p>
            <p v-else-if="previewError" class="poster-preview-error">{{ previewError }}</p>
            <p v-else>正在准备预览…</p>
          </div>
          <div v-if="previewUrl && previewSyncing" class="poster-preview-updating">
            <i class="pulse-dot"></i>平滑更新预览中…
          </div>
          <p v-if="previewError && previewUrl" class="poster-preview-error float">{{ previewError }}</p>
        </div>
        <p class="poster-preview-hint">
          图片将使用独立报告排版生成（1200px 宽，最高 3 倍超清），不会包含网页按钮，也不会跳转离开当前页面。
        </p>
      </div>
    </div>

    <div class="modal-actions poster-dialog-actions">
      <n-button @click="visible = false">关闭</n-button>
      <span class="action-spacer"></span>
      <n-button :loading="copying" :disabled="!canSubmit" @click="copyToClipboard">复制图片</n-button>
      <n-button
        type="primary"
        class="poster-download-btn"
        :loading="downloading"
        :disabled="!canSubmit"
        @click="download"
      >
        下载高清 PNG
      </n-button>
    </div>
  </n-modal>
</template>

<style scoped>
.poster-dialog-grid {
  display: grid;
  grid-template-columns: 350px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.poster-dialog-form {
  max-height: 72vh;
  overflow-y: auto;
  padding-right: 4px;
  scrollbar-gutter: stable;
}
.poster-currency-picker,
.poster-theme-picker {
  width: 100%;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.currency-field-wrap {
  width: 100%;
}
.poster-currency-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1.5px solid var(--line, #dfe6e1);
  background: var(--panel, #fff);
  color: var(--text, #1f2a24);
  cursor: pointer;
  text-align: left;
  transition:
    border-color 0.15s ease,
    background 0.15s ease;
}
.poster-currency-btn strong {
  font-size: 13px;
}
.poster-currency-btn small {
  font-size: 11px;
  color: var(--muted, #87928b);
}
.poster-currency-btn.active {
  border-color: var(--accent, #2f5d8a);
  background: var(--accent-soft, rgba(47, 93, 138, 0.08));
  box-shadow: 0 0 0 2px rgba(47, 93, 138, 0.1);
}
.poster-currency-btn.active strong {
  color: var(--accent, #2f5d8a);
}
.currency-field-hint {
  margin: 6px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--muted, #87928b);
}
.poster-theme-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 10px;
  border: 1.5px solid var(--line, #dfe6e1);
  background: transparent;
  cursor: pointer;
  text-align: left;
}
.poster-theme-btn.active {
  border-color: var(--accent, #2f5d8a);
  box-shadow: 0 0 0 2px rgba(47, 93, 138, 0.12);
}
.poster-theme-btn i {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  flex: none;
}
.poster-theme-btn.light i {
  background: linear-gradient(135deg, #ffffff 55%, #139864 55%);
  border: 1px solid #d8ded9;
}
.poster-theme-btn.dark i {
  background: linear-gradient(135deg, #141b25 55%, #26c984 55%);
  border: 1px solid #2a384b;
}
.poster-theme-btn span {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.poster-theme-btn strong {
  font-size: 12.5px;
}
.poster-theme-btn small {
  font-size: 10.5px;
  color: var(--muted, #87928b);
  margin-top: 2px;
  line-height: 1.3;
}

.month-multi-wrap {
  width: 100%;
}
.month-quick-picks {
  margin-top: 7px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.month-quick-picks button {
  border: 1px solid var(--line, #dfe6e1);
  background: var(--panel, #fff);
  color: var(--text-2, #526059);
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 11px;
  cursor: pointer;
  transition:
    border-color 0.15s,
    color 0.15s;
}
.month-quick-picks button:hover {
  border-color: var(--accent, #2f5d8a);
  color: var(--accent, #2f5d8a);
}
.month-multi-tip {
  margin: 6px 0 0;
  font-size: 11px;
  color: var(--muted, #87928b);
  line-height: 1.45;
}

.poster-privacy-box {
  border: 1px solid var(--line, #e6e3d9);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.poster-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.poster-switch-row strong {
  display: block;
  font-size: 12.5px;
}
.poster-switch-row small {
  display: block;
  font-size: 11px;
  color: var(--muted, #87928b);
  margin-top: 2px;
}
.poster-capital-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.poster-capital-field span {
  font-size: 12px;
  font-weight: 600;
}

.poster-preview-pane {
  min-width: 0;
}
.poster-preview-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}
.poster-preview-head strong {
  font-size: 13px;
  margin-right: 8px;
}
.poster-preview-head span {
  font-size: 11.5px;
  color: var(--muted, #87928b);
}
.poster-refresh-btn {
  border: 1px solid var(--line, #dfe6e1);
  background: var(--panel, #fff);
  color: var(--text-2, #526059);
  border-radius: 7px;
  font-size: 12px;
  padding: 4px 10px;
  cursor: pointer;
}
.poster-preview-stage {
  position: relative;
  height: min(66vh, 640px);
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  border-radius: 12px;
  border: 1px solid var(--line, #dfe6e1);
  background: #eceae3;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 12px;
  box-sizing: border-box;
  transition: background-color 0.25s ease;
}
.poster-preview-stage.dark {
  background: #1a2029;
}

/* 交叉淡化容器：新图始终在底层全不透明，旧图作为顶层绝对定位覆盖淡出 */
.preview-img-wrap {
  position: relative;
  width: 100%;
  max-width: 560px;
  flex: none;
}
.preview-base-img {
  width: 100%;
  height: auto;
  display: block;
  border-radius: 8px;
  box-shadow: 0 4px 20px rgba(15, 23, 42, 0.12);
  transition: opacity 0.32s ease;
}
.preview-fade-img {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: auto;
  display: block;
  border-radius: 8px;
  pointer-events: none;
  opacity: 1;
  transition: opacity 0.34s ease-in-out;
}
.preview-fade-img.is-fading {
  opacity: 0;
}

.export-preview-img {
  display: block;
}
.poster-preview-placeholder {
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--muted, #87928b);
  font-size: 13px;
  min-height: 220px;
}
.poster-preview-placeholder p {
  margin: 0;
}
.poster-preview-updating {
  position: absolute;
  top: 18px;
  left: 18px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: rgba(47, 93, 138, 0.88);
  color: #fff;
  font-size: 11.5px;
  padding: 5px 11px;
  border-radius: 999px;
  pointer-events: none;
  box-shadow: 0 3px 10px rgba(15, 23, 42, 0.14);
  z-index: 3;
}
.pulse-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #ffffff;
  animation: pulse-breath 1s ease-in-out infinite;
}
@keyframes pulse-breath {
  0%,
  100% {
    opacity: 0.35;
    transform: scale(0.85);
  }
  50% {
    opacity: 1;
    transform: scale(1.15);
  }
}
.poster-preview-error {
  color: #dc2626 !important;
}
.poster-preview-error.float {
  position: absolute;
  bottom: 8px;
  left: 12px;
  background: rgba(255, 255, 255, 0.92);
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 12px;
}
.poster-preview-hint {
  margin: 8px 0 0;
  font-size: 11.5px;
  color: var(--muted, #87928b);
  line-height: 1.5;
}
.poster-dialog-actions {
  display: flex;
  align-items: center;
  margin-top: 16px;
}
.action-spacer {
  flex: 1;
}

@media (max-width: 860px) {
  .poster-dialog-grid {
    grid-template-columns: 1fr;
  }
  .poster-dialog-form {
    max-height: none;
    overflow: visible;
    padding-right: 0;
  }
  .poster-preview-stage {
    height: 52vh;
    min-height: 320px;
  }
}
</style>
