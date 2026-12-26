<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'
import {
  currencyRateSummaryLabel,
  formatCny,
  type CurrencyMode,
  type CurrencyOverviewResponse,
  type CurrencyRateInfo,
  type CurrencySettings,
  type DailyReconcileItem,
  type DisplayCurrency
} from '../lib/currency'

const router = useRouter()
const message = useMessage()

const loading = ref(true)
const saving = ref(false)
const refreshing = ref(false)
const rateLoading = ref(false)

const settings = reactive<CurrencySettings>({
  display_currency: 'USD',
  mode: 'latest',
  fixed_rate: null
})
const selectedMode = ref<CurrencyMode>('latest')
const fixedRateInput = ref<number | null>(null)
const rateInfo = ref<CurrencyRateInfo | null>(null)
const reconcileRows = ref<DailyReconcileItem[]>([])
const ratesError = ref('')
const showReconcile = ref(false)
const showAllReconcile = ref(false)

const displayOptions: Array<{ value: DisplayCurrency; title: string; hint: string }> = [
  { value: 'USD', title: 'USD 美元原币', hint: '按原始美元盈亏显示数据看板（默认）' },
  { value: 'CNY', title: 'CNY 人民币 ¥', hint: '沿用原版看板样式，金额按汇率折算成人民币' }
]
const modeOptions: Array<{ value: CurrencyMode; title: string; hint: string }> = [
  { value: 'latest', title: '最新汇率统一折算', hint: '全部交易按同一最新汇率换算，结果直观易核对' },
  { value: 'daily', title: '按平仓日历史汇率', hint: '按平仓北京时间日期的日线收盘汇率逐笔折算，周末回退前一交易日' },
  { value: 'fixed', title: '手动固定汇率', hint: '使用下方填写的固定汇率，不依赖外部行情接口' }
]

const visibleReconcile = computed(() =>
  showAllReconcile.value ? reconcileRows.value : reconcileRows.value.slice(0, 31)
)
const reconcileTotals = computed(() => {
  let usdCents = 0
  let cnyCents = 0
  for (const row of reconcileRows.value) {
    usdCents += Math.round(Number(row.usd_net || 0) * 100)
    cnyCents += Math.round(Number(row.cny_net || 0) * 100)
  }
  const usd = usdCents / 100
  const cny = cnyCents / 100
  return { usd, cny, avgRate: usd ? cny / usd : Number(rateInfo.value?.effective_rate || 0) }
})
const rateSummaryText = computed(() => currencyRateSummaryLabel(rateInfo.value) || '')

function applySettings(next: Partial<CurrencySettings>) {
  settings.display_currency = next.display_currency === 'CNY' ? 'CNY' : 'USD'
  settings.mode = next.mode === 'daily' || next.mode === 'fixed' ? next.mode : 'latest'
  settings.fixed_rate = typeof next.fixed_rate === 'number' && next.fixed_rate > 0 ? next.fixed_rate : null
  selectedMode.value = settings.mode
  if (settings.fixed_rate !== null) fixedRateInput.value = settings.fixed_rate
}

async function loadOverviewRates(refresh = false) {
  rateLoading.value = true
  if (refresh) refreshing.value = true
  ratesError.value = ''
  try {
    const data = await api.get<CurrencyOverviewResponse>(`/currency/overview${refresh ? '?refresh=1' : ''}`)
    rateInfo.value = data.rate_info || null
    reconcileRows.value = data.daily_reconcile || []
    if (data.settings && !saving.value) applySettings(data.settings)
  } catch (error) {
    ratesError.value = error instanceof Error ? error.message : '汇率信息加载失败'
  } finally {
    rateLoading.value = false
    refreshing.value = false
  }
}

async function load() {
  loading.value = true
  try {
    const res = await api.get<{ settings: CurrencySettings }>('/currency/settings')
    applySettings(res.settings || {})
  } catch (error) {
    message.error(error instanceof Error ? error.message : '币种设置加载失败')
  } finally {
    loading.value = false
  }
  await loadOverviewRates(false)
}

async function savePatch(patch: Partial<CurrencySettings>, successText: string) {
  if (saving.value) return
  saving.value = true
  try {
    const res = await api.put<{ settings: CurrencySettings }>('/currency/settings', patch)
    applySettings({ ...settings, ...patch, ...(res?.settings || {}) })
    message.success(successText)
    await loadOverviewRates(false)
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
  void savePatch(
    { display_currency: next },
    next === 'CNY' ? '已切换为人民币看板（保持原版看板样式），前往数据看板即可查看' : '已切换回 USD 美元原币看板'
  )
}

function changeMode(mode: CurrencyMode) {
  if (saving.value) return
  selectedMode.value = mode
  if (mode === 'fixed') {
    const value = Number(fixedRateInput.value)
    if (!Number.isFinite(value) || value < 1 || value > 50) {
      message.info('请先填写 1–50 之间的固定汇率（如 6.68），再点击「保存固定汇率」')
      return
    }
    void savePatch({ mode: 'fixed', fixed_rate: Number(value.toFixed(4)) }, '已应用手动固定汇率')
    return
  }
  void savePatch({ mode }, mode === 'latest' ? '已切换为按最新汇率统一折算' : '已切换为按平仓日历史汇率折算')
}

function saveFixedRate() {
  const value = Number(fixedRateInput.value)
  if (!Number.isFinite(value) || value < 1 || value > 50) {
    message.warning('请输入 1–50 之间的有效汇率数值（如 6.68）')
    return
  }
  void savePatch(
    { mode: 'fixed', fixed_rate: Number(value.toFixed(4)) },
    `已保存固定汇率 1 USD = ${value.toFixed(4)} CNY`
  )
}

async function refreshRates() {
  await loadOverviewRates(true)
  if (settings.mode === 'fixed') message.info('当前为手动固定汇率模式，看板金额按你填写的固定汇率计算')
  else if (!ratesError.value) message.success('汇率已刷新（历史日线已缓存，不会重复消耗接口额度）')
}

function signedUsd(value: number) {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`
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
            <p>在这里切换数据看板显示 USD 还是人民币；看板版式、卡片、曲线与日历始终保持原样</p>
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
              :disabled="saving"
              @click="changeDisplayCurrency(option.value)"
            >
              <strong>{{ option.title }}</strong>
              <small>{{ option.hint }}</small>
            </button>
          </div>
          <p class="field-hint">
            当前生效：<strong>{{
              settings.display_currency === 'CNY' ? '人民币 CNY（原版看板样式）' : 'USD 美元原币'
            }}</strong
            >。手数、胜率、风险回报比与点位不会因币种切换而改变。下载图片时也可在弹窗内临时另选币种。
          </p>
        </div>
      </section>

      <!-- 汇率折算口径 -->
      <section class="settings-card panel">
        <header class="settings-card-head">
          <div>
            <h3>人民币折算汇率</h3>
            <p>用于人民币数据看板，以及在下载图片弹窗中选择 CNY 时生成的人民币报告</p>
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
              :disabled="saving"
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
              <span>{{ rateSummaryText }} · {{ rateInfo.source_label }}</span>
              <span v-if="settings.mode !== 'fixed'">汇率日期：{{ rateInfo.rate_date || '—' }}</span>
              <span>更新于（北京）：{{ rateInfo.fetched_at || '—' }}</span>
              <span v-if="rateInfo.cached_days">已缓存历史汇率 {{ rateInfo.cached_days }} 天</span>
            </div>
          </div>
          <n-alert v-if="rateInfo?.warning" type="warning" :bordered="false">{{ rateInfo.warning }}</n-alert>
          <n-alert v-if="ratesError" type="error" :bordered="false">
            {{ ratesError }}
            <n-button size="tiny" tertiary style="margin-left: 8px" @click="loadOverviewRates(false)">重试</n-button>
          </n-alert>
          <p class="field-hint">
            汇率来自 FX 行情 USD/CNH（离岸人民币），备用公开汇率源兜底；最新汇率缓存 30 分钟，历史日线永久缓存。
          </p>
        </div>
      </section>

      <!-- 汇率对账明细（从看板页移入设置，默认折叠） -->
      <section class="settings-card panel reconcile-card">
        <header class="settings-card-head">
          <div>
            <h3>汇率对账明细</h3>
            <p>按开仓自然日核对每天 USD 原值、使用汇率与折算后的人民币金额</p>
          </div>
          <n-button size="small" tertiary class="reconcile-toggle-btn" @click="showReconcile = !showReconcile">
            {{ showReconcile ? '收起' : '展开明细' }}
          </n-button>
        </header>
        <div v-if="showReconcile" class="form-body currency-form-body reconcile-body">
          <p class="field-hint">
            仅统计已出结果交易；日期归组口径与原 USD 看板一致。同日多笔使用不同历史汇率时标记「混合汇率」。
          </p>
          <div class="reconcile-table-wrap">
            <table class="currency-reconcile-table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th class="num">笔数</th>
                  <th class="num">USD 盈亏</th>
                  <th class="num">折算汇率</th>
                  <th class="num">CNY 盈亏</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in visibleReconcile" :key="row.date">
                  <td>{{ row.date }}</td>
                  <td class="num">{{ row.trade_count }}</td>
                  <td class="num" :class="row.usd_net >= 0 ? 'positive' : 'negative'">{{ signedUsd(row.usd_net) }}</td>
                  <td class="num">
                    {{ row.rate_avg ? row.rate_avg.toFixed(4) : '—' }}
                    <small v-if="row.mixed" class="mixed-badge">混合</small>
                  </td>
                  <td class="num" :class="row.cny_net >= 0 ? 'positive' : 'negative'">{{ formatCny(row.cny_net) }}</td>
                </tr>
                <tr v-if="!visibleReconcile.length">
                  <td colspan="5" class="empty-cell">暂无已出结果交易</td>
                </tr>
              </tbody>
              <tfoot v-if="reconcileRows.length">
                <tr>
                  <td>合计（{{ reconcileRows.length }} 天）</td>
                  <td class="num">—</td>
                  <td class="num" :class="reconcileTotals.usd >= 0 ? 'positive' : 'negative'">
                    {{ signedUsd(reconcileTotals.usd) }}
                  </td>
                  <td class="num">{{ reconcileTotals.avgRate.toFixed(4) }}</td>
                  <td class="num" :class="reconcileTotals.cny >= 0 ? 'positive' : 'negative'">
                    {{ formatCny(reconcileTotals.cny) }}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <div v-if="reconcileRows.length > 31" class="reconcile-more">
            <n-button size="small" tertiary @click="showAllReconcile = !showAllReconcile">
              {{ showAllReconcile ? '只看最近 31 天' : `查看全部 ${reconcileRows.length} 天` }}
            </n-button>
          </div>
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
.reconcile-body {
  gap: 12px;
}
.reconcile-table-wrap {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: 10px;
}
.currency-reconcile-table {
  width: 100%;
  min-width: 520px;
  border-collapse: collapse;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
}
.currency-reconcile-table th,
.currency-reconcile-table td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--line-soft, var(--line));
  text-align: left;
  white-space: nowrap;
  color: var(--text);
}
.currency-reconcile-table th {
  background: var(--panel-2);
  color: var(--muted);
  font-weight: 600;
  font-size: 12px;
}
.currency-reconcile-table tfoot td {
  font-weight: 700;
  background: var(--panel-2);
  border-bottom: none;
}
.currency-reconcile-table .num {
  text-align: right;
}
.mixed-badge {
  display: inline-block;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--accent-soft, rgba(47, 93, 138, 0.12));
  color: var(--accent);
  font-size: 10px;
}
.empty-cell {
  text-align: center !important;
  color: var(--muted) !important;
}
.reconcile-more {
  display: flex;
  justify-content: center;
}

@media (max-width: 720px) {
  .mode-options {
    grid-template-columns: 1fr;
  }
  .currency-options {
    grid-template-columns: 1fr;
  }
  .currency-settings-panel .settings-card-head {
    align-items: flex-start;
    flex-wrap: wrap;
  }
}
</style>
