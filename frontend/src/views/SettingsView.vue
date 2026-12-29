<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDialog, useMessage } from 'naive-ui'
import SettingsBackupPanel from '../components/SettingsBackupPanel.vue'
import DisciplineSettingsPanel from '../components/DisciplineSettingsPanel.vue'
import CurrencySettingsPanel from '../components/CurrencySettingsPanel.vue'
import AiModelsSettingsPanel from '../components/AiModelsSettingsPanel.vue'
import SchedulerSettingsPanel from '../components/SchedulerSettingsPanel.vue'
import PushSettingsPanel from '../components/PushSettingsPanel.vue'
import { api } from '../services/api'
import { useTheme, type ThemeMode } from '../stores/theme'
import { useAuthStore } from '../stores/auth'
import { useJobsStore } from '../stores/jobs'
import type { Setting } from '../types'

interface ConfigEntry {
  config_key: string
  config_value: string
}

const route = useRoute()
const router = useRouter()
const message = useMessage()
const dialog = useDialog()
const theme = useTheme()
const auth = useAuthStore()
const jobs = useJobsStore()

const loading = ref(false)
const saving = ref(false)
const settings = ref<Record<string, Setting[]>>({})
const imageStats = reactive({ total: 0, totalBytes: 0 })
const search = ref('')
const statusFilter = ref<'all' | 'active' | 'inactive'>('all')

const categories: Record<string, string> = {
  symbol: '交易品种',
  timeframe: '时间级别',
  pattern: '交易形态',
  trade_type: '交易类型',
  market_cycle: '市场周期',
  exit_type: '出场方式'
}
const categoryIcons: Record<string, string> = {
  symbol: '◎',
  timeframe: '◷',
  pattern: '◇',
  trade_type: '⇄',
  market_cycle: '↻',
  exit_type: '⤴'
}
const categoryHints: Record<string, string> = {
  symbol: '可交易的品种，新增交易时可选',
  timeframe: '分析或执行使用的时间周期',
  pattern: '入场或出场依据的形态标签',
  trade_type: '交易策略或类型分类',
  market_cycle: '当时市场所处的周期阶段',
  exit_type: '平仓方式，例如止损、止盈'
}
const detailMeta: Record<string, { label: string; hint: string }> = {
  system: { label: '系统配置', hint: '应用名称、默认品种与 MCP 服务开关' },
  currency: { label: '币种与汇率', hint: '看板币种与汇率折算' },
  discipline: { label: '纪律复盘', hint: 'AI 使用额度、功能开关与页面模块显示' },
  'ai-models': { label: 'AI 模型接口', hint: '自定义 OpenAI 兼容接口与模型来源选择' },
  scheduler: { label: '定时任务与提醒', hint: '单 Cron 多任务：定时备份、AI 复盘与提醒' },
  push: { label: '消息推送', hint: '自定义 Webhook 推送渠道与自动通知' },
  storage: { label: '图片存储', hint: '图片保存策略与 Telegram 备份设置' },
  appearance: { label: '外观', hint: '选择浅色、深色或跟随系统' },
  backup: { label: '数据备份', hint: '创建、导出、导入与恢复完整备份' },
  account: { label: '账户安全', hint: '修改登录密码，其他设备将退出登录' }
}
const detailIcons: Record<string, string> = {
  currency: '¥',
  backup: '⇅',
  account: '⚿',
  appearance: '◐',
  storage: '▧',
  'ai-models': 'AI',
  scheduler: '⏰',
  push: '⇪'
}
const groups = [
  {
    key: 'trading',
    title: '交易选项',
    hint: '管理交易表单里可选的下拉选项',
    items: Object.keys(categories)
  },
  {
    key: 'system',
    title: '系统',
    hint: '应用基础设置、币种汇率、AI 模型、消息推送、纪律复盘与图片存储',
    items: ['system', 'currency', 'discipline', 'ai-models', 'push', 'storage', 'appearance']
  },
  { key: 'data', title: '数据', hint: '完整备份、定时任务与导入恢复', items: ['backup', 'scheduler'] },
  { key: 'account', title: '账户', hint: '登录密码与安全', items: ['account'] }
]
const allKeys = ['overview', ...groups.flatMap((group) => group.items)]
const active = computed(() => {
  const key = String(route.params.section || 'overview')
  return allKeys.includes(key) ? key : 'overview'
})
const isCategory = computed(() => Boolean(categories[active.value]))

const items = computed(() => settings.value[active.value] || [])
const filteredItems = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return items.value.filter((item) => {
    if (statusFilter.value === 'active' && !item.is_active) return false
    if (statusFilter.value === 'inactive' && item.is_active) return false
    if (!keyword) return true
    return `${item.label} ${item.value}`.toLowerCase().includes(keyword)
  })
})
const activeCount = (category: string) => (settings.value[category] || []).filter((item) => item.is_active).length
const symbolOptions = computed(() =>
  (settings.value.symbol || [])
    .filter((item) => item.is_active)
    .map((item) => ({ label: item.label, value: item.value }))
)
const pageTitle = computed(() => {
  if (isCategory.value) return categories[active.value]
  if (active.value === 'overview') return '设置'
  return detailMeta[active.value]?.label || '设置'
})
const pageHint = computed(() => {
  if (isCategory.value) return categoryHints[active.value] || ''
  if (active.value === 'overview') return '交易选项、系统配置、数据备份与账户安全'
  return detailMeta[active.value]?.hint || ''
})

// ---------- 选项编辑抽屉 ----------
const editorOpen = ref(false)
const editId = ref<number | null>(null)
const form = reactive({
  label: '',
  value: '',
  color: '#2f5d8a',
  sort_order: 0,
  is_active: true
})
const colorPresets = ['#2f5d8a', '#1f8757', '#c74b4b', '#a97b16', '#7c5cbf', '#0f8b8d', '#b05a7a', '#5f6b7a']

// ---------- 系统 / 存储 / 密码 ----------
const config = reactive({
  app_name: '交易日志系统',
  default_symbol: 'XAUUSD',
  mcp_enabled: true
})
const storage = reactive({ image_storage: 'r2', tg_bot_token: '', tg_chat_id: '' })
const password = reactive({ old_password: '', new_password: '', confirm_password: '' })
const configSnapshot = ref('')
const storageSnapshot = ref('')
const configDirty = computed(() => JSON.stringify(config) !== configSnapshot.value)
const storageDirty = computed(() => JSON.stringify(storage) !== storageSnapshot.value)
const passwordDirty = computed(() =>
  Boolean(password.old_password || password.new_password || password.confirm_password)
)
const themeOptions: Array<{ value: ThemeMode; label: string; hint: string }> = [
  { value: 'system', label: '跟随系统', hint: '随设备外观自动切换' },
  { value: 'light', label: '浅色', hint: '暖白纸感，明亮清爽' },
  { value: 'dark', label: '深色', hint: '石墨夜航，夜间更舒适' }
]

function readableSize(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1048576).toFixed(1)} MB`
}
async function load() {
  loading.value = true
  try {
    const [all, entries, imageData] = await Promise.all([
      api.get<Record<string, Setting[]>>('/settings/all'),
      api.get<ConfigEntry[]>('/config'),
      api.get<any>('/images?page=1&limit=1')
    ])
    settings.value = all
    const values = Object.fromEntries(entries.map((item) => [item.config_key, item.config_value]))
    config.app_name = values.app_name || '交易日志系统'
    config.default_symbol = values.default_symbol || 'XAUUSD'
    config.mcp_enabled = values.mcp_enabled !== 'false'
    storage.image_storage = values.image_storage || 'r2'
    storage.tg_bot_token = values.tg_bot_token || ''
    storage.tg_chat_id = values.tg_chat_id || ''
    configSnapshot.value = JSON.stringify(config)
    storageSnapshot.value = JSON.stringify(storage)
    imageStats.total = imageData.total || 0
    imageStats.totalBytes = imageData.total_bytes || 0
  } finally {
    loading.value = false
  }
}

function navigate(key: string) {
  const path = key === 'overview' ? '/settings' : `/settings/${key}`
  if (route.path !== path) void router.push(path)
}
function openEditor(item?: Setting) {
  editId.value = item?.id ?? null
  Object.assign(
    form,
    item
      ? {
          label: item.label,
          value: item.value,
          color: item.color || '#2f5d8a',
          sort_order: item.sort_order,
          is_active: Boolean(item.is_active)
        }
      : { label: '', value: '', color: '#2f5d8a', sort_order: items.value.length * 10, is_active: true }
  )
  editorOpen.value = true
}
function closeEditor() {
  editorOpen.value = false
  editId.value = null
}
async function save() {
  if (!form.label.trim() || !form.value.trim()) return message.error('请填写名称和保存值')
  saving.value = true
  try {
    const payload = { category: active.value, ...form }
    if (editId.value) await api.put(`/settings/${editId.value}`, payload)
    else await api.post('/settings', payload)
    message.success('选项已保存')
    closeEditor()
    await load()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存失败')
  } finally {
    saving.value = false
  }
}
async function toggle(item: Setting, value: boolean) {
  const previous = Boolean(item.is_active)
  item.is_active = value
  try {
    await api.put(`/settings/${item.id}`, { is_active: value })
    message.success(value ? '已启用' : '已停用')
  } catch (error) {
    item.is_active = previous
    message.error(error instanceof Error ? error.message : '状态更新失败')
  }
}
async function move(item: Setting, direction: -1 | 1) {
  const list = [...items.value]
  const index = list.findIndex((entry) => entry.id === item.id)
  const target = index + direction
  if (index < 0 || target < 0 || target >= list.length) return
  const reordered = [...list]
  ;[reordered[index], reordered[target]] = [reordered[target], reordered[index]]
  try {
    await Promise.all(
      reordered.map((entry, order) => api.put(`/settings/${entry.id}`, { sort_order: (order + 1) * 10 }))
    )
    message.success('排序已更新')
    await load()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '排序更新失败')
  }
}
function moveEditing(direction: -1 | 1) {
  const target = items.value.find((entry) => entry.id === editId.value)
  if (target) void move(target, direction)
}
function remove() {
  if (!editId.value) return
  const target = items.value.find((entry) => entry.id === editId.value)
  if (!target) return
  dialog.warning({
    title: '删除选项',
    content: `确定删除“${target.label}”吗？已有交易记录不会受影响。`,
    positiveText: '删除',
    negativeText: '取消',
    async onPositiveClick() {
      try {
        await api.del(`/settings/${target.id}`)
        message.success('选项已删除')
        closeEditor()
        await load()
      } catch (error) {
        message.error(error instanceof Error ? error.message : '选项删除失败')
      }
    }
  })
}

function configPayload() {
  return {
    app_name: config.app_name,
    default_symbol: config.default_symbol,
    mcp_enabled: String(config.mcp_enabled)
  }
}
function logout() {
  dialog.warning({
    title: '退出登录',
    content: '确定退出当前会话吗？',
    positiveText: '退出',
    negativeText: '取消',
    async onPositiveClick() {
      await auth.logout()
      await router.replace('/login')
    }
  })
}
async function saveConfig() {
  saving.value = true
  try {
    await api.put('/config', configPayload())
    configSnapshot.value = JSON.stringify(config)
    message.success('系统配置已保存')
    await load()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存失败')
  } finally {
    saving.value = false
  }
}
async function saveStorage(showSuccess = true) {
  saving.value = true
  try {
    await api.put('/config', storage)
    storageSnapshot.value = JSON.stringify(storage)
    if (showSuccess) message.success('存储配置已保存')
    await load()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存失败')
  } finally {
    saving.value = false
  }
}
async function testTelegram() {
  saving.value = true
  try {
    await saveStorage(false)
    const result = await api.post<any>('/tg/test', {})
    message.success(result.message || 'Telegram 连接测试成功')
  } catch (error) {
    message.error(error instanceof Error ? error.message : 'Telegram 连接测试失败')
  } finally {
    saving.value = false
  }
}
async function reconcile() {
  saving.value = true
  try {
    await api.post<any>('/images/reconcile', {})
    message.info('存储对账已进入后台任务中心，刷新网页也会继续并自动恢复进度')
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法启动对账')
  } finally {
    saving.value = false
  }
}
watch(
  () => jobs.lastCompletedByKind.reconcile_images,
  (task, prev) => {
    if (task && task !== prev) void load()
  }
)
async function changePassword() {
  if (password.new_password.length < 8) return message.error('新密码至少 8 位')
  if (password.new_password !== password.confirm_password) return message.error('两次输入的新密码不一致')
  saving.value = true
  try {
    await api.post('/auth/change-password', {
      old_password: password.old_password,
      new_password: password.new_password
    })
    Object.assign(password, { old_password: '', new_password: '', confirm_password: '' })
    message.success('密码已更新，其他登录会话已失效')
  } catch (error) {
    message.error(error instanceof Error ? error.message : '密码修改失败')
  } finally {
    saving.value = false
  }
}
function selectTheme(value: ThemeMode) {
  theme.setMode(value)
}

watch(active, () => {
  search.value = ''
  statusFilter.value = 'all'
  if (!allKeys.includes(String(route.params.section || 'overview'))) void router.replace('/settings')
  requestAnimationFrame(() => document.querySelector('.app-main')?.scrollTo({ top: 0 }))
})
watch(editorOpen, (open) => {
  document.body.style.overflow = open ? 'hidden' : ''
})

onMounted(() => {
  void load()
})
onBeforeUnmount(() => {
  document.body.style.overflow = ''
})
</script>

<template>
  <section class="page settings-page">
    <header class="page-head">
      <button v-if="active !== 'overview'" type="button" class="settings-back" @click="navigate('overview')">
        ‹ 返回设置
      </button>
      <div class="settings-head-text">
        <h1>{{ active === 'overview' ? '设置' : pageTitle }}</h1>
        <p>{{ pageHint }}</p>
      </div>
      <n-button v-if="isCategory" type="primary" class="desktop-add" @click="openEditor()">新增选项</n-button>
    </header>

    <div class="settings-layout">
      <aside class="settings-side" aria-label="设置导航">
        <button
          type="button"
          class="settings-side-item overview"
          :class="{ active: active === 'overview' }"
          @click="navigate('overview')"
        >
          <span>全部设置</span>
        </button>
        <template v-for="group in groups" :key="group.key">
          <strong class="settings-side-heading">{{ group.title }}</strong>
          <button
            v-for="key in group.items"
            :key="key"
            type="button"
            class="settings-side-item"
            :class="{ active: active === key }"
            @click="navigate(key)"
          >
            <span>{{ categories[key] || detailMeta[key]?.label || key }}</span>
            <b v-if="categories[key]">{{ activeCount(key) }}/{{ (settings[key] || []).length }}</b>
          </button>
        </template>
      </aside>

      <div class="settings-main">
        <n-spin :show="loading">
          <!-- 设置首页 -->
          <div v-if="active === 'overview'" class="settings-home">
            <section v-for="group in groups" :key="group.key" class="settings-group">
              <header class="settings-group-head">
                <h2>{{ group.title }}</h2>
                <p>{{ group.hint }}</p>
              </header>
              <div class="settings-home-grid">
                <button
                  v-for="key in group.items"
                  :key="key"
                  type="button"
                  class="settings-home-card"
                  @click="navigate(key)"
                >
                  <div class="settings-home-card-top">
                    <span class="settings-home-icon" :class="categories[key] ? 'dot' : 'glyph'">{{
                      categories[key] ? categoryIcons[key] : detailIcons[key] || '⚙'
                    }}</span>
                    <div>
                      <strong>{{ categories[key] || detailMeta[key]?.label }}</strong>
                      <small>{{ categories[key] ? categoryHints[key] : detailMeta[key]?.hint }}</small>
                    </div>
                    <span class="settings-home-arrow">›</span>
                  </div>
                  <div v-if="categories[key]" class="settings-home-meta">
                    <span class="settings-pill">{{ (settings[key] || []).length }} 个选项</span>
                    <span class="settings-pill soft">{{ activeCount(key) }} 个启用</span>
                  </div>
                </button>
              </div>
            </section>
          </div>

          <!-- 选项分类 -->
          <template v-else-if="isCategory">
            <div class="settings-toolbar">
              <div class="settings-search">
                <span aria-hidden="true">⌕</span>
                <input v-model="search" type="search" :placeholder="`搜索${categories[active]}名称或保存值`" />
              </div>
              <div class="settings-filter" role="group" aria-label="状态筛选">
                <button type="button" :class="{ active: statusFilter === 'all' }" @click="statusFilter = 'all'">
                  全部
                </button>
                <button type="button" :class="{ active: statusFilter === 'active' }" @click="statusFilter = 'active'">
                  已启用
                </button>
                <button
                  type="button"
                  :class="{ active: statusFilter === 'inactive' }"
                  @click="statusFilter = 'inactive'"
                >
                  已停用
                </button>
              </div>
            </div>
            <div class="settings-list panel">
              <div
                v-for="item in filteredItems"
                :key="item.id"
                class="option-row"
                role="button"
                tabindex="0"
                @click="openEditor(item)"
                @keydown.enter.prevent="openEditor(item)"
                @keydown.space.prevent="openEditor(item)"
              >
                <i class="option-color" :style="{ background: item.color || '#2f5d8a' }"></i>
                <div class="option-text">
                  <strong>{{ item.label }}</strong>
                  <small>{{ item.value }}</small>
                </div>
                <span class="option-state" :class="{ off: !item.is_active }">{{
                  item.is_active ? '启用' : '停用'
                }}</span>
                <span class="option-switch" @click.stop @keydown.stop>
                  <n-switch :value="Boolean(item.is_active)" size="small" @update:value="toggle(item, $event)" />
                </span>
              </div>
              <div v-if="!filteredItems.length" class="empty-box compact">
                <strong>{{ items.length ? '没有匹配的选项' : '还没有选项' }}</strong>
                <p>{{ items.length ? '换个关键词或筛选条件试试' : '点击下方按钮添加第一个选项' }}</p>
              </div>
            </div>
            <button type="button" class="settings-fab" @click="openEditor()">＋ 新增选项</button>
          </template>

          <!-- 系统配置 -->
          <div v-else-if="active === 'system'" class="settings-card panel">
            <header class="settings-card-head">
              <div>
                <h3>基础配置</h3>
                <p>这些信息会显示在页面标题与新增交易的默认值中</p>
              </div>
            </header>
            <div class="form-body">
              <label class="field">
                <span>应用名称</span>
                <n-input v-model:value="config.app_name" placeholder="交易日志系统" />
              </label>
              <label class="field">
                <span>默认交易品种</span>
                <n-select
                  v-model:value="config.default_symbol"
                  filterable
                  :options="symbolOptions"
                  placeholder="请先在交易品种中添加"
                />
              </label>
              <div class="field switch-field">
                <div>
                  <span>启用 MCP 服务</span>
                  <small>MCP 端点固定为 /api/mcp，关闭后所有 MCP 请求会立即停止服务。</small>
                </div>
                <n-switch v-model:value="config.mcp_enabled" />
              </div>
            </div>
            <div class="form-save-bar" :class="{ show: configDirty }">
              <span>有未保存的修改</span>
              <n-button type="primary" :loading="saving" :disabled="!configDirty" @click="saveConfig"
                >保存系统配置</n-button
              >
            </div>
            <div class="form-actions desktop-actions">
              <n-button type="primary" :loading="saving" :disabled="!configDirty" @click="saveConfig"
                >保存系统配置</n-button
              >
            </div>
          </div>

          <!-- 图片存储 -->
          <div v-else-if="active === 'storage'" class="settings-stack">
            <div class="settings-card panel">
              <header class="settings-card-head">
                <div>
                  <h3>图片存储策略</h3>
                  <p>当前共 {{ imageStats.total }} 张图片 · {{ readableSize(imageStats.totalBytes) }}</p>
                </div>
                <n-button size="small" :loading="saving" @click="reconcile">同步存储状态</n-button>
              </header>
              <div class="form-body">
                <div class="storage-options" role="radiogroup" aria-label="存储策略">
                  <button
                    type="button"
                    class="storage-option"
                    :class="{ active: storage.image_storage === 'r2' }"
                    role="radio"
                    :aria-checked="storage.image_storage === 'r2'"
                    @click="storage.image_storage = 'r2'"
                  >
                    <strong>Cloudflare R2</strong><small>网页与公开链接的主存储</small>
                  </button>
                  <button
                    type="button"
                    class="storage-option"
                    :class="{ active: storage.image_storage === 'tg' }"
                    role="radio"
                    :aria-checked="storage.image_storage === 'tg'"
                    @click="storage.image_storage = 'tg'"
                  >
                    <strong>Telegram</strong><small>仅保存到 Telegram 频道</small>
                  </button>
                  <button
                    type="button"
                    class="storage-option"
                    :class="{ active: storage.image_storage === 'both' }"
                    role="radio"
                    :aria-checked="storage.image_storage === 'both'"
                    @click="storage.image_storage = 'both'"
                  >
                    <strong>R2 + Telegram</strong><small>双写，兼顾访问速度与备份</small>
                  </button>
                </div>
                <p class="field-hint">
                  R2 是网页查看与公开链接的主存储。若在桶内手动删图，请点击“同步存储状态”清除失效记录与数量。
                </p>
              </div>
            </div>

            <div class="settings-card panel">
              <header class="settings-card-head">
                <div>
                  <h3>Telegram 备份</h3>
                  <p>可选配置，用于把图片同步到频道</p>
                </div>
              </header>
              <div class="form-body">
                <label class="field">
                  <span>Bot Token</span>
                  <n-input
                    v-model:value="storage.tg_bot_token"
                    type="password"
                    show-password-on="click"
                    placeholder="未配置"
                  />
                </label>
                <label class="field">
                  <span>Chat ID</span>
                  <n-input v-model:value="storage.tg_chat_id" placeholder="频道、群组或用户 ID" />
                </label>
              </div>
            </div>

            <div class="form-save-bar" :class="{ show: storageDirty }">
              <span>有未保存的修改</span>
              <n-button type="primary" :loading="saving" :disabled="!storageDirty" @click="saveStorage()"
                >保存存储配置</n-button
              >
            </div>
            <div class="form-actions desktop-actions">
              <n-button :loading="saving" @click="testTelegram">保存并测试 Telegram</n-button>
              <n-button type="primary" :loading="saving" :disabled="!storageDirty" @click="saveStorage()"
                >保存存储配置</n-button
              >
            </div>
          </div>

          <!-- 外观 -->
          <div v-else-if="active === 'appearance'" class="settings-card panel">
            <header class="settings-card-head">
              <div>
                <h3>主题外观</h3>
                <p>切换后立即生效，并在当前设备上记住选择</p>
              </div>
            </header>
            <div class="form-body">
              <div class="theme-options" role="radiogroup" aria-label="主题模式">
                <button
                  v-for="option in themeOptions"
                  :key="option.value"
                  type="button"
                  class="theme-option"
                  :class="{ active: theme.mode.value === option.value }"
                  role="radio"
                  :aria-checked="theme.mode.value === option.value"
                  @click="selectTheme(option.value)"
                >
                  <span class="theme-preview" :class="option.value"> <i></i><i></i><i></i> </span>
                  <strong>{{ option.label }}</strong>
                  <small>{{ option.hint }}</small>
                </button>
              </div>
              <p class="field-hint">
                当前显示：{{
                  theme.resolved.value === 'dark' ? '深色主题' : '浅色主题'
                }}。也可以在侧边栏底部随时快速切换。
              </p>
            </div>
          </div>

          <!-- 币种与汇率设置 -->
          <CurrencySettingsPanel v-else-if="active === 'currency'" />

          <!-- AI 模型接口 -->
          <AiModelsSettingsPanel v-else-if="active === 'ai-models'" />

          <!-- 定时任务与提醒 -->
          <SchedulerSettingsPanel v-else-if="active === 'scheduler'" />

          <PushSettingsPanel v-else-if="active === 'push'" />

          <!-- 纪律复盘设置 -->
          <DisciplineSettingsPanel v-else-if="active === 'discipline'" />

          <!-- 数据备份 -->
          <SettingsBackupPanel v-else-if="active === 'backup'" />

          <!-- 账户安全 -->
          <div v-else-if="active === 'account'" class="settings-card panel">
            <header class="settings-card-head">
              <div>
                <h3>修改密码</h3>
                <p>修改后保留当前会话，其他设备将退出登录</p>
              </div>
            </header>
            <div class="form-body">
              <label class="field">
                <span>当前密码</span>
                <n-input v-model:value="password.old_password" type="password" show-password-on="click" />
              </label>
              <label class="field">
                <span>新密码</span>
                <n-input
                  v-model:value="password.new_password"
                  type="password"
                  show-password-on="click"
                  placeholder="至少 8 位"
                />
              </label>
              <label class="field">
                <span>确认新密码</span>
                <n-input v-model:value="password.confirm_password" type="password" show-password-on="click" />
              </label>
            </div>
            <div class="form-save-bar" :class="{ show: passwordDirty }">
              <span>有未保存的修改</span>
              <n-button type="primary" :loading="saving" :disabled="!passwordDirty" @click="changePassword"
                >更新密码</n-button
              >
            </div>
            <div class="form-actions desktop-actions">
              <n-button type="primary" :loading="saving" :disabled="!passwordDirty" @click="changePassword"
                >更新密码</n-button
              >
            </div>
          </div>
        </n-spin>
      </div>
    </div>

    <!-- 退出登录只放在设置首页底部；账户安全、数据备份、选项分类等子页面一律不重复显示 -->
    <div v-if="active === 'overview'" class="settings-logout panel">
      <div>
        <strong>当前登录账号：{{ auth.username || '已登录' }}</strong>
        <p>退出当前设备的登录状态，其他设备会话不受影响。</p>
      </div>
      <n-button type="error" ghost @click="logout">退出登录</n-button>
    </div>

    <!-- 新增 / 编辑选项：手机底部抽屉，电脑居中弹窗 -->
    <div v-if="editorOpen" class="sheet-backdrop" @click.self="closeEditor">
      <section class="sheet-panel" role="dialog" aria-modal="true" :aria-label="editId ? '编辑选项' : '新增选项'">
        <header class="sheet-head">
          <div>
            <small>{{ categories[active] }}</small>
            <h3>{{ editId ? '编辑选项' : '新增选项' }}</h3>
          </div>
          <button type="button" aria-label="关闭" @click="closeEditor">✕</button>
        </header>
        <div class="sheet-body">
          <label class="field">
            <span>显示名称</span>
            <n-input v-model:value="form.label" placeholder="例如：突破回踩" />
          </label>
          <label class="field">
            <span>保存值</span>
            <n-input v-model:value="form.value" placeholder="保存到数据库的值" />
          </label>
          <div class="field">
            <span>标识颜色</span>
            <div class="color-swatches">
              <button
                v-for="color in colorPresets"
                :key="color"
                type="button"
                class="color-swatch"
                :class="{ active: form.color.toLowerCase() === color }"
                :style="{ background: color }"
                :aria-label="`选择颜色 ${color}`"
                @click="form.color = color"
              ></button>
            </div>
          </div>
          <div class="field switch-field">
            <div>
              <span>启用该选项</span>
              <small>停用后不会出现在新增交易的下拉选项中</small>
            </div>
            <n-switch v-model:value="form.is_active" />
          </div>
          <div v-if="editId" class="sort-row">
            <span>排序</span>
            <div>
              <n-button size="small" @click="moveEditing(-1)">上移</n-button>
              <n-button size="small" @click="moveEditing(1)">下移</n-button>
            </div>
          </div>
        </div>
        <footer class="sheet-foot">
          <n-button v-if="editId" type="error" ghost class="sheet-delete" @click="remove">删除</n-button>
          <span class="sheet-spacer"></span>
          <n-button @click="closeEditor">取消</n-button>
          <n-button type="primary" :loading="saving" @click="save">保存</n-button>
        </footer>
      </section>
    </div>
  </section>
</template>
