<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import {
  DASHBOARD_EXPORT_BLOCKS,
  currentMonthKey,
  monthLabel,
  type DashboardExportBlock,
  type DashboardImageKind
} from '../lib/dashboard-export'
import { defaultPosterTitle, type PosterData, type PosterExportOptions, type PosterThemeName } from '../lib/poster'
import { downloadPosterPng, fetchPrivatePosterData, renderPosterBlob } from '../lib/poster-exporter'
import { saveBlobAsFile } from '../lib/download-image'
import type { EquityGranularity, EquityRange } from '../lib/equity'

const props = withDefaults(
  defineProps<{
    show: boolean
    kind: DashboardImageKind | null
    range?: EquityRange
    granularity?: EquityGranularity
    month?: string
    months?: string[]
    loadData?: (options: PosterExportOptions) => Promise<PosterData>
  }>(),
  {
    range: 'all',
    granularity: 'day',
    month: '',
    months: () => [],
    loadData: undefined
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
  range: 'all' as EquityRange,
  granularity: 'day' as EquityGranularity,
  month: currentMonthKey(),
  blocks: [] as DashboardExportBlock[],
  theme: 'light' as PosterThemeName,
  title: '',
  hideAmounts: false,
  capital: null as number | null,
  markToday: false
})

const visible = computed({ get: () => props.show, set: (value: boolean) => emit('update:show', value) })
const title = computed(() => (props.kind === 'all' ? '下载全部看板' : '下载复盘报告图片'))
const showEquityOptions = computed(() => form.blocks.includes('equity') || form.blocks.includes('overview'))
const showCalendarOptions = computed(() => form.blocks.includes('calendar'))
const canSubmit = computed(() => form.blocks.length > 0)

const monthOptions = computed(() => {
  const keys = props.months?.length ? [...props.months] : [currentMonthKey()]
  if (form.month && !keys.includes(form.month)) keys.unshift(form.month)
  return keys.map((key) => ({ label: monthLabel(key), value: key }))
})

function defaultBlocksFor(kind: DashboardImageKind | null): DashboardExportBlock[] {
  if (kind === 'equity') return ['equity']
  if (kind === 'calendar') return ['calendar']
  return [...DASHBOARD_EXPORT_BLOCKS.map((b) => b.key)]
}

const currentOptions = computed<PosterExportOptions>(() => ({
  kind: props.kind || 'custom',
  range: form.range,
  granularity: form.granularity,
  month: form.month,
  blocks: [...form.blocks],
  theme: form.theme,
  title: form.title,
  hideAmounts: form.hideAmounts,
  capital: form.capital && form.capital > 0 ? form.capital : null,
  markToday: form.markToday
}))

const placeholderTitle = computed(() =>
  defaultPosterTitle(
    props.kind || 'custom',
    form.blocks,
    monthLabel(form.month).replace(/年0?/, '年').replace(/月$/, '月')
  )
)

function resolveDataLoader(options: PosterExportOptions): Promise<PosterData> {
  return props.loadData ? props.loadData(options) : fetchPrivatePosterData(options)
}

// ---------- 实时预览（串行渲染，参数变化防抖自动刷新） ----------
const previewUrl = ref('')
const previewLoading = ref(false)
const previewError = ref('')
const previewSettledKey = ref('')
const previewInputsKey = computed(() =>
  JSON.stringify([
    form.range,
    form.granularity,
    form.month,
    form.blocks,
    form.theme,
    form.title,
    form.hideAmounts,
    form.capital,
    form.markToday
  ])
)
const previewSyncing = computed(() => previewLoading.value || previewSettledKey.value !== previewInputsKey.value)
let previewSeq = 0
let previewTimer: number | undefined
let previewRunning = false
let previewQueued = false

function clearPreviewUrl() {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  previewUrl.value = ''
}

async function runPreviewOnce() {
  const seq = ++previewSeq
  if (!canSubmit.value) {
    clearPreviewUrl()
    previewLoading.value = false
    return
  }
  previewLoading.value = true
  previewError.value = ''
  try {
    const opts = currentOptions.value
    const data = await resolveDataLoader(opts)
    if (seq !== previewSeq) return
    // 预览用 1x 像素比，速度快、清晰度高；正式下载用 3x 超清。
    const blob = await renderPosterBlob(opts, data, 1)
    if (seq !== previewSeq) return
    const url = URL.createObjectURL(blob)
    clearPreviewUrl()
    previewUrl.value = url
    previewSettledKey.value = JSON.stringify([
      opts.range,
      opts.granularity,
      opts.month,
      opts.blocks,
      opts.theme,
      opts.title,
      opts.hideAmounts,
      opts.capital,
      opts.markToday
    ])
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

function schedulePreview(delay = 480) {
  window.clearTimeout(previewTimer)
  if (!props.show) return
  previewTimer = window.setTimeout(() => {
    void requestPreviewNow()
  }, delay)
}

watch(
  () =>
    JSON.stringify([
      form.range,
      form.granularity,
      form.month,
      form.blocks,
      form.theme,
      form.title,
      form.hideAmounts,
      form.capital,
      form.markToday
    ]),
  () => schedulePreview()
)

watch(
  () => props.show,
  (show) => {
    window.clearTimeout(previewTimer)
    previewSeq += 1
    if (!show) {
      previewLoading.value = false
      return
    }
    form.range = props.range || 'all'
    form.granularity = props.granularity || 'day'
    form.month = props.month || props.months?.[0] || currentMonthKey()
    form.blocks = defaultBlocksFor(props.kind)
    form.title = ''
    // 主题、隐藏金额、本金、标注今天记忆上次偏好，方便连续导出不同样式
    try {
      const saved = JSON.parse(localStorage.getItem('trading-journal:poster-prefs') || '{}')
      if (saved.theme === 'light' || saved.theme === 'dark') form.theme = saved.theme
      if (typeof saved.hideAmounts === 'boolean') form.hideAmounts = saved.hideAmounts
      if (typeof saved.capital === 'number') form.capital = saved.capital
      if (typeof saved.markToday === 'boolean') form.markToday = saved.markToday
    } catch {
      /* ignore */
    }
    schedulePreview(120)
  }
)

function persistPrefs() {
  try {
    localStorage.setItem(
      'trading-journal:poster-prefs',
      JSON.stringify({
        theme: form.theme,
        hideAmounts: form.hideAmounts,
        capital: form.capital,
        markToday: form.markToday
      })
    )
  } catch {
    /* ignore */
  }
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
  clearPreviewUrl()
})
</script>

<template>
  <n-modal v-model:show="visible" preset="card" :title="title" class="dashboard-image-dialog">
    <div class="poster-dialog-grid">
      <div class="poster-dialog-form">
        <n-form label-placement="top" class="dashboard-image-form" @submit.prevent>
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
          <n-form-item v-if="showCalendarOptions" label="盈亏日历月份">
            <n-select v-model:value="form.month" filterable :options="monthOptions" />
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
              <span>本金（可选，用于显示收益率 %）</span>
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
            <span>{{ form.theme === 'light' ? '浅色纸感' : '深色专业' }} · 高清 3x 导出（预览为快速缩略）</span>
          </div>
          <button type="button" class="poster-refresh-btn" :disabled="previewLoading" @click="requestPreviewNow">
            {{ previewLoading ? '生成中…' : '刷新预览' }}
          </button>
        </div>
        <div
          class="poster-preview-stage"
          :class="{ dark: form.theme === 'dark' }"
          :data-syncing="previewSyncing ? '1' : '0'"
        >
          <img v-if="previewUrl" :src="previewUrl" alt="导出报告预览图" class="export-preview-img" />
          <div v-else class="poster-preview-placeholder">
            <n-spin v-if="previewLoading && !previewError" size="medium" />
            <p v-if="!form.blocks.length">勾选导出内容后将自动生成预览</p>
            <p v-else-if="previewError" class="poster-preview-error">{{ previewError }}</p>
            <p v-else>正在准备预览…</p>
          </div>
          <div v-if="previewUrl && previewLoading" class="poster-preview-updating">正在按最新选项更新预览…</div>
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
}
.poster-theme-picker {
  width: 100%;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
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
  overflow: auto;
  border-radius: 12px;
  border: 1px solid var(--line, #dfe6e1);
  background: #eceae3;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 12px;
  box-sizing: border-box;
}
.poster-preview-stage.dark {
  background: #1a2029;
}
.export-preview-img {
  width: 100%;
  max-width: 560px;
  height: auto;
  display: block;
  border-radius: 8px;
  box-shadow: 0 4px 20px rgba(15, 23, 42, 0.12);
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
  position: sticky;
  top: 8px;
  margin-left: -100%;
  align-self: flex-start;
  background: rgba(47, 93, 138, 0.9);
  color: #fff;
  font-size: 11.5px;
  padding: 5px 10px;
  border-radius: 999px;
  pointer-events: none;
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
