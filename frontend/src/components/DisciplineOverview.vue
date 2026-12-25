<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useDialog, useMessage } from 'naive-ui'
import { api } from '../services/api'

interface SampleTrade {
  id: number
  symbol: string
  entry_time: string
  return_amount: number | null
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
}
interface RecentMistake {
  title: string
  tag: string
  severity: 'high' | 'medium' | 'low'
  evidence: string
  fix: string
  trade_ids: number[]
  trades: SampleTrade[]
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

const props = withDefaults(defineProps<{ date: string; reviewing?: boolean; refreshKey?: number }>(), {
  reviewing: false,
  refreshKey: 0
})
const emit = defineEmits<{ (event: 'reanalyze'): void }>()

const message = useMessage()
const dialog = useDialog()
const windowFilter = ref<'30d' | '90d' | 'all'>('30d')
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
    const result = await api.get<OverviewData>(`/discipline/overview?window=${windowFilter.value}`)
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
    <!-- 1. 顶部降温卡 -->
    <section class="panel cooling-card">
      <div class="cooling-card-head">
        <div>
          <span class="cooling-kicker">{{
            overview?.latest_review ? `最近复盘 · ${overview.latest_review.trade_date}` : `降温卡 · ${date}`
          }}</span>
          <h3>先看清问题，再决定要不要开下一笔</h3>
        </div>
        <n-button
          type="primary"
          secondary
          :loading="reviewing"
          @click="emit('reanalyze')"
          aria-label="重新分析降温卡"
          >{{ reviewing ? '分析中…' : '重新分析' }}</n-button
        >
      </div>
      <p v-if="overview?.latest_review" class="cooling-summary">
        {{ overview.latest_review.summary }}
      </p>
      <p v-else class="cooling-summary muted">还没有 AI 日评。点击右侧“重新分析”生成本日复盘，完成后自动上传到笔记。</p>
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
          <strong v-else class="muted">补标后统计</strong>
        </div>
      </div>
      <div class="cooling-action">
        <span>行动提醒</span>
        <strong>{{ overview?.action_line || '先按计划执行；连亏后先暂停，不要急着把亏损赚回来。' }}</strong>
      </div>
    </section>

    <div v-if="overviewError" class="panel discipline-error">{{ overviewError }}</div>
    <div v-if="overviewLoading && !overview" class="loading-center panel" style="min-height: 140px">
      <n-spin size="small" />
    </div>

    <template v-else-if="overview">
      <!-- 2. 历史错误档案 -->
      <section class="panel discipline-block">
        <header class="block-head">
          <div>
            <h3>历史错误档案</h3>
            <p>按你确认的错误标签汇总，点开查看关联交易</p>
          </div>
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
        </header>
        <div v-if="overview.errors.length" class="error-archive-list">
          <article v-for="error in overview.errors" :key="error.tag" class="error-archive-item">
            <button
              type="button"
              class="error-archive-head"
              :aria-expanded="expandedTag === error.tag"
              @click="expandedTag = expandedTag === error.tag ? null : error.tag"
            >
              <span class="error-tag">{{ error.tag }}</span>
              <span class="error-count">{{ error.count }} 次</span>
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
          <p>到下方“历史补标”给历史交易打标签后，这里会自动汇总。</p>
        </div>
      </section>

      <!-- 3. 近期最严重错误 -->
      <section class="panel discipline-block recent-mistake-block">
        <header class="block-head">
          <div>
            <h3>近期最严重错误</h3>
            <p>来自最近一次 AI 纪律复盘，引用真实交易 ID 与证据</p>
          </div>
          <div v-if="overview.recent_mistake" class="mistake-tags-inline">
            <n-tag size="small" type="warning" round>{{ overview.recent_mistake.tag }}</n-tag>
            <n-tag size="small" :type="severityType(overview.recent_mistake.severity)" round>{{
              severityText(overview.recent_mistake.severity)
            }}</n-tag>
          </div>
        </header>
        <div v-if="overview.recent_mistake" class="recent-mistake-body">
          <div class="recent-mistake-title-row">
            <h4>{{ overview.recent_mistake.title }}</h4>
            <span class="confidence">置信度：{{ overview.recent_mistake.confidence }}</span>
          </div>
          <p v-if="overview.recent_mistake.evidence" class="mistake-evidence">
            <b>亏损证据</b>{{ overview.recent_mistake.evidence }}
          </p>
          <p v-if="overview.recent_mistake.fix" class="mistake-fix"><b>诊断建议</b>{{ overview.recent_mistake.fix }}</p>
          <div v-if="overview.recent_mistake.trade_ids.length" class="mistake-trade-chips">
            <span v-for="id in overview.recent_mistake.trade_ids.slice(0, 16)" :key="id">#{{ id }}</span>
          </div>
          <div v-if="overview.recent_mistake.trades.length" class="error-trade-list">
            <div v-for="item in overview.recent_mistake.trades" :key="item.id" class="error-trade-row">
              <span class="trade-id">#{{ item.id }}</span>
              <span>{{ item.entry_time }}</span>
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
      </section>

      <!-- 4. AI 记忆库 -->
      <section class="panel discipline-block">
        <header class="block-head">
          <div>
            <h3>AI 记忆库</h3>
            <p>保存反复出现的错误模式、触发场景与你置顶的提醒；置顶内容不会被自动覆盖</p>
          </div>
          <n-button size="small" type="primary" secondary @click="openMemory()">新增记忆</n-button>
        </header>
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
      </section>

      <!-- 5. 历史补标 -->
      <section class="panel discipline-block">
        <header class="block-head">
          <div>
            <h3>历史补标</h3>
            <p>给最近交易打错误标签；虚线高亮的“待确认”标签来自规则特征建议，点一下即可采纳</p>
          </div>
          <n-button
            type="primary"
            size="small"
            :disabled="!dirtyUpdates.length"
            :loading="savingTags"
            @click="saveTags"
          >
            保存修改{{ dirtyUpdates.length ? `（${dirtyUpdates.length}）` : '' }}
          </n-button>
        </header>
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
