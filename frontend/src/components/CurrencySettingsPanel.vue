<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'
import {
  DISPLAY_CURRENCY_CACHE_KEY,
  DUAL_CURRENCY_CACHE_KEY,
  buildReconcileCalendarCells,
  formatCny,
  localMonthKey,
  shiftReconcileMonth,
  summarizeReconcileMonth,
  type CurrencyMode,
  type CurrencyOverviewResponse,
  type CurrencyRateInfo,
  type CurrencySettings,
  type DailyReconcileItem,
  type DisplayCurrency,
  type ReconcileCalendarCell
} from '../lib/currency'

const router = useRouter()
const message = useMessage()

const loading = ref(true)
const saving = ref(false)
const refreshing = ref(false)

const settings = reactive<CurrencySettings>({
  display_currency: 'USD',
  dual_currency_enabled: false,
  mode: 'latest',
  fixed_rate: null
})
const selectedMode = ref<CurrencyMode>('latest')
const fixedRateInput = ref<number | null>(null)
const rateInfo = ref<CurrencyRateInfo | null>(null)
const reconcileRows = ref<DailyReconcileItem[]>([])
const ratesError = ref('')
const showReconcile = ref(true)
const reconcileMonth = ref(localMonthKey())
const selectedDayKey = ref('')
const monthInitialized = ref(false)

const weekdays = ['一', '二', '三', '四', '五', '六', '日']

const displayOptions: Array<{ value: DisplayCurrency; title: string; hint: string }> = [
  { value: 'USD', title: 'USD 美元原币', hint: '按原始美元金额显示' },
  { value: 'CNY', title: 'CNY 人民币 ¥', hint: '按金额汇率折算成人民币' }
]
const modeOptions: Array<{ value: CurrencyMode; title: string; hint: string }> = [
  { value: 'latest', title: '最新汇率统一折算', hint: '全部交易按同一最新汇率折算' },
  { value: 'daily', title: '按平仓日历史汇率', hint: '按平仓日汇率折算，周末向前回退' },
  { value: 'fixed', title: '手动固定汇率', hint: '使用手动指定的固定汇率' }
]

const reconcileCells = computed(() => buildReconcileCalendarCells(reconcileMonth.value, reconcileRows.value))
const reconcileMonthSummary = computed(() => summarizeReconcileMonth(reconcileMonth.value, reconcileRows.value))
const reconcileMonthTitle = computed(() => {
  const [y, m] = reconcileMonth.value.split('-').map(Number)
  return `${y}年${m}月`
})
const selectedCell = computed<ReconcileCalendarCell | null>(() => {
  const hit = reconcileCells.value.find((c) => c.key === selectedDayKey.value && c.item)
  if (hit) return hit
  for (let i = reconcileCells.value.length - 1; i >= 0; i -= 1) {
    if (reconcileCells.value[i].item) return reconcileCells.value[i]
  }
  return null
})
const isCurrentMonth = computed(() => reconcileMonth.value === localMonthKey())

watch(reconcileMonth, () => {
  selectedDayKey.value = ''
})

function signedUsd(value: number) {
  const n = Number(value || 0)
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}`
}

function applySettings(next: Partial<CurrencySettings>) {
  settings.display_currency = next.display_currency === 'CNY' ? 'CNY' : 'USD'
  settings.dual_currency_enabled = next.dual_currency_enabled === true
  settings.mode = next.mode === 'daily' || next.mode === 'fixed' ? next.mode : 'latest'
  settings.fixed_rate = typeof next.fixed_rate === 'number' && next.fixed_rate > 0 ? next.fixed_rate : null
  selectedMode.value = settings.mode
  if (settings.fixed_rate !== null) fixedRateInput.value = settings.fixed_rate
  try {
    localStorage.setItem(DISPLAY_CURRENCY_CACHE_KEY, settings.display_currency)
    localStorage.setItem(DUAL_CURRENCY_CACHE_KEY, settings.dual_currency_enabled ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function applyRatesPayload(data: CurrencyOverviewResponse) {
  rateInfo.value = data.rate_info || null
  reconcileRows.value = data.daily_reconcile || []
  if (!monthInitialized.value) {
    monthInitialized.value = true
    if (!summarizeReconcileMonth(reconcileMonth.value, reconcileRows.value).days && reconcileRows.value.length) {
      reconcileMonth.value = reconcileRows.value[0].date.slice(0, 7)
    }
  }
  if (data.settings) applySettings(data.settings)
}

async function loadOverviewRates(refresh = false) {
  if (refresh) refreshing.value = true
  ratesError.value = ''
  try {
    const data = await api.get<CurrencyOverviewResponse>(`/currency/overview${refresh ? '?refresh=1' : ''}`)
    applyRatesPayload(data)
  } catch (error) {
    ratesError.value = error instanceof Error ? error.message : '汇率信息加载失败'
  } finally {
    refreshing.value = false
  }
}

async function load() {
  loading.value = true
  try {
    const [settingsResult, overviewResult] = await Promise.allSettled([
      api.get<{ settings: CurrencySettings }>('/currency/settings'),
      api.get<CurrencyOverviewResponse>('/currency/overview')
    ])
    if (settingsResult.status === 'fulfilled') {
      applySettings(settingsResult.value.settings || {})
    } else {
      message.error(settingsResult.reason instanceof Error ? settingsResult.reason.message : '币种设置加载失败')
    }
    if (overviewResult.status === 'fulfilled') {
      applyRatesPayload(overviewResult.value)
      ratesError.value = ''
    } else {
      ratesError.value = overviewResult.reason instanceof Error ? overviewResult.reason.message : '汇率信息加载失败'
    }
  } finally {
    loading.value = false
  }
}

async function savePatch(
  patch: Partial<CurrencySettings>,
  successText: string,
  options: { reloadRates?: boolean } = {}
) {
  if (saving.value) return
  saving.value = true
  try {
    const res = await api.put<{ settings: CurrencySettings }>('/currency/settings', patch)
    applySettings({ ...settings, ...patch, ...(res?.settings || {}) })
    message.success(successText)
    if (options.reloadRates !== false) await loadOverviewRates(false)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存设置失败')
    selectedMode.value = settings.mode
    await load()
  } finally {
    saving.value = false
  }
}

function changeDisplayCurrency(next: DisplayCurrency) {
  if (next === settings.display_currency || saving.value) return
  // 只切看板显示币种不影响汇率缓存与对账数据，保存即生效，不重复拉取汇率接口。
  void savePatch({ display_currency: next }, next === 'CNY' ? '已切换为人民币看板' : '已切换为 USD 看板', {
    reloadRates: false
  })
}

function changeDualCurrency(value: boolean) {
  if (value === settings.dual_currency_enabled || saving.value) return
  void savePatch(
    { dual_currency_enabled: value },
    value ? '已开启看板双币种展示（USD / CNY）' : '已关闭双币种展示，恢复单币种看板',
    { reloadRates: false }
  )
}

function changeMode(mode: CurrencyMode) {
  if (saving.value) return
  selectedMode.value = mode
  if (mode === 'fixed') {
    const value = Number(fixedRateInput.value)
    if (!Number.isFinite(value) || value < 1 || value > 50) {
      message.info('请先填写固定汇率（如 6.68），再点击「保存固定汇率」')
      return
    }
    void savePatch({ mode: 'fixed', fixed_rate: Number(value.toFixed(4)) }, '已应用手动固定汇率')
    return
  }
  void savePatch({ mode }, mode === 'latest' ? '已切换为最新汇率折算' : '已切换为平仓日汇率折算')
}

function saveFixedRate() {
  const value = Number(fixedRateInput.value)
  if (!Number.isFinite(value) || value < 1 || value > 50) {
    message.warning('请输入 1–50 之间的有效汇率数值（如 6.68）')
    return
  }
  void savePatch({ mode: 'fixed', fixed_rate: Number(value.toFixed(4)) }, `已保存固定汇率 ${value.toFixed(4)}`)
}

async function refreshRates() {
  await loadOverviewRates(true)
  if (settings.mode === 'fixed') message.info('当前为固定汇率，不会自动拉取行情汇率')
  else if (!ratesError.value) message.success('汇率已刷新')
}

function changeReconcileMonth(delta: number) {
  reconcileMonth.value = shiftReconcileMonth(reconcileMonth.value, delta)
}

function backToCurrentMonth() {
  reconcileMonth.value = localMonthKey()
}

function selectDay(cell: ReconcileCalendarCell) {
  if (!cell.item) return
  selectedDayKey.value = cell.key
}

onMounted(() => {
  void load()
})
</script>

<template>
  <n-spin :show="loading">
    <div class="settings-stack currency-settings-panel">
      <!-- 看板显示币种 -->
      <section class="settings-card panel">
        <header class="settings-card-head">
          <div>
            <h3>数据看板币种</h3>
            <p>选择数据看板的显示币种</p>
          </div>
          <n-button size="small" tertiary class="open-dashboard-btn" @click="router.push('/dashboard')">
            打开数据看板 ›
          </n-button>
        </header>
        <div class="form-body currency-form-body">
          <div class="storage-options currency-options" role="radiogroup" aria-label="数据看板币种">
            <button
              v-for="option in displayOptions"
              :key="option.value"
              type="button"
              class="storage-option currency-option"
              :class="[
                { active: settings.display_currency === option.value },
                option.value === 'CNY' ? 'currency-cny-btn' : 'currency-usd-btn'
              ]"
              role="radio"
              :aria-checked="settings.display_currency === option.value"
              :disabled="saving || loading"
              @click="changeDisplayCurrency(option.value)"
            >
              <strong>{{ option.title }}</strong>
              <small>{{ option.hint }}</small>
            </button>
          </div>
          <div class="dual-currency-row">
            <div>
              <strong>双币种展示（USD / CNY）</strong>
              <small>在主币种旁附注另一币种金额</small>
            </div>
            <n-switch
              :value="settings.dual_currency_enabled"
              :loading="saving"
              :disabled="saving || loading"
              class="dual-currency-switch"
              aria-label="双币种展示"
              @update:value="changeDualCurrency"
            />
          </div>
          <p class="field-hint">手数、胜率与 RR 不换算；下载图片时也可单独选币种。</p>
        </div>
      </section>

      <!-- 汇率折算口径 -->
      <section class="settings-card panel">
        <header class="settings-card-head">
          <div>
            <h3>人民币折算汇率</h3>
            <p>人民币看板与 CNY 报告共用此设置</p>
          </div>
          <n-button size="small" secondary :loading="refreshing" class="refresh-fx-btn" @click="refreshRates">
            刷新汇率
          </n-button>
        </header>
        <div class="form-body currency-form-body">
          <div class="storage-options mode-options" role="radiogroup" aria-label="汇率折算口径">
            <button
              v-for="option in modeOptions"
              :key="option.value"
              type="button"
              class="storage-option currency-mode-btn"
              :class="{ active: selectedMode === option.value }"
              role="radio"
              :aria-checked="selectedMode === option.value"
              :data-mode="option.value"
              :disabled="saving || loading"
              @click="changeMode(option.value)"
            >
              <strong>{{ option.title }}</strong>
              <small>{{ option.hint }}</small>
            </button>
          </div>

          <div v-if="selectedMode === 'fixed'" class="fixed-rate-row">
            <label class="fixed-rate-field">
              <span>固定汇率（1 USD = ? CNY）</span>
              <n-input-number
                v-model:value="fixedRateInput"
                :min="1"
                :max="50"
                :step="0.01"
                :precision="4"
                placeholder="例如 6.68"
                class="fixed-rate-input"
                @keyup.enter="saveFixedRate"
              />
            </label>
            <n-button type="primary" :loading="saving" class="save-fixed-rate-btn" @click="saveFixedRate">
              保存固定汇率
            </n-button>
          </div>

          <div v-if="rateInfo" class="fx-rate-card">
            <div class="fx-rate-primary">
              <span>当前参考汇率</span>
              <strong class="fx-rate-number">{{
                rateInfo.effective_rate > 0 ? `1 USD ≈ ${rateInfo.effective_rate.toFixed(4)} CNY` : '—'
              }}</strong>
            </div>
            <div class="fx-rate-meta">
              <span>来源：{{ rateInfo.source_label }}</span>
              <span v-if="settings.mode !== 'fixed'">汇率日期：{{ rateInfo.rate_date || '—' }}</span>
              <span>更新：{{ rateInfo.fetched_at || '—' }}</span>
              <span v-if="rateInfo.cached_days">已缓存 {{ rateInfo.cached_days }} 天</span>
            </div>
          </div>
          <n-alert v-if="rateInfo?.warning" type="warning" :bordered="false">{{ rateInfo.warning }}</n-alert>
          <n-alert v-if="ratesError" type="error" :bordered="false">
            {{ ratesError }}
            <n-button size="tiny" tertiary style="margin-left: 8px" @click="loadOverviewRates(false)">重试</n-button>
          </n-alert>
          <p class="field-hint">USD/CNH 离岸汇率；最新值缓存 30 分钟，历史日线长期缓存。</p>
        </div>
      </section>

      <!-- 汇率对账明细：日历视图 -->
      <section class="settings-card panel reconcile-card">
        <header class="settings-card-head">
          <div>
            <h3>汇率对账明细</h3>
            <p>按日历对照每日 USD 与 CNY 金额</p>
          </div>
          <n-button size="small" tertiary class="reconcile-toggle-btn" @click="showReconcile = !showReconcile">
            {{ showReconcile ? '收起' : '展开' }}
          </n-button>
        </header>

        <div v-if="showReconcile" class="reconcile-calendar-body">
          <div class="reconcile-cal-nav">
            <div class="reconcile-cal-switch">
              <button type="button" aria-label="上个月" class="reconcile-nav-arrow" @click="changeReconcileMonth(-1)">
                ‹
              </button>
              <button type="button" class="reconcile-month-btn" title="点击回到本月" @click="backToCurrentMonth">
                {{ reconcileMonthTitle }}
              </button>
              <button type="button" aria-label="下个月" class="reconcile-nav-arrow" @click="changeReconcileMonth(1)">
                ›
              </button>
              <button v-if="!isCurrentMonth" type="button" class="reconcile-today-btn" @click="backToCurrentMonth">
                回本月
              </button>
            </div>
            <span class="reconcile-cal-tip">点有交易的日期查看明细</span>
          </div>

          <div class="reconcile-month-summary">
            <div>
              <span>本月 USD</span
              ><strong :class="reconcileMonthSummary.usdNet >= 0 ? 'positive' : 'negative'">{{
                signedUsd(reconcileMonthSummary.usdNet)
              }}</strong>
            </div>
            <div>
              <span>本月 CNY</span
              ><strong :class="reconcileMonthSummary.cnyNet >= 0 ? 'positive' : 'negative'">{{
                formatCny(reconcileMonthSummary.cnyNet)
              }}</strong>
            </div>
            <div>
              <span>交易日 / 笔数</span
              ><strong>{{ reconcileMonthSummary.days }}天 · {{ reconcileMonthSummary.trades }}笔</strong>
            </div>
          </div>

          <div class="reconcile-calendar">
            <div class="reconcile-weekdays">
              <span v-for="w in weekdays" :key="w">{{ w }}</span>
            </div>
            <div class="reconcile-grid">
              <button
                v-for="cell in reconcileCells"
                :key="cell.key"
                type="button"
                class="reconcile-cell"
                :class="{
                  muted: !cell.inMonth,
                  today: cell.isToday,
                  selected: selectedCell?.key === cell.key && Boolean(cell.item),
                  profit: Boolean(cell.item && cell.item.cny_net > 0),
                  loss: Boolean(cell.item && cell.item.cny_net < 0)
                }"
                :disabled="!cell.item"
                :aria-label="cell.tooltip"
                :title="cell.tooltip"
                @click="selectDay(cell)"
              >
                <template v-if="cell.item">
                  <span class="reconcile-day-num">{{ cell.day }}</span>
                  <small class="reconcile-cell-usd">
                    <span class="usd-line">{{ cell.usdLine }}</span>
                    <span class="usd-compact">{{ cell.usdCompact }}</span>
                  </small>
                  <strong class="reconcile-cell-cny">
                    <span class="val-full">{{ cell.cnyFull }}</span>
                    <span class="val-compact">{{ cell.cnyCompact }}</span>
                  </strong>
                </template>
                <template v-else>
                  <span class="reconcile-empty-day">{{ cell.day }}</span>
                </template>
              </button>
            </div>
          </div>

          <div v-if="selectedCell?.item" class="reconcile-day-detail">
            <div class="reconcile-day-detail-head">
              <strong
                >{{ selectedCell.key }}<span class="detail-count">{{ selectedCell.item.trade_count }} 笔</span></strong
              >
              <small class="detail-rate"
                >汇率 {{ selectedCell.rateText }}{{ selectedCell.item.mixed ? '（混合）' : '' }}</small
              >
            </div>
            <div class="reconcile-day-detail-stats">
              <div>
                <span>USD 盈亏</span
                ><strong :class="selectedCell.item.usd_net >= 0 ? 'positive' : 'negative'">{{
                  signedUsd(selectedCell.item.usd_net)
                }}</strong>
              </div>
              <div>
                <span>CNY 盈亏</span
                ><strong :class="selectedCell.item.cny_net >= 0 ? 'positive' : 'negative'">{{
                  selectedCell.cnyFull
                }}</strong>
              </div>
            </div>
          </div>
          <p v-else class="field-hint">当月暂无已出结果交易，可切换月份查看。</p>
        </div>
      </section>
    </div>
  </n-spin>
</template>

<style scoped>
.currency-form-body {
  max-width: none;
}
.currency-options {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.mode-options {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.currency-option:disabled,
.currency-mode-btn:disabled {
  cursor: not-allowed;
  opacity: 0.72;
}
.fixed-rate-row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
}
.fixed-rate-field {
  flex: 1;
  min-width: 210px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.fixed-rate-field span {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.fixed-rate-input {
  width: 100%;
}
.fx-rate-card {
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fx-rate-primary {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.fx-rate-primary span {
  font-size: 12px;
  color: var(--muted);
}
.fx-rate-number {
  font-size: 20px;
  color: var(--text-strong);
  font-variant-numeric: tabular-nums;
}
.fx-rate-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.55;
}

/* ---------- 汇率对账日历 ---------- */
.reconcile-calendar-body {
  padding: 16px 18px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.reconcile-cal-nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.reconcile-cal-switch {
  display: flex;
  align-items: center;
  gap: 4px;
}
.reconcile-nav-arrow {
  width: 30px;
  height: 30px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}
.reconcile-nav-arrow:hover {
  border-color: var(--accent);
}
.reconcile-month-btn {
  min-width: 106px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text-strong);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.reconcile-today-btn {
  margin-left: 4px;
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
}
.reconcile-cal-tip {
  font-size: 11.5px;
  color: var(--muted);
}
.reconcile-month-summary {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.reconcile-month-summary > div {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel-2);
  min-width: 0;
}
.reconcile-month-summary span {
  font-size: 11px;
  color: var(--muted);
}
.reconcile-month-summary strong {
  font-size: 14px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.reconcile-calendar {
  width: 100%;
}
.reconcile-weekdays,
.reconcile-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 6px;
}
.reconcile-weekdays {
  margin-bottom: 6px;
}
.reconcile-weekdays span {
  text-align: center;
  font-size: 11px;
  color: var(--muted);
}
.reconcile-cell {
  appearance: none;
  min-width: 0;
  min-height: 88px;
  padding: 8px 9px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel-2);
  color: var(--text);
  font: inherit;
  text-align: left;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 4px;
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}
.reconcile-cell:disabled {
  cursor: default;
}
.reconcile-cell:not(:disabled):hover {
  border-color: var(--line-strong, var(--accent));
}
.reconcile-cell.muted {
  opacity: 0.3;
}
.reconcile-cell.today {
  border-color: var(--accent);
}
.reconcile-cell.selected:not(:disabled) {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px rgba(var(--accent-rgb, 47, 93, 138), 0.18);
  background: var(--panel);
}
.reconcile-cell.profit {
  background: color-mix(in srgb, var(--green, #139864) 9%, var(--panel-2));
}
.reconcile-cell.loss {
  background: color-mix(in srgb, var(--red, #d64545) 9%, var(--panel-2));
}
.reconcile-cell.selected.profit {
  background: color-mix(in srgb, var(--green, #139864) 15%, var(--panel));
}
.reconcile-cell.selected.loss {
  background: color-mix(in srgb, var(--red, #d64545) 15%, var(--panel));
}
.reconcile-day-num {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--text-2);
  line-height: 1.2;
}
.reconcile-cell-usd {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
}
.reconcile-cell-usd .usd-compact {
  display: none;
}
.reconcile-cell-cny {
  font-size: 14px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  line-height: 1.2;
}
.reconcile-cell.profit .reconcile-cell-cny {
  color: var(--green, #139864);
}
.reconcile-cell.loss .reconcile-cell-cny {
  color: var(--red, #d64545);
}
.reconcile-cell-cny .val-compact {
  display: none;
}
.reconcile-empty-day {
  font-size: 11px;
  color: var(--muted);
}
.reconcile-day-detail {
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.reconcile-day-detail-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.reconcile-day-detail-head strong {
  font-size: 13px;
  color: var(--text-strong);
}
.reconcile-day-detail-head .detail-count {
  margin-left: 8px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--muted);
}
.reconcile-day-detail-head .detail-rate {
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.reconcile-day-detail-stats {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.reconcile-day-detail-stats > div {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--panel);
  border: 1px solid var(--line-soft, var(--line));
}
.reconcile-day-detail-stats span {
  font-size: 11px;
  color: var(--muted);
}
.reconcile-day-detail-stats strong {
  font-size: 16px;
  font-variant-numeric: tabular-nums;
}

.dual-currency-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 13px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
}
.dual-currency-row > div {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dual-currency-row strong {
  font-size: 13px;
  color: var(--text);
}
.dual-currency-row small {
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.5;
}

@media (max-width: 1100px) {
  .reconcile-cell {
    min-height: 78px;
    padding: 8px;
  }
  .reconcile-cell-usd .usd-line,
  .reconcile-cell-cny .val-full {
    display: none;
  }
  .reconcile-cell-usd .usd-compact,
  .reconcile-cell-cny .val-compact {
    display: inline;
  }
}

@media (max-width: 720px) {
  .currency-options,
  .mode-options {
    grid-template-columns: 1fr;
  }
  .reconcile-calendar-body {
    padding: 12px 10px 14px;
    gap: 10px;
  }
  .reconcile-cal-tip {
    display: none;
  }
  .reconcile-month-summary {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 5px;
  }
  .reconcile-month-summary > div {
    padding: 8px 7px;
    gap: 3px;
  }
  .reconcile-month-summary span {
    font-size: 10px;
  }
  .reconcile-month-summary strong {
    font-size: 12px;
    white-space: nowrap;
  }
  .reconcile-weekdays,
  .reconcile-grid {
    gap: 4px;
  }
  .reconcile-weekdays span {
    font-size: 10px;
  }
  .reconcile-cell {
    min-height: 68px;
    padding: 5px 4px;
    gap: 3px;
    border-radius: 7px;
  }
  .reconcile-day-num {
    font-size: 11px;
  }
  .reconcile-cell-usd {
    font-size: 10px;
  }
  .reconcile-cell-cny {
    font-size: 11.5px;
  }
  .reconcile-day-detail-stats strong {
    font-size: 14px;
  }
  .currency-settings-panel .settings-card-head {
    align-items: flex-start;
    flex-wrap: wrap;
  }
}

@media (max-width: 380px) {
  .reconcile-cell {
    padding: 5px 2.5px;
  }
  .reconcile-cell-usd {
    font-size: 9.5px;
  }
  .reconcile-cell-cny {
    font-size: 10.5px;
  }
}
</style>
