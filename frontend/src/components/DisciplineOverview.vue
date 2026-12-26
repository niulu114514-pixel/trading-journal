<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { useDialog, useMessage } from 'naive-ui'
import { api } from '../services/api'

interface SampleTrade {
  id: number
  symbol: string
  entry_time: string
  return_amount: number | null
  lots?: number | null
}
interface EvidencePair {
  label: string
  from: SampleTrade
  to: SampleTrade
}
interface ErrorStat {
  tag: string
  count: number
  total_loss: number
  total_return: number
  max_loss: number
  last_at: string
  trade_ids: number[]
  sample_trades: SampleTrade[]
  auto_count?: number
}
interface RecentMistake {
  title: string
  tag: string
  severity: 'high' | 'medium' | 'low'
  evidence: string
  fix: string
  trade_ids: number[]
  trades: SampleTrade[]
  evidence_pairs?: EvidencePair[]
  confidence: '高' | '中' | '低'
  review_date: string
  updated_at: string
}
interface MemoryItem {
  id: number
  kind: string
  content: string
  trigger_text: string | null
  pinned: boolean
  source: string | null
  evidence_trade_ids: number[]
  updated_at: string
}
interface LabelTrade {
  id: number
  symbol: string
  direction: string
  lots: number | null
  entry_time: string
  exit_time: string | null
  return_amount: number | null
  review: string | null
  mistake_tags: string | null
  tags: string[]
  suggested_tags: string[]
}
interface OverviewData {
  window: string
  today: string
  mistake_tag_options: string[]
  latest_review: {
    trade_date: string
    summary: string
    verdict: string
    cooling_line: string
    updated_at: string
  } | null
  action_line: string
  top_error: ErrorStat | null
  recent_mistake: RecentMistake | null
  errors: ErrorStat[]
  memories: MemoryItem[]
  label_trades: LabelTrade[]
}

const props = withDefaults(
  defineProps<{
    date: string
    reviewing?: boolean
    refreshKey?: number
    moduleIndexEnabled?: boolean
    enabledModules?: Partial<Record<SectionKey, boolean>>
    autoMistakeTagsEnabled?: boolean
  }>(),
  {
    reviewing: false,
    refreshKey: 0,
    moduleIndexEnabled: true,
    enabledModules: () => ({}),
    autoMistakeTagsEnabled: true
  }
)
const emit = defineEmits<{ (event: 'reanalyze'): void }>()

const message = useMessage()
const dialog = useDialog()
const windowFilter = ref<'30d' | '90d' | 'all'>('30d')
type SectionKey = 'cooling' | 'errors' | 'recent' | 'memory' | 'label'
const SECTION_IDS: Record<SectionKey, string> = {
  cooling: 'disc-sec-cooling',
  errors: 'disc-sec-errors',
  recent: 'disc-sec-recent',
  memory: 'disc-sec-memory',
  label: 'disc-sec-label'
}
const openSections = reactive<Record<SectionKey, boolean>>({
  cooling: true,
  errors: false,
  recent: false,
  memory: false,
  label: false
})
function toggleSection(key: SectionKey) {
  openSections[key] = !openSections[key]
}
function openSection(key: SectionKey) {
  // 切换模式：未展开 -> 展开并跳转；已展开 -> 再点一次即收起。
  if (openSections[key]) {
    openSections[key] = false
    return
  }
  openSections[key] = true
  void nextTick(() => {
    document.getElementById(SECTION_IDS[key])?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
}
function isSectionEnabled(key: SectionKey): boolean {
  return props.enabledModules[key] !== false
}
const indexItems = computed(() => {
  const all: Array<{ key: SectionKey; badge: string; label: string }> = [
    { key: 'cooling', badge: '降', label: '降温卡' },
    { key: 'errors', badge: '错', label: '错误档案' },
    { key: 'recent', badge: '严', label: '近期错误' },
    { key: 'memory', badge: '忆', label: 'AI 记忆' },
    { key: 'label', badge: '标', label: '历史补标' }
  ]
  return all.filter((item) => isSectionEnabled(item.key))
})
function setAllSections(open: boolean) {
  for (const key of Object.keys(openSections) as SectionKey[]) {
    if (isSectionEnabled(key)) openSections[key] = open
  }
}
watch(
  () => props.autoMistakeTagsEnabled,
  () => void loadOverview()
)
defineExpose({ openSection, setAllSections })

const overview = ref<OverviewData | null>(null)
const overviewLoading = ref(false)
const overviewError = ref('')
const expandedTag = ref<string | null>(null)
const tagEdits = reactive<Record<number, string[]>>({})
const savedTags = ref<Record<number, string[]>>({})
const savingTags = ref(false)
const showAllLabels = ref(false)

const memoryModalOpen = ref(false)
const memorySaving = ref(false)
const editingMemoryId = ref<number | null>(null)
const memoryForm = reactive({
  content: '',
  trigger_text: '',
  kind: 'insight' as 'insight' | 'pattern' | 'commitment',
  pinned: false
})

const tagOptions = computed(() => overview.value?.mistake_tag_options || [])
const errorSummary = computed(() => {
  const errors = overview.value?.errors || []
  if (!overview.value) return '加载中…'
  return errors.length ? `近窗口共 ${errors.length} 类错误，影响最大：${errors[0].tag}` : '当前窗口还没有错误标签'
})
const recentSummary = computed(() =>
  overview.value?.recent_mistake
    ? `${overview.value.recent_mistake.title} · 置信度 ${overview.value.recent_mistake.confidence}`
    : '还没有 AI 诊断记录'
)
const memorySummary = computed(() => {
  const memories = overview.value?.memories || []
  return `${memories.length} 条记忆 · ${memories.filter((item) => item.pinned).length} 条置顶`
})
const labelSummary = computed(() =>
  dirtyUpdates.value.length
    ? `有 ${dirtyUpdates.value.length} 笔修改待保存`
    : `最近 ${overview.value?.label_trades?.length || 0} 笔交易 · 批量补错误标签`
)

const dirtyUpdates = computed(() =>
  Object.keys(tagEdits)
    .map(Number)
    .filter((id) => {
      const current = [...(tagEdits[id] || [])].sort().join(',')
      const initial = [...(savedTags.value[id] || [])].sort().join(',')
      return current !== initial
    })
)
const visibleLabelTrades = computed(() => {
  const list = overview.value?.label_trades || []
  return showAllLabels.value ? list : list.slice(0, 15)
})

function money(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  const number = Number(value)
  return `${number >= 0 ? '+' : ''}${number.toFixed(2)}`
}
function lossMoney(value: number | null | undefined) {
  const number = Number(value || 0)
  return number.toFixed(2)
}
function pnlClass(value: number | null | undefined) {
  const number = Number(value || 0)
  return number > 0 ? 'positive' : number < 0 ? 'negative' : ''
}
function severityType(value: string): 'error' | 'warning' | 'default' {
  return value === 'high' ? 'error' : value === 'medium' ? 'warning' : 'default'
}
function severityText(value: string) {
  return value === 'high' ? '严重' : value === 'medium' ? '中等' : '轻微'
}
function kindLabel(kind: string) {
  return kind === 'commitment' ? '承诺' : kind === 'pattern' ? '模式' : '结论'
}
function clockRange(trade: LabelTrade) {
  const start = trade.entry_time.includes(' ') ? trade.entry_time.slice(11, 19) : trade.entry_time
  if (!trade.exit_time) return start
  const end = trade.exit_time.includes(' ') ? trade.exit_time.slice(11, 19) : trade.exit_time
  return `${start}–${end}`
}

async function loadOverview() {
  overviewLoading.value = true
  overviewError.value = ''
  try {
    const result = await api.get<OverviewData>(
      `/discipline/overview?window=${windowFilter.value}&auto_tags=${props.autoMistakeTagsEnabled ? '1' : '0'}`
    )
    overview.value = result
    const nextEdits: Record<number, string[]> = {}
    const nextSaved: Record<number, string[]> = {}
    for (const trade of result.label_trades) {
      nextEdits[trade.id] = [...trade.tags]
      nextSaved[trade.id] = [...trade.tags]
    }
    for (const key of Object.keys(tagEdits)) delete tagEdits[Number(key)]
    Object.assign(tagEdits, nextEdits)
    savedTags.value = nextSaved
  } catch (error) {
    overviewError.value = error instanceof Error ? error.message : '纪律总览加载失败'
  } finally {
    overviewLoading.value = false
  }
}

const unpairedRecentTrades = computed(() => {
  const rm = overview.value?.recent_mistake
  if (!rm) return []
  const pairs = rm.evidence_pairs || []
  if (!pairs.length) return rm.trades
  const pairedIds = new Set<number>()
  for (const p of pairs) {
    pairedIds.add(p.from.id)
    pairedIds.add(p.to.id)
  }
  return rm.trades.filter((item) => !pairedIds.has(item.id))
})
function pairTime(t: SampleTrade): string {
  return t.entry_time.length >= 16 ? t.entry_time.slice(5, 16) : t.entry_time
}

function toggleTag(tradeId: number, tag: string) {
  const list = tagEdits[tradeId] ? [...tagEdits[tradeId]] : []
  const index = list.indexOf(tag)
  if (index >= 0) list.splice(index, 1)
  else list.push(tag)
  tagEdits[tradeId] = list
}
function isTagSelected(tradeId: number, tag: string) {
  return (tagEdits[tradeId] || []).includes(tag)
}
function isSuggested(trade: LabelTrade, tag: string) {
  return trade.suggested_tags.includes(tag) && !isTagSelected(trade.id, tag)
}
function applySuggested(trade: LabelTrade) {
  tagEdits[trade.id] = [...new Set([...(tagEdits[trade.id] || []), ...trade.suggested_tags])]
}
async function saveTags() {
  if (!dirtyUpdates.value.length) return
  savingTags.value = true
  try {
    await api.post('/discipline/trades/tags', {
      updates: dirtyUpdates.value.map((id) => ({ trade_id: id, mistake_tags: tagEdits[id] || [] }))
    })
    message.success('错误标签已保存')
    await loadOverview()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存错误标签失败')
  } finally {
    savingTags.value = false
  }
}

function openMemory(item?: MemoryItem) {
  editingMemoryId.value = item?.id ?? null
  memoryForm.content = item?.content || ''
  memoryForm.trigger_text = item?.trigger_text || ''
  memoryForm.kind = item?.kind === 'commitment' || item?.kind === 'pattern' ? item.kind : 'insight'
  memoryForm.pinned = Boolean(item?.pinned)
  memoryModalOpen.value = true
}
async function saveMemory() {
  if (!memoryForm.content.trim()) return message.error('请填写记忆内容')
  memorySaving.value = true
  try {
    const payload = {
      content: memoryForm.content.trim(),
      trigger_text: memoryForm.trigger_text.trim() || null,
      kind: memoryForm.kind,
      pinned: memoryForm.pinned
    }
    if (editingMemoryId.value) await api.put(`/discipline/memories/${editingMemoryId.value}`, payload)
    else await api.post('/discipline/memories', payload)
    memoryModalOpen.value = false
    message.success('记忆已保存')
    await loadOverview()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存记忆失败')
  } finally {
    memorySaving.value = false
  }
}
async function toggleMemoryPin(item: MemoryItem) {
  try {
    await api.put(`/discipline/memories/${item.id}`, { pinned: !item.pinned })
    await loadOverview()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '操作失败')
  }
}
function removeMemory(item: MemoryItem) {
  dialog.warning({
    title: '删除这条记忆？',
    content: item.content,
    positiveText: '删除',
    negativeText: '取消',
    async onPositiveClick() {
      try {
        await api.del(`/discipline/memories/${item.id}`)
        message.success('记忆已删除')
        await loadOverview()
      } catch (error) {
        message.error(error instanceof Error ? error.message : '删除失败')
      }
    }
  })
}

onMounted(loadOverview)
watch(windowFilter, () => void loadOverview())
watch(
  () => props.refreshKey,
  () => void loadOverview()
)
</script>

<template>
  <div class="discipline-overview">
    <section v-if="moduleIndexEnabled && indexItems.length" class="panel module-index" aria-label="纪律模块快速定位">
      <header class="module-index-head">
        <div><strong>模块定位</strong><small>点击展开并跳转，再点一次收起</small></div>
        <div class="module-index-actions">
          <button type="button" @click="setAllSections(true)">全展开</button>
          <button type="button" @click="setAllSections(false)">全收起</button>
        </div>
      </header>
      <div class="module-index-grid">
        <button
          v-for="item in indexItems"
          :key="item.key"
          type="button"
          class="module-index-item"
          :class="{ open: openSections[item.key as SectionKey] }"
          :aria-expanded="openSections[item.key as SectionKey]"
          @click="openSection(item.key as SectionKey)"
        >
          <i>{{ item.badge }}</i>
          <span>{{ item.label }}</span>
        </button>
      </div>
    </section>

    <div v-if="overviewError" class="panel discipline-error">{{ overviewError }}</div>
    <div v-if="overviewLoading && !overview" class="loading-center panel" style="min-height: 120px">
      <n-spin size="small" />
    </div>

    <template v-else-if="overview">
      <section v-if="isSectionEnabled('cooling')" id="disc-sec-cooling" class="panel discipline-block cooling-card">
        <header>
          <button
            type="button"
            class="block-head collapsible-head"
            :aria-expanded="openSections.cooling"
            @click="toggleSection('cooling')"
          >
            <span class="block-head-text">
              <strong>降温卡</strong>
              <small>{{ overview?.latest_review ? `最近复盘 · ${overview.latest_review.trade_date}` : date }}</small>
            </span>
            <span class="collapse-pill"
              >{{ openSections.cooling ? '收起' : '展开' }}<i>{{ openSections.cooling ? '⌃' : '⌄' }}</i></span
            >
          </button>
        </header>
        <div v-show="openSections.cooling" class="cooling-body">
          <p v-if="overview?.latest_review" class="cooling-summary">
            {{ overview.latest_review.summary }}
          </p>
          <p v-else class="cooling-summary muted">
            还没有 AI 日评。点击下方“重新分析”生成本日复盘，完成后自动上传到笔记。
          </p>
          <div class="cooling-facts">
            <div class="cooling-fact">
              <span>近期最严重错误</span>
              <strong>{{ overview?.recent_mistake?.title || '待 AI 分析确认' }}</strong>
            </div>
            <div class="cooling-fact">
              <span>历史错误影响最大</span>
              <strong v-if="overview?.top_error" class="negative">
                {{ overview.top_error.tag }} · {{ overview.top_error.count }} 次 ·
                {{ lossMoney(overview.top_error.total_loss) }}
              </strong>
              <strong v-else class="muted">暂无统计数据</strong>
            </div>
          </div>
          <div class="cooling-action">
            <span>行动提醒</span>
            <strong>{{ overview?.action_line || '先按计划执行；连亏后先暂停，不要急着把亏损赚回来。' }}</strong>
          </div>
          <div class="cooling-reanalyze">
            <n-button type="primary" secondary :loading="reviewing" @click="emit('reanalyze')">{{
              reviewing ? '分析中…' : '重新分析 ' + date
            }}</n-button>
          </div>
        </div>
      </section>

      <section v-if="isSectionEnabled('errors')" id="disc-sec-errors" class="panel discipline-block">
        <header>
          <button
            type="button"
            class="block-head collapsible-head"
            :aria-expanded="openSections.errors"
            @click="toggleSection('errors')"
          >
            <span class="block-head-text">
              <strong>历史错误档案</strong>
              <small>{{ errorSummary }}</small>
            </span>
            <span class="collapse-pill"
              >{{ openSections.errors ? '收起' : '展开' }}<i>{{ openSections.errors ? '⌃' : '⌄' }}</i></span
            >
          </button>
        </header>
        <div v-show="openSections.errors" class="collapsible-body">
          <div class="block-body-toolbar">
            <div class="window-tabs" role="tablist" aria-label="历史错误时间窗口">
              <button
                v-for="item in [
                  { key: '30d', label: '近 30 天' },
                  { key: '90d', label: '近 90 天' },
                  { key: 'all', label: '全部' }
                ]"
                :key="item.key"
                type="button"
                :class="{ active: windowFilter === item.key }"
                @click="windowFilter = item.key as '30d' | '90d' | 'all'"
              >
                {{ item.label }}
              </button>
            </div>
          </div>
          <p v-if="autoMistakeTagsEnabled && overview.errors.length" class="auto-tag-source-note">
            已自动合并规则引擎识别的客观行为标签（与手动标签按笔去重，不改动原始标签）；想写入手动标签可在下方「历史补标」确认保存。
          </p>
          <div v-if="overview.errors.length" class="error-archive-list">
            <article v-for="error in overview.errors" :key="error.tag" class="error-archive-item">
              <button
                type="button"
                class="error-archive-head"
                :aria-expanded="expandedTag === error.tag"
                @click="expandedTag = expandedTag === error.tag ? null : error.tag"
              >
                <span class="error-tag">{{ error.tag }}</span>
                <span class="error-count"
                  >{{ error.count }} 次<small v-if="error.auto_count" class="auto-count-badge"
                    >规则识别 {{ error.auto_count }}</small
                  ></span
                >
                <span class="error-stat"
                  >累计 <b class="negative">{{ lossMoney(error.total_loss) }}</b></span
                >
                <span class="error-stat"
                  >最大单笔 <b class="negative">{{ lossMoney(error.max_loss) }}</b></span
                >
                <span class="error-last">最近 {{ error.last_at.slice(5, 16) }}</span>
                <span class="expand-arrow">{{ expandedTag === error.tag ? '−' : '＋' }}</span>
              </button>
              <div v-if="expandedTag === error.tag" class="error-trade-list">
                <div v-for="item in error.sample_trades" :key="item.id" class="error-trade-row">
                  <span class="trade-id">#{{ item.id }}</span>
                  <span>{{ item.entry_time }}</span>
                  <strong>{{ item.symbol }}</strong>
                  <b :class="pnlClass(item.return_amount)">{{ money(item.return_amount) }}</b>
                </div>
                <p v-if="error.trade_ids.length > error.sample_trades.length" class="field-hint">
                  共 {{ error.trade_ids.length }} 笔，这里按亏损额列出前 {{ error.sample_trades.length }} 笔。
                </p>
              </div>
            </article>
          </div>
          <div v-else class="empty-box compact">
            <strong>这个窗口内还没有错误标签</strong>
            <p>
              {{
                autoMistakeTagsEnabled
                  ? '规则自动识别暂未命中明显异常，也可到下方“历史补标”手动补充标签。'
                  : '规则自动识别已关闭；到下方“历史补标”打标签或在「设置 → 纪律复盘」开启自动识别。'
              }}
            </p>
          </div>
        </div>
      </section>

      <section
        v-if="isSectionEnabled('recent')"
        id="disc-sec-recent"
        class="panel discipline-block recent-mistake-block"
      >
        <header>
          <button
            type="button"
            class="block-head collapsible-head"
            :aria-expanded="openSections.recent"
            @click="toggleSection('recent')"
          >
            <span class="block-head-text">
              <strong>近期最严重错误</strong>
              <small>{{ recentSummary }}</small>
            </span>
            <span class="collapse-pill"
              >{{ openSections.recent ? '收起' : '展开' }}<i>{{ openSections.recent ? '⌃' : '⌄' }}</i></span
            >
          </button>
        </header>
        <div v-show="openSections.recent" class="collapsible-body">
          <div v-if="overview.recent_mistake" class="recent-mistake-body">
            <div class="recent-mistake-title-row">
              <h4>{{ overview.recent_mistake.title }}</h4>
              <span class="confidence">置信度：{{ overview.recent_mistake.confidence }}</span>
            </div>
            <p v-if="overview.recent_mistake.evidence" class="mistake-evidence">
              <b>错误证据</b>{{ overview.recent_mistake.evidence }}
            </p>
            <p v-if="overview.recent_mistake.fix" class="mistake-fix">
              <b>诊断建议</b>{{ overview.recent_mistake.fix }}
            </p>
            <div v-if="overview.recent_mistake.trade_ids.length" class="mistake-trade-chips">
              <span v-for="id in overview.recent_mistake.trade_ids.slice(0, 16)" :key="id">#{{ id }}</span>
            </div>
            <div
              v-if="overview.recent_mistake.evidence_pairs && overview.recent_mistake.evidence_pairs.length"
              class="mistake-evidence-pairs"
            >
              <div v-for="(pair, pIdx) in overview.recent_mistake.evidence_pairs" :key="pIdx" class="mistake-pair-card">
                <div class="mistake-pair-label">{{ pair.label }}</div>
                <div class="mistake-pair-row">
                  <div class="mistake-pair-node">
                    <span>#{{ pair.from.id }} · {{ pair.from.symbol }}</span>
                    <small>{{ pairTime(pair.from) }} · {{ pair.from.lots ?? '—' }} 手</small>
                    <b :class="pnlClass(pair.from.return_amount)">{{ money(pair.from.return_amount) }}</b>
                  </div>
                  <span class="mistake-pair-arrow">→</span>
                  <div class="mistake-pair-node to">
                    <span>#{{ pair.to.id }} · {{ pair.to.symbol }}</span>
                    <small>{{ pairTime(pair.to) }} · {{ pair.to.lots ?? '—' }} 手</small>
                    <b :class="pnlClass(pair.to.return_amount)">{{ money(pair.to.return_amount) }}</b>
                  </div>
                </div>
              </div>
            </div>
            <div v-if="unpairedRecentTrades.length" class="error-trade-list">
              <div v-for="item in unpairedRecentTrades" :key="item.id" class="error-trade-row">
                <span class="trade-id">#{{ item.id }}</span>
                <span>{{ item.entry_time }} · {{ item.lots ?? '—' }}手</span>
                <strong>{{ item.symbol }}</strong>
                <b :class="pnlClass(item.return_amount)">{{ money(item.return_amount) }}</b>
              </div>
            </div>
            <small class="update-time"
              >更新于 {{ overview.recent_mistake.updated_at }}（{{ overview.recent_mistake.review_date }}）</small
            >
          </div>
          <div v-else class="empty-box compact">
            <strong>还没有 AI 诊断记录</strong>
            <p>先在上方选择有交易的日期并生成纪律复盘。</p>
          </div>
        </div>
      </section>

      <section v-if="isSectionEnabled('memory')" id="disc-sec-memory" class="panel discipline-block">
        <header>
          <button
            type="button"
            class="block-head collapsible-head"
            :aria-expanded="openSections.memory"
            @click="toggleSection('memory')"
          >
            <span class="block-head-text">
              <strong>AI 记忆库</strong>
              <small>{{ memorySummary }}</small>
            </span>
            <span class="collapse-pill"
              >{{ openSections.memory ? '收起' : '展开' }}<i>{{ openSections.memory ? '⌃' : '⌄' }}</i></span
            >
          </button>
        </header>
        <div v-show="openSections.memory" class="collapsible-body">
          <div class="block-body-toolbar memory-toolbar">
            <span class="field-hint">生成 AI 日评会自动沉淀候选记忆；手动新增或置顶一条纪律承诺。</span>
            <n-button size="small" type="primary" secondary @click="openMemory()">新增记忆</n-button>
          </div>
          <div v-if="overview.memories.length" class="memory-list">
            <article v-for="item in overview.memories" :key="item.id" class="memory-card">
              <div class="memory-card-head">
                <span class="memory-kind" :class="{ pinned: item.pinned }">{{
                  item.pinned ? '已置顶' : kindLabel(item.kind)
                }}</span>
                <small v-if="item.trigger_text">{{ item.trigger_text }}</small>
              </div>
              <p>{{ item.content }}</p>
              <div v-if="item.evidence_trade_ids.length" class="memory-evidence">
                证据：{{
                  item.evidence_trade_ids
                    .slice(0, 8)
                    .map((id) => '#' + id)
                    .join('、')
                }}
              </div>
              <div class="memory-actions">
                <n-button size="tiny" @click="toggleMemoryPin(item)">{{ item.pinned ? '取消置顶' : '置顶' }}</n-button>
                <n-button size="tiny" @click="openMemory(item)">编辑</n-button>
                <n-button size="tiny" type="error" quaternary @click="removeMemory(item)">删除</n-button>
              </div>
            </article>
          </div>
          <div v-else class="empty-box compact">
            <strong>记忆库还是空的</strong>
            <p>生成 AI 日评会自动沉淀候选记忆；你也可以手动新增或置顶一条纪律承诺。</p>
          </div>
        </div>
      </section>

      <section v-if="isSectionEnabled('label')" id="disc-sec-label" class="panel discipline-block">
        <header>
          <button
            type="button"
            class="block-head collapsible-head"
            :aria-expanded="openSections.label"
            @click="toggleSection('label')"
          >
            <span class="block-head-text">
              <strong>历史补标</strong>
              <small>{{ labelSummary }}</small>
            </span>
            <span class="collapse-pill"
              >{{ openSections.label ? '收起' : '展开' }}<i>{{ openSections.label ? '⌃' : '⌄' }}</i></span
            >
          </button>
        </header>
        <div v-show="openSections.label" class="collapsible-body">
          <div class="block-body-toolbar label-toolbar">
            <span class="field-hint">虚线高亮的“待确认”标签来自规则特征建议，点一下即可采纳。</span>
            <n-button
              type="primary"
              size="small"
              :disabled="!dirtyUpdates.length"
              :loading="savingTags"
              @click="saveTags"
            >
              保存修改{{ dirtyUpdates.length ? `（${dirtyUpdates.length}）` : '' }}
            </n-button>
          </div>
          <div v-if="overview.label_trades.length" class="label-trade-list">
            <article v-for="trade in visibleLabelTrades" :key="trade.id" class="label-trade-card">
              <div class="label-trade-top">
                <span class="trade-id">#{{ trade.id }}</span>
                <span>{{ clockRange(trade) }}</span>
                <strong>{{ trade.symbol }}</strong>
                <span>{{ trade.direction }} · {{ trade.lots }} 手</span>
                <b class="label-pnl" :class="pnlClass(trade.return_amount)">{{ money(trade.return_amount) }}</b>
              </div>
              <div class="label-trade-meta">
                <span class="full-date">{{ trade.entry_time.slice(0, 10) }}</span>
                <n-button
                  v-if="trade.suggested_tags.length"
                  size="tiny"
                  quaternary
                  type="warning"
                  @click="applySuggested(trade)"
                  >全部采纳建议</n-button
                >
              </div>
              <div class="tag-chip-list">
                <button
                  v-for="tag in tagOptions"
                  :key="tag"
                  type="button"
                  class="tag-chip"
                  :class="{ selected: isTagSelected(trade.id, tag), suggested: isSuggested(trade, tag) }"
                  @click="toggleTag(trade.id, tag)"
                >
                  {{ tag }}<small v-if="isSuggested(trade, tag)">待确认</small>
                </button>
              </div>
            </article>
          </div>
          <div v-else class="empty-box compact"><strong>还没有交易记录</strong></div>
          <div v-if="overview.label_trades.length > 15" class="label-more">
            <n-button text type="primary" @click="showAllLabels = !showAllLabels">
              {{ showAllLabels ? '收起' : `展开最近 ${overview.label_trades.length} 笔` }}
            </n-button>
          </div>
        </div>
      </section>
    </template>

    <!-- 记忆新增/编辑弹窗 -->
    <n-modal
      v-model:show="memoryModalOpen"
      preset="card"
      :title="editingMemoryId ? '编辑记忆' : '新增记忆'"
      class="memory-modal"
    >
      <div class="settings-stack">
        <label class="field">
          <span>记忆内容</span>
          <n-input v-model:value="memoryForm.content" type="textarea" :rows="4" maxlength="500" show-count />
        </label>
        <label class="field">
          <span>触发场景（可选）</span>
          <n-input v-model:value="memoryForm.trigger_text" placeholder="例如：晚间美盘波动大时 / 连续亏损后" />
        </label>
        <div class="field">
          <span>类型</span>
          <n-select
            v-model:value="memoryForm.kind"
            :options="[
              { label: '错误结论', value: 'insight' },
              { label: '重复模式', value: 'pattern' },
              { label: '纪律承诺', value: 'commitment' }
            ]"
          />
        </div>
        <div class="field switch-field">
          <div><span>置顶记忆</span><small>置顶后每次分析都会优先参考，不会被自动替换</small></div>
          <n-switch v-model:value="memoryForm.pinned" />
        </div>
        <div class="modal-actions">
          <n-button @click="memoryModalOpen = false">取消</n-button>
          <n-button type="primary" :loading="memorySaving" @click="saveMemory">保存</n-button>
        </div>
      </div>
    </n-modal>
  </div>
</template>
