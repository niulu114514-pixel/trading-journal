<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'

interface UsageDay {
  calls: number
  success_calls: number
  failed_calls: number
  rule_fallbacks: number
  tokens_in: number
  tokens_out: number
  neurons: number
  has_estimated: boolean
  by_model: Record<string, number>
}
interface AiUsageSummary {
  today_key: string
  free_quota_neurons: number
  today: UsageDay
  remaining_neurons: number
  used_percent: number
  total_calls_14d: number
  days_7: Array<{ date: string } & UsageDay>
  note: string
}
interface DisciplineSettingsData {
  ai_review_enabled: boolean
  single_analysis_enabled: boolean
  auto_upload_note: boolean
  module_index_enabled: boolean
  calendar_enabled: boolean
  cooling_enabled: boolean
  errors_enabled: boolean
  recent_enabled: boolean
  memory_enabled: boolean
  label_enabled: boolean
  auto_mistake_tags_enabled: boolean
  rule_check_enabled: boolean
  trade_reminder_enabled: boolean
  auto_daily_review_enabled: boolean
}

const message = useMessage()
const loading = ref(false)
const settings = reactive<DisciplineSettingsData>({
  ai_review_enabled: true,
  single_analysis_enabled: true,
  auto_upload_note: true,
  module_index_enabled: true,
  calendar_enabled: true,
  cooling_enabled: true,
  errors_enabled: true,
  recent_enabled: true,
  memory_enabled: true,
  label_enabled: true,
  auto_mistake_tags_enabled: true,
  rule_check_enabled: true,
  trade_reminder_enabled: true,
  auto_daily_review_enabled: false
})
const savingKeys = reactive<Record<string, boolean>>({})
const aiUsage = ref<AiUsageSummary | null>(null)
const autoDailyReviewTime = ref<'06:30' | '23:30'>('06:30')
const scheduleSaving = ref(false)

const aiSwitches: Array<{ key: keyof DisciplineSettingsData; label: string; desc: string }> = [
  {
    key: 'ai_review_enabled',
    label: 'AI 日纪律复盘',
    desc: '关闭后纪律页的「分析这一天 / 重新分析」将停用，已生成的复盘仍可查看。'
  },
  {
    key: 'single_analysis_enabled',
    label: '交易详情单笔立即分析',
    desc: '控制交易详情里 AI 逐笔指正卡片上的「立即分析」按钮（只分析当前一笔）。'
  },
  {
    key: 'auto_upload_note',
    label: '复盘后自动上传到 YAF 笔记',
    desc: '开启时日评完成后自动上传新版并替换旧版笔记；关闭则只保存在本站数据库。'
  },
  {
    key: 'auto_mistake_tags_enabled',
    label: '规则自动识别错误标签',
    desc: '纯代码按客观行为（追单、重仓、频繁交易等）自动汇总错误档案，不额外消耗 AI 额度，也不改你的原始标签。'
  },
  {
    key: 'rule_check_enabled',
    label: '昨日规则今日验收',
    desc: '生成日评时自动对照上一次定下的明日规则逐条判定遵守情况，未达标规则优先保留到明日继续执行。'
  },
  {
    key: 'trade_reminder_enabled',
    label: '新增交易显示纪律红线提醒',
    desc: '在新增交易弹窗顶部显示昨日规则与置顶承诺的只读提醒，不影响保存交易。'
  }
]

const moduleSwitches: Array<{ key: keyof DisciplineSettingsData; label: string; desc: string }> = [
  { key: 'module_index_enabled', label: '模块定位卡片', desc: '显示五格快捷定位栏（支持点击展开、再点收起）。' },
  { key: 'calendar_enabled', label: '逐笔指正日历', desc: '显示纪律页中部的逐笔指正日历。' },
  { key: 'cooling_enabled', label: '降温卡', desc: '显示最近复盘结论、行动提醒与冷静提示。' },
  { key: 'errors_enabled', label: '错误档案', desc: '按错误标签统计历史错误频次与亏损。' },
  { key: 'recent_enabled', label: '近期最严重错误', desc: '展示近期需要重点规避的严重问题。' },
  { key: 'memory_enabled', label: 'AI 记忆库', desc: '显示与管理长期纪律记忆（分析时仍会参考已保存记忆）。' },
  { key: 'label_enabled', label: '历史补标', desc: '批量为历史交易补充错误标签。' }
]

const barColor = computed(() => {
  const pct = aiUsage.value?.used_percent || 0
  if (pct >= 85) return '#e5484d'
  if (pct >= 50) return '#d97706'
  return '#16a34a'
})

const maxDayNeurons = computed(() => {
  const list = aiUsage.value?.days_7 || []
  return Math.max(1000, ...list.map((d) => d.neurons))
})

const modelEntries = computed(() => {
  const map = aiUsage.value?.today?.by_model || {}
  return Object.entries(map)
    .map(([model, count]) => ({ label: shortModelName(model), full: model, count }))
    .sort((a, b) => b.count - a.count)
})

function shortModelName(model: string): string {
  if (model.includes('llama-3.3-70b')) return 'Llama 3.3 70B（主）'
  if (model.includes('gpt-oss-20b')) return 'GPT-OSS 20B（备）'
  if (model.includes('glm-4.7')) return 'GLM-4.7 Flash（第三备选）'
  return model
}

function formatNum(n: number): string {
  return Number(n || 0).toLocaleString('zh-CN')
}

async function load() {
  loading.value = true
  try {
    const data = await api.get<{
      settings: DisciplineSettingsData
      auto_daily_review_time?: '06:30' | '23:30'
      ai_usage: AiUsageSummary
    }>('/discipline/settings')
    Object.assign(settings, data.settings)
    if (data.auto_daily_review_time) autoDailyReviewTime.value = data.auto_daily_review_time
    aiUsage.value = data.ai_usage
  } catch (error) {
    message.error(error instanceof Error ? error.message : '加载纪律设置失败')
  } finally {
    loading.value = false
  }
}

async function toggleSetting(key: keyof DisciplineSettingsData, value: boolean) {
  if (savingKeys[key]) return
  const prev = settings[key]
  settings[key] = value
  savingKeys[key] = true
  try {
    await api.put('/discipline/settings', { [key]: value })
    message.success('设置已保存')
  } catch (error) {
    settings[key] = prev
    message.error(error instanceof Error ? error.message : '保存失败')
  } finally {
    savingKeys[key] = false
  }
}

async function saveReviewTime(value: '06:30' | '23:30') {
  if (scheduleSaving.value || autoDailyReviewTime.value === value) return
  const prev = autoDailyReviewTime.value
  autoDailyReviewTime.value = value
  scheduleSaving.value = true
  try {
    await api.put('/discipline/settings', { auto_daily_review_time: value })
    message.success('自动复盘时间已保存')
  } catch (error) {
    autoDailyReviewTime.value = prev
    message.error(error instanceof Error ? error.message : '保存失败')
  } finally {
    scheduleSaving.value = false
  }
}

onMounted(load)
</script>

<template>
  <div class="disc-settings-stack">
    <!-- AI 使用额度 -->
    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>AI 使用额度（Workers AI）</h3>
          <p>免费额度 10,000 Neurons / 天，每日 UTC 00:00（北京时间早 8:00）重置</p>
        </div>
        <n-button size="small" secondary :loading="loading" @click="load">刷新用量</n-button>
      </header>

      <div class="ai-quota-body">
        <div class="ai-quota-top">
          <div>
            <small>今日已用（估算）</small>
            <strong class="ai-neurons-num">{{ formatNum(aiUsage?.today.neurons || 0) }}</strong>
            <span class="ai-neurons-unit">/ {{ formatNum(aiUsage?.free_quota_neurons || 10000) }} Neurons</span>
          </div>
          <div class="ai-remain-box">
            <small>剩余估算额度</small>
            <b>{{ formatNum(aiUsage?.remaining_neurons ?? 10000) }} Neurons</b>
          </div>
        </div>
        <div
          class="ai-quota-track"
          role="progressbar"
          :aria-valuenow="aiUsage?.used_percent || 0"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <div
            class="ai-quota-fill"
            :style="{ width: `${Math.min(100, aiUsage?.used_percent || 0)}%`, background: barColor }"
          ></div>
        </div>

        <div class="ai-quota-metrics">
          <div class="ai-metric-cell">
            <span>今日 AI 调用</span>
            <b>{{ aiUsage?.today.calls || 0 }} 次</b>
            <small>成功 {{ aiUsage?.today.success_calls || 0 }} 次</small>
          </div>
          <div class="ai-metric-cell">
            <span>降级规则版</span>
            <b>{{ aiUsage?.today.rule_fallbacks || 0 }} 次</b>
            <small>免费额度用尽时会触发</small>
          </div>
          <div class="ai-metric-cell">
            <span>输入 Tokens</span>
            <b>{{ formatNum(aiUsage?.today.tokens_in || 0) }}</b>
            <small>约 {{ formatNum(Math.round((aiUsage?.today.tokens_in || 0) * 0.0267)) }} N</small>
          </div>
          <div class="ai-metric-cell">
            <span>输出 Tokens</span>
            <b>{{ formatNum(aiUsage?.today.tokens_out || 0) }}</b>
            <small>输出单价约为输入 7.7 倍</small>
          </div>
        </div>

        <div v-if="modelEntries.length" class="ai-model-breakdown">
          <strong>今日模型调用分布</strong>
          <div v-for="m in modelEntries" :key="m.full" class="ai-model-row">
            <span>{{ m.label }}</span>
            <b>{{ m.count }} 次</b>
          </div>
        </div>

        <div class="ai-trend-box">
          <strong>近 7 天用量（Neurons 估算）</strong>
          <div class="ai-trend-bars">
            <div
              v-for="d in aiUsage?.days_7 || []"
              :key="d.date"
              class="ai-trend-col"
              :title="`${d.date}：${d.neurons} Neurons，调用 ${d.calls} 次`"
            >
              <span class="ai-trend-val">{{
                d.neurons ? (d.neurons >= 1000 ? (d.neurons / 1000).toFixed(1) + 'k' : d.neurons) : '0'
              }}</span>
              <div class="ai-trend-bar-slot">
                <div
                  class="ai-trend-bar"
                  :style="{ height: `${d.neurons ? Math.max(6, Math.round((d.neurons / maxDayNeurons) * 72)) : 2}px` }"
                ></div>
              </div>
              <small>{{ d.date.slice(5) }}</small>
            </div>
          </div>
        </div>

        <p class="ai-quota-note">{{ aiUsage?.note || '加载中…' }}</p>
        <p class="ai-quota-note muted">
          参考消耗：一次完整日评（70B）约 800–1,500 Neurons；一次单笔「立即分析」约 40–80 Neurons。近 14 天累计调用
          {{ aiUsage?.total_calls_14d || 0 }} 次。
        </p>
      </div>
    </section>

    <!-- AI 与笔记开关 -->
    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>AI 与笔记功能开关</h3>
          <p>关闭后对应按钮与后端接口会同时停用，防止误触消耗额度</p>
        </div>
      </header>
      <div class="disc-switch-list">
        <div v-for="item in aiSwitches" :key="item.key" class="disc-switch-row">
          <div>
            <strong>{{ item.label }}</strong>
            <p>{{ item.desc }}</p>
          </div>
          <n-switch
            :value="settings[item.key]"
            :loading="Boolean(savingKeys[item.key])"
            :aria-label="item.label"
            @update:value="(v: boolean) => toggleSetting(item.key, v)"
          />
        </div>
      </div>
    </section>

    <!-- 每日自动复盘 -->
    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>每日自动复盘（防忘点断档）</h3>
          <p>开启后由定时任务在指定时间自动为「尚未生成复盘」的交易日补做 AI 日评并上传 YAF</p>
        </div>
      </header>
      <div class="disc-switch-list">
        <div class="disc-switch-row">
          <div>
            <strong>启用每日自动纪律复盘</strong>
            <p>默认关闭。已有复盘的日期自动跳过不覆盖；当天无交易跳过；当日 Neurons 用量达 6,000 自动保护跳过。</p>
          </div>
          <n-switch
            :value="settings.auto_daily_review_enabled"
            :loading="Boolean(savingKeys.auto_daily_review_enabled)"
            aria-label="启用每日自动纪律复盘"
            @update:value="(v: boolean) => toggleSetting('auto_daily_review_enabled', v)"
          />
        </div>
      </div>
      <div class="auto-review-time-row">
        <div class="auto-review-time-info">
          <strong>触发时间（北京时间）</strong>
          <small>到点后由 Cloudflare Workflow 后台执行，刷新网页不影响，可在右下角任务中心查看进度</small>
        </div>
        <n-radio-group
          :value="autoDailyReviewTime"
          :disabled="scheduleSaving || !settings.auto_daily_review_enabled"
          size="small"
          aria-label="自动复盘触发时间"
          @update:value="(v: string) => saveReviewTime(v as '06:30' | '23:30')"
        >
          <n-radio-button value="06:30">06:30（复盘昨日）</n-radio-button>
          <n-radio-button value="23:30">23:30（复盘当天）</n-radio-button>
        </n-radio-group>
      </div>
    </section>

    <!-- 页面模块显示开关 -->
    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>纪律页面模块显示</h3>
          <p>关闭后只在纪律页隐藏对应模块，不会删除已有复盘或记忆数据</p>
        </div>
      </header>
      <div class="disc-switch-list">
        <div v-for="item in moduleSwitches" :key="item.key" class="disc-switch-row">
          <div>
            <strong>{{ item.label }}</strong>
            <p>{{ item.desc }}</p>
          </div>
          <n-switch
            :value="settings[item.key]"
            :loading="Boolean(savingKeys[item.key])"
            :aria-label="item.label"
            @update:value="(v: boolean) => toggleSetting(item.key, v)"
          />
        </div>
      </div>
    </section>
  </div>
</template>
