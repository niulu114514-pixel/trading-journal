<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'
import {
  getPushPreset,
  PUSH_EVENT_OPTIONS,
  PUSH_TEMPLATE_PRESETS,
  PUSH_TEMPLATE_VARIABLES,
  type PushBodyType,
  type PushEventType,
  type PushHeaderItem,
  type PushHttpMethod
} from '../../../src/lib/push-presets'

interface PushChannel {
  id: string
  name: string
  enabled: boolean
  url: string
  method: PushHttpMethod
  body_type: PushBodyType
  headers: PushHeaderItem[]
  body_template: string
  timeout_ms: number
  events: PushEventType[]
  preset: string
  created_at?: string
  updated_at?: string
}

interface PushLog {
  id: string
  channel_id: string
  channel_name: string
  event: string
  title: string
  ok: boolean
  status: number
  latency_ms: number
  response_preview: string
  error: string
  created_at: string
}

interface TestResult {
  ok: boolean
  status: number
  latency_ms: number
  error: string | null
  response_preview: string
  rendered: null | {
    url: string
    method: string
    headers: Record<string, string>
    body?: string
  }
}

interface DeliveryResult {
  channel_id: string
  channel_name: string
  ok: boolean
  status: number
  latency_ms: number
  error?: string
}

const message = useMessage()
const loading = ref(false)
const savingList = ref(false)
const channels = ref<PushChannel[]>([])

const editorOpen = ref(false)
const savingEditor = ref(false)
const testingEditor = ref(false)
const testResult = ref<TestResult | null>(null)
const showRendered = ref(false)

const form = reactive({
  id: '',
  name: '',
  enabled: true,
  url: '',
  method: 'POST' as PushHttpMethod,
  body_type: 'json' as PushBodyType,
  headers: [] as PushHeaderItem[],
  body_template: '',
  timeoutSec: 10,
  events: ['reminder', 'review', 'backup', 'task_failed'] as PushEventType[],
  preset: 'generic_json'
})

const cardTestResults = reactive<Record<string, TestResult>>({})
const cardTestingId = ref('')

const manualTitle = ref('')
const manualBody = ref('')
const manualSelectedIds = ref<string[]>([])
const manualSending = ref(false)
const manualResults = ref<DeliveryResult[]>([])

const logs = ref<PushLog[]>([])
const logsLoading = ref(false)

const enabledChannels = computed(() => channels.value.filter((c) => c.enabled))
const activePresetHint = computed(() => getPushPreset(form.preset).hint)
const activePresetUrlPlaceholder = computed(() => getPushPreset(form.preset).url_placeholder)

const eventLabelMap: Record<string, string> = {
  reminder: '定时提醒',
  review: 'AI复盘',
  backup: '备份结果',
  task_failed: '失败告警',
  manual: '手动推送',
  test: '测试'
}

function presetLabel(key: string) {
  return getPushPreset(key).label
}

function maskUrl(url: string) {
  return url
    .replace(/([?&](?:key|token|access_token)=)[^&]+/gi, '$1***')
    .replace(/(SendKey=)[^&]+/gi, '$1***')
    .replace(/(\/hook\/)[^\s/]+/gi, '$1***')
    .replace(/(\/bot)[0-9]{6,}:[A-Za-z0-9_-]+/gi, '$1***')
}

function formatLogsTime(ts: string) {
  // 后端存北京时间字符串 YYYY-MM-DD HH:mm:ss；若为 ISO 则格式化
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(ts)) return ts.slice(5, 16)
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ts
  return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ')
}

async function loadChannels() {
  loading.value = true
  try {
    const data = await api.get<{ channels: PushChannel[] }>('/push/settings')
    channels.value = data.channels || []
    const enabledIds = new Set(enabledChannels.value.map((c) => c.id))
    const kept = manualSelectedIds.value.filter((id) => enabledIds.has(id))
    manualSelectedIds.value = kept.length ? kept : enabledChannels.value.map((c) => c.id)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '加载推送渠道失败')
  } finally {
    loading.value = false
  }
}

async function loadLogs() {
  logsLoading.value = true
  try {
    const data = await api.get<{ logs: PushLog[] }>('/push/logs')
    logs.value = data.logs || []
  } catch {
    /* 日志读取失败静默 */
  } finally {
    logsLoading.value = false
  }
}

function resetForm(ch?: Partial<PushChannel>) {
  const base = getPushPreset(ch?.preset || 'generic_json')
  form.id = ch?.id || ''
  form.name = ch?.name || ''
  form.enabled = ch?.enabled !== undefined ? ch.enabled : true
  form.url = ch?.url !== undefined ? ch.url : base.url
  form.method = ch?.method || base.method
  form.body_type = ch?.body_type || base.body_type
  form.headers = (ch?.headers || base.headers).map((h) => ({ ...h }))
  form.body_template = ch?.body_template !== undefined ? ch.body_template : base.body_template
  form.timeoutSec = Math.round((ch?.timeout_ms || 10_000) / 1000)
  form.events = (ch?.events || [...PUSH_EVENT_OPTIONS.map((o) => o.value)]) as PushEventType[]
  form.preset = ch?.preset || base.key
  testResult.value = null
  showRendered.value = false
}

function openCreate(presetKey = 'generic_json') {
  const p = getPushPreset(presetKey)
  resetForm({ preset: p.key, events: [...PUSH_EVENT_OPTIONS.map((o) => o.value)] as PushEventType[] })
  if (presetKey !== 'generic_json') form.name = p.label
  editorOpen.value = true
}

function openEdit(ch: PushChannel) {
  resetForm(ch)
  editorOpen.value = true
}

function applyPreset(key: string) {
  const p = getPushPreset(key)
  form.preset = p.key
  form.url = p.url
  form.method = p.method
  form.body_type = p.body_type
  form.headers = p.headers.map((h) => ({ ...h }))
  form.body_template = p.body_template
  if (!form.name.trim()) form.name = p.label
  testResult.value = null
  message.success(`已套用「${p.label}」模板，请补全地址或 Body 中的 Key 后测试`)
}

function addHeader(presetKey?: string) {
  form.headers.push({ key: presetKey || '', value: '' })
}

function removeHeader(index: number) {
  form.headers.splice(index, 1)
}

function insertVariable(token: string) {
  const textarea = document.querySelector<HTMLTextAreaElement>('.push-body-textarea textarea')
  if (!textarea) {
    form.body_template += token
    return
  }
  const start = textarea.selectionStart ?? form.body_template.length
  const end = textarea.selectionEnd ?? start
  form.body_template = form.body_template.slice(0, start) + token + form.body_template.slice(end)
  const cursor = start + token.length
  void nextTick(() => {
    textarea.focus()
    textarea.setSelectionRange(cursor, cursor)
  })
}

function toPayload() {
  return {
    ...(form.id ? { id: form.id } : {}),
    name: form.name.trim(),
    enabled: form.enabled,
    url: form.url.trim(),
    method: form.method,
    body_type: form.body_type,
    headers: form.headers.filter((h) => h.key.trim()).map((h) => ({ key: h.key.trim(), value: h.value })),
    body_template: form.body_template,
    timeout_ms: Math.min(30_000, Math.max(3_000, Math.round(Number(form.timeoutSec || 10) * 1000))),
    events: [...form.events],
    preset: form.preset
  }
}

function cleanChannelPayload(c: PushChannel) {
  return {
    id: c.id,
    name: c.name,
    enabled: c.enabled,
    url: c.url,
    method: c.method,
    body_type: c.body_type,
    headers: (c.headers || []).map((h) => ({ key: h.key, value: h.value })),
    body_template: c.body_template,
    timeout_ms: c.timeout_ms,
    events: [...(c.events || [])],
    preset: c.preset
  }
}

async function saveChannelsList(next: PushChannel[], successTip?: string) {
  savingList.value = true
  try {
    const res = await api.put<{ channels: PushChannel[] }>('/push/settings', {
      channels: next.map(cleanChannelPayload)
    })
    channels.value = res.channels || []
    manualSelectedIds.value = enabledChannels.value.map((c) => c.id)
    if (successTip) message.success(successTip)
    return true
  } catch (error) {
    message.error(error instanceof Error ? error.message : '保存推送渠道失败')
    void loadChannels()
    return false
  } finally {
    savingList.value = false
  }
}

async function saveEditor() {
  if (!form.name.trim()) return message.warning('请填写渠道名称')
  if (!form.url.trim()) return message.warning('请填写 Webhook 地址')
  savingEditor.value = true
  const payload = toPayload()
  const exists = channels.value.some((c) => c.id === payload.id)
  const merged: any[] = exists
    ? channels.value.map((c) => (c.id === payload.id ? { ...payload } : c))
    : [...channels.value.map((c) => ({ ...c })), payload]
  const ok = await saveChannelsList(merged, '推送渠道已保存')
  savingEditor.value = false
  if (ok) editorOpen.value = false
}

async function toggleChannel(ch: PushChannel, value: boolean) {
  const next = channels.value.map((c) => (c.id === ch.id ? { ...c, enabled: value } : { ...c }))
  await saveChannelsList(next)
}

async function removeChannel(ch: PushChannel) {
  const next = channels.value.filter((c) => c.id !== ch.id).map((c) => ({ ...c }))
  await saveChannelsList(next, `已删除「${ch.name}」`)
}

async function testEditorConfig() {
  if (!form.name.trim()) return message.warning('请先填写渠道名称')
  if (!form.url.trim()) return message.warning('请先填写 Webhook 地址')
  testingEditor.value = true
  testResult.value = null
  try {
    const res = await api.post<TestResult>('/push/test', { channel: toPayload() })
    testResult.value = res
    if (res.ok) message.success(`测试推送成功（HTTP ${res.status}，${res.latency_ms}ms）`)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '测试请求失败')
  } finally {
    testingEditor.value = false
  }
}

async function testSavedChannel(ch: PushChannel) {
  cardTestingId.value = ch.id
  try {
    const res = await api.post<TestResult>('/push/test', { channel: ch })
    cardTestResults[ch.id] = res
  } catch (error) {
    cardTestResults[ch.id] = {
      ok: false,
      status: 0,
      latency_ms: 0,
      error: error instanceof Error ? error.message : '测试失败',
      response_preview: '',
      rendered: null
    }
  } finally {
    cardTestingId.value = ''
  }
}

function toggleManualChannel(id: string, checked: boolean) {
  if (checked) {
    if (!manualSelectedIds.value.includes(id)) manualSelectedIds.value = [...manualSelectedIds.value, id]
  } else {
    manualSelectedIds.value = manualSelectedIds.value.filter((x) => x !== id)
  }
}

async function sendManualPush() {
  if (!manualTitle.value.trim() && !manualBody.value.trim()) return message.warning('请填写标题或正文')
  if (!manualSelectedIds.value.length) return message.warning('请至少勾选一个接收渠道')
  manualSending.value = true
  manualResults.value = []
  try {
    const res = await api.post<{ ok: boolean; results: DeliveryResult[] }>('/push/send', {
      title: manualTitle.value.trim(),
      body: manualBody.value,
      channel_ids: manualSelectedIds.value
    })
    manualResults.value = res.results || []
    if (res.ok) message.success('全部渠道推送成功')
    else message.warning('部分或全部渠道推送失败，请查看下方结果')
    void loadLogs()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '手动推送失败')
  } finally {
    manualSending.value = false
  }
}

async function clearLogs() {
  try {
    await api.del('/push/logs')
    logs.value = []
    message.success('推送记录已清空')
  } catch (error) {
    message.error(error instanceof Error ? error.message : '清空失败')
  }
}

onMounted(() => {
  void loadChannels()
  void loadLogs()
})
</script>

<template>
  <div class="push-settings-panel">
    <!-- 推送渠道 -->
    <section class="settings-card panel push-channels-card">
      <div class="settings-card-head">
        <div>
          <h3>Webhook 推送渠道</h3>
          <p>可建多个渠道，各自勾选订阅事件；支持 IP:端口、http/https、自定义请求头与 Body 模板。</p>
        </div>
        <div class="push-head-actions">
          <n-button size="small" secondary :loading="loading" @click="loadChannels">刷新</n-button>
          <n-button type="primary" size="small" class="new-push-channel-btn" @click="openCreate('generic_json')">
            + 新建推送渠道
          </n-button>
        </div>
      </div>

      <div class="push-preset-quickbar">
        <span>快速新建：</span>
        <button
          v-for="p in PUSH_TEMPLATE_PRESETS.slice(1, 8)"
          :key="p.key"
          type="button"
          class="preset-quick-chip"
          @click="openCreate(p.key)"
        >
          {{ p.label }}
        </button>
      </div>

      <div v-if="loading && !channels.length" class="loading-center"><n-spin size="small" /></div>
      <div v-else-if="!channels.length" class="empty-box push-empty">
        <strong>还没有配置推送渠道</strong>
        <p>点击「新建推送渠道」，选择平台模板填入 Webhook 地址，点「测试当前配置」立即验证。</p>
      </div>

      <div v-else class="push-channel-list">
        <article v-for="ch in channels" :key="ch.id" class="push-channel-item" :class="{ disabled: !ch.enabled }">
          <div class="push-channel-top">
            <div class="push-channel-title">
              <strong>{{ ch.name }}</strong>
              <n-tag size="tiny" round :bordered="false" type="info">{{ presetLabel(ch.preset) }}</n-tag>
              <n-tag size="tiny" round :bordered="false" :type="ch.enabled ? 'success' : 'default'">
                {{ ch.enabled ? '已启用' : '已停用' }}
              </n-tag>
            </div>
            <div class="push-channel-actions">
              <n-switch
                :value="ch.enabled"
                size="small"
                class="push-channel-switch"
                :disabled="savingList"
                @update:value="(v) => toggleChannel(ch, Boolean(v))"
              />
              <n-button
                size="tiny"
                secondary
                class="test-saved-push-btn"
                :loading="cardTestingId === ch.id"
                @click="testSavedChannel(ch)"
              >
                测试
              </n-button>
              <n-button size="tiny" quaternary class="edit-push-btn" @click="openEdit(ch)">编辑</n-button>
              <n-popconfirm @positive-click="removeChannel(ch)">
                <template #trigger>
                  <n-button size="tiny" quaternary type="error" class="delete-push-btn">删除</n-button>
                </template>
                确定删除推送渠道「{{ ch.name }}」？删除后不再向它推送消息。
              </n-popconfirm>
            </div>
          </div>
          <div class="push-channel-url">{{ ch.method }} {{ maskUrl(ch.url) }}</div>
          <div class="push-channel-events">
            <span class="ev-label">订阅事件：</span>
            <template v-if="ch.events && ch.events.length">
              <n-tag v-for="ev in ch.events" :key="ev" size="tiny" round :bordered="false" class="ev-tag">
                {{ eventLabelMap[ev] || ev }}
              </n-tag>
            </template>
            <small v-else>未订阅自动事件（仍可手动发送或被定时任务指定）</small>
          </div>

          <div v-if="cardTestResults[ch.id]" class="push-inline-test" :class="{ ok: cardTestResults[ch.id].ok }">
            <strong>{{ cardTestResults[ch.id].ok ? '测试成功' : '测试失败' }}</strong>
            <span>HTTP {{ cardTestResults[ch.id].status || '—' }} · {{ cardTestResults[ch.id].latency_ms }}ms</span>
            <small v-if="cardTestResults[ch.id].error">{{ cardTestResults[ch.id].error }}</small>
            <small v-else-if="cardTestResults[ch.id].response_preview"
              >返回：{{ cardTestResults[ch.id].response_preview }}</small
            >
          </div>
        </article>
      </div>
    </section>

    <!-- 手动发送 -->
    <section class="settings-card panel push-manual-card">
      <div class="settings-card-head">
        <div>
          <h3>手动推送一条消息</h3>
          <p>随时输入标题与正文，勾选任意已启用的渠道立即发送。</p>
        </div>
      </div>

      <div class="push-manual-form">
        <n-form label-placement="top" @submit.prevent>
          <n-form-item label="消息标题">
            <n-input
              v-model:value="manualTitle"
              class="manual-title-input"
              placeholder="例如：行情提醒 / 临时通知"
              maxlength="200"
            />
          </n-form-item>
          <n-form-item label="消息正文（支持换行）">
            <n-input
              v-model:value="manualBody"
              class="manual-body-input"
              type="textarea"
              :rows="3"
              placeholder="输入要推送的正文内容…"
              maxlength="8000"
            />
          </n-form-item>
          <n-form-item label="发送到哪些渠道（仅列出已启用渠道）">
            <div v-if="enabledChannels.length" class="manual-channel-checks">
              <n-checkbox
                v-for="ch in enabledChannels"
                :key="ch.id"
                :checked="manualSelectedIds.includes(ch.id)"
                :label="ch.name"
                class="manual-channel-check"
                @update:checked="(v) => toggleManualChannel(ch.id, Boolean(v))"
              />
            </div>
            <small v-else class="field-hint">暂无已启用的渠道，请先在上方新建并启用。</small>
          </n-form-item>
          <div class="manual-actions">
            <n-button
              type="primary"
              class="send-manual-push-btn"
              :loading="manualSending"
              :disabled="!enabledChannels.length"
              @click="sendManualPush"
            >
              立即推送
            </n-button>
            <span class="field-hint">本次将推送给 {{ manualSelectedIds.length }} 个渠道</span>
          </div>
        </n-form>

        <div v-if="manualResults.length" class="manual-results">
          <div v-for="r in manualResults" :key="r.channel_id" class="manual-result-row" :class="{ ok: r.ok }">
            <strong>{{ r.ok ? '✓' : '✕' }} {{ r.channel_name }}</strong>
            <span>{{ r.ok ? `HTTP ${r.status} · ${r.latency_ms}ms` : r.error || `HTTP ${r.status}` }}</span>
          </div>
        </div>
      </div>
    </section>

    <!-- 推送历史 -->
    <section class="settings-card panel push-logs-card">
      <div class="settings-card-head">
        <div>
          <h3>推送历史记录</h3>
          <p>记录手动推送与自动事件推送的送达结果（最近 80 条；测试消息单独展示不入此列表）。</p>
        </div>
        <div class="push-head-actions">
          <n-button size="small" secondary :loading="logsLoading" @click="loadLogs">刷新</n-button>
          <n-popconfirm @positive-click="clearLogs">
            <template #trigger>
              <n-button size="small" quaternary :disabled="!logs.length">清空记录</n-button>
            </template>
            确定清空全部推送历史记录？（不影响推送渠道配置）
          </n-popconfirm>
        </div>
      </div>

      <div v-if="!logs.length" class="empty-box compact"><strong>暂无推送记录</strong></div>
      <ul v-else class="push-log-list">
        <li v-for="log in logs" :key="log.id" class="push-log-item" :class="{ failed: !log.ok }">
          <div class="push-log-main">
            <span class="log-dot" :class="{ ok: log.ok }"></span>
            <strong class="log-title">{{ log.title }}</strong>
            <n-tag size="tiny" round :bordered="false">{{ eventLabelMap[log.event] || log.event }}</n-tag>
            <span class="log-time">{{ formatLogsTime(log.created_at) }} · {{ log.latency_ms }}ms</span>
          </div>
          <div class="push-log-sub">
            <span>渠道：{{ log.channel_name }} · HTTP {{ log.status || '—' }}</span>
            <small v-if="!log.ok" class="log-err">{{ log.error }}</small>
            <small v-else-if="log.response_preview" class="log-resp">返回：{{ log.response_preview }}</small>
          </div>
        </li>
      </ul>
    </section>

    <!-- 渠道编辑弹窗 -->
    <n-modal
      v-model:show="editorOpen"
      preset="card"
      title="配置推送渠道"
      class="push-editor-modal"
      style="width: min(780px, 94vw)"
    >
      <n-form label-placement="top" class="push-editor-form" @submit.prevent>
        <div class="editor-two-cols">
          <n-form-item label="渠道名称">
            <n-input
              v-model:value="form.name"
              class="push-name-input"
              placeholder="例如：我的企业微信群 / 服务器通知"
              maxlength="60"
            />
          </n-form-item>
          <n-form-item label="启用状态">
            <div class="switch-line-label">
              <n-switch v-model:value="form.enabled" size="small" />
              <span>{{ form.enabled ? '启用（按订阅事件自动推送）' : '停用（暂停一切推送）' }}</span>
            </div>
          </n-form-item>
        </div>

        <div class="push-field-block">
          <div class="push-label-row">
            <span>平台模板（点选自动填充请求格式）</span>
            <small>套用会覆盖下方 URL / 请求头 / Body 模板，不会改渠道名称</small>
          </div>
          <div class="preset-pills">
            <button
              v-for="p in PUSH_TEMPLATE_PRESETS"
              :key="p.key"
              type="button"
              class="preset-pill"
              :class="{ active: form.preset === p.key }"
              @click="applyPreset(p.key)"
            >
              {{ p.label }}
            </button>
          </div>
        </div>

        <n-form-item label="Webhook 地址（支持 http/https、IP:端口，支持 {{title}} 等变量）">
          <n-input
            v-model:value="form.url"
            class="push-url-input mono-input"
            :placeholder="activePresetUrlPlaceholder"
          />
          <small class="field-hint">{{ activePresetHint }}</small>
        </n-form-item>

        <div class="editor-two-cols">
          <n-form-item label="请求方法">
            <n-radio-group v-model:value="form.method" class="push-method-group">
              <n-radio-button value="POST">POST</n-radio-button>
              <n-radio-button value="PUT">PUT</n-radio-button>
              <n-radio-button value="GET">GET</n-radio-button>
            </n-radio-group>
          </n-form-item>
          <n-form-item v-if="form.method !== 'GET'" label="Body 编码格式">
            <n-radio-group v-model:value="form.body_type" class="push-bodytype-group">
              <n-radio-button value="json">JSON</n-radio-button>
              <n-radio-button value="form">表单</n-radio-button>
              <n-radio-button value="text">纯文本</n-radio-button>
            </n-radio-group>
          </n-form-item>
          <n-form-item v-else label="说明">
            <small class="field-hint">GET 请求不发送 Body，参数请直接写在上方 URL 的查询字符串中。</small>
          </n-form-item>
        </div>

        <div class="push-field-block">
          <div class="push-label-row">
            <span>自定义请求头 Headers</span>
            <div class="header-quick-actions">
              <button type="button" class="header-mini-btn" @click="addHeader('Authorization')">+ Authorization</button>
              <button type="button" class="header-mini-btn" @click="addHeader()">+ 添加请求头</button>
            </div>
          </div>
          <div v-if="form.headers.length" class="headers-editor-list">
            <div v-for="(h, i) in form.headers" :key="i" class="header-row-item">
              <n-input v-model:value="h.key" class="header-key-input" placeholder="Header 名称，如 Authorization" />
              <n-input v-model:value="h.value" class="header-val-input" placeholder="值，如 Bearer xxx（支持变量）" />
              <n-button size="small" quaternary type="error" class="remove-header-btn" @click="removeHeader(i)"
                >删</n-button
              >
            </div>
          </div>
          <small v-else class="field-hint"
            >未设置自定义请求头；若 Body 格式需要 Content-Type 系统会自动补上默认值。</small
          >
        </div>

        <div v-if="form.method !== 'GET'" class="push-field-block">
          <div class="push-label-row">
            <span>Body 模板（点击变量插入光标处）</span>
            <small v-if="form.body_type === 'json'">JSON 模式下变量会自动转义换行与引号</small>
            <small
              v-else-if="form.body_type === 'form'"
              v-text="'格式：title={{title}}&desp={{body}}，变量值自动 URL 编码'"
            />
          </div>
          <n-input
            v-model:value="form.body_template"
            class="push-body-textarea"
            type="textarea"
            :rows="4"
            placeholder="输入请求体模板…"
          />
          <div class="var-chips-row">
            <button
              v-for="v in PUSH_TEMPLATE_VARIABLES"
              :key="v.token"
              type="button"
              class="var-chip"
              :title="'插入 ' + v.label + ' 变量'"
              @click="insertVariable(v.token)"
            >
              {{ v.token }} <span>{{ v.label }}</span>
            </button>
          </div>
        </div>

        <div class="editor-two-cols">
          <n-form-item label="超时时间（秒，3–30）">
            <n-input-number v-model:value="form.timeoutSec" :min="3" :max="30" :step="1" class="push-timeout-input" />
          </n-form-item>
        </div>

        <div class="push-field-block">
          <div class="push-label-row">
            <span>订阅自动推送事件（勾选后，对应事件发生时会自动推送到本渠道）</span>
          </div>
          <div class="push-events-grid">
            <label v-for="opt in PUSH_EVENT_OPTIONS" :key="opt.value" class="push-event-check-card">
              <n-checkbox
                :checked="form.events.includes(opt.value)"
                :value="opt.value"
                class="push-event-checkbox"
                @update:checked="
                  (v) => {
                    if (v) {
                      if (!form.events.includes(opt.value)) form.events.push(opt.value)
                    } else form.events = form.events.filter((e) => e !== opt.value)
                  }
                "
              >
                <strong>{{ opt.label }}</strong>
              </n-checkbox>
              <small>{{ opt.description }}</small>
            </label>
          </div>
          <small class="field-hint">提示：「手动推送」和「测试」始终发给你当场勾选的渠道，不受上方订阅限制。</small>
        </div>

        <div class="push-test-box">
          <div class="push-test-actions">
            <n-button
              secondary
              type="primary"
              class="test-current-push-btn"
              :loading="testingEditor"
              @click="testEditorConfig"
            >
              测试当前配置（无需先保存）
            </n-button>
            <span v-if="!testResult" class="field-hint">测试只发送固定测试词，不会发送任何交易数据</span>
          </div>
          <div v-if="testResult" class="push-test-result" :class="{ ok: testResult.ok }">
            <div class="test-res-head">
              <strong>{{ testResult.ok ? '✓ 推送测试成功' : '✕ 推送测试失败' }}</strong>
              <span>HTTP {{ testResult.status || '无响应' }} · 耗时 {{ testResult.latency_ms }}ms</span>
            </div>
            <p v-if="testResult.error" class="test-res-error">{{ testResult.error }}</p>
            <p v-if="testResult.response_preview" class="test-res-body">接口返回：{{ testResult.response_preview }}</p>
            <n-collapse>
              <n-collapse-item title="查看实际渲染并发送的请求详情" name="rendered">
                <div v-if="testResult.rendered" class="rendered-preview">
                  <div>
                    <b>{{ testResult.rendered.method }}</b> {{ testResult.rendered.url }}
                  </div>
                  <pre v-if="Object.keys(testResult.rendered.headers).length">{{
                    JSON.stringify(testResult.rendered.headers, null, 2)
                  }}</pre>
                  <pre v-if="testResult.rendered.body">{{ testResult.rendered.body }}</pre>
                </div>
              </n-collapse-item>
            </n-collapse>
          </div>
        </div>
      </n-form>

      <template #footer>
        <div class="editor-footer push-editor-footer">
          <n-button @click="editorOpen = false">取消</n-button>
          <n-button type="primary" class="save-push-channel-btn" :loading="savingEditor" @click="saveEditor">
            保存渠道
          </n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.push-settings-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.push-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.push-preset-quickbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
  font-size: 12px;
  color: var(--muted);
}
.preset-quick-chip {
  border: 1px solid var(--line);
  background: var(--panel-2);
  color: var(--text-2);
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 12px;
  cursor: pointer;
}
.preset-quick-chip:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.push-empty {
  padding: 22px 16px;
  text-align: center;
}
.push-empty p {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--muted);
}
.push-channel-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.push-channel-item {
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px 14px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.push-channel-item.disabled {
  opacity: 0.72;
}
.push-channel-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.push-channel-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.push-channel-title > strong {
  font-size: 14px;
  color: var(--text-strong);
}
.push-channel-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.push-channel-url {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  color: var(--text-2);
  word-break: break-all;
  line-height: 1.5;
}
.push-channel-events {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}
.ev-label {
  font-size: 12px;
  color: var(--muted);
}
.ev-tag {
  font-size: 11px;
}
.push-channel-events small {
  font-size: 11.5px;
  color: var(--muted);
}
.push-inline-test {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  background: rgba(214, 69, 69, 0.08);
  color: var(--red, #c73e3e);
}
.push-inline-test.ok {
  background: rgba(25, 152, 100, 0.1);
  color: var(--green, #138a5b);
}
.push-inline-test small {
  width: 100%;
  word-break: break-all;
}
.manual-channel-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
}
.manual-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.manual-results {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.manual-result-row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  background: rgba(214, 69, 69, 0.08);
}
.manual-result-row.ok {
  background: rgba(25, 152, 100, 0.1);
}
.push-log-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.push-log-item {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.push-log-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.log-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--red, #d64545);
  flex-shrink: 0;
}
.log-dot.ok {
  background: var(--green, #199864);
}
.log-title {
  font-size: 13px;
  color: var(--text-strong);
  word-break: break-all;
}
.log-time {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--muted);
}
.push-log-sub {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11.5px;
  color: var(--muted);
  padding-left: 16px;
}
.push-log-sub small {
  word-break: break-all;
}
.log-err {
  color: var(--red, #c73e3e);
}
.editor-two-cols {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.push-field-block {
  margin-bottom: 16px;
}
.push-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-strong);
  margin-bottom: 8px;
}
.push-label-row small {
  font-size: 11.5px;
  font-weight: 400;
  color: var(--muted);
}
.preset-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.preset-pill {
  border: 1px solid var(--line);
  background: var(--panel-2);
  color: var(--text-2);
  border-radius: 8px;
  padding: 5px 11px;
  font-size: 12px;
  cursor: pointer;
}
.preset-pill.active {
  border-color: var(--accent);
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  font-weight: 600;
}
.push-editor-form :deep(.n-form-item-blank) {
  flex-wrap: wrap;
}
.push-editor-form .n-form-item .field-hint {
  width: 100%;
  margin-top: 4px;
  line-height: 1.45;
}
.mono-input :deep(input) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
}
.push-body-textarea :deep(textarea) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
}
.var-chips-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 8px;
}
.var-chip {
  border: 1px solid var(--line);
  background: var(--panel-2);
  border-radius: 6px;
  padding: 2px 7px;
  font-size: 11px;
  font-family: ui-monospace, monospace;
  color: var(--accent);
  cursor: pointer;
}
.var-chip span {
  font-family: inherit;
  color: var(--muted);
  margin-left: 3px;
}
.header-quick-actions {
  display: flex;
  gap: 6px;
}
.header-mini-btn {
  border: 1px dashed var(--line);
  background: transparent;
  color: var(--accent);
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11.5px;
  cursor: pointer;
}
.headers-editor-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.header-row-item {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) auto;
  gap: 8px;
  align-items: center;
}
.push-events-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 6px;
}
.push-event-check-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  cursor: pointer;
  background: var(--panel-2);
}
.push-event-check-card small {
  padding-left: 26px;
  font-size: 11px;
  color: var(--muted);
  line-height: 1.45;
}
.push-test-box {
  border-top: 1px solid var(--line);
  padding-top: 14px;
}
.push-test-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.push-test-result {
  margin-top: 12px;
  padding: 11px 13px;
  border-radius: 10px;
  background: rgba(214, 69, 69, 0.08);
  font-size: 12.5px;
}
.push-test-result.ok {
  background: rgba(25, 152, 100, 0.1);
}
.test-res-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.test-res-error {
  margin: 6px 0 0;
  color: var(--red, #c73e3e);
  word-break: break-all;
}
.test-res-body {
  margin: 6px 0 0;
  color: var(--text-2);
  word-break: break-all;
}
.rendered-preview {
  font-size: 12px;
  word-break: break-all;
}
.rendered-preview pre {
  white-space: pre-wrap;
  word-break: break-all;
  background: var(--panel-2);
  padding: 8px;
  border-radius: 6px;
  margin: 6px 0 0;
}
.editor-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.switch-line-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-2);
  min-height: 34px;
}
.w-full {
  width: 100%;
}

@media (max-width: 720px) {
  .editor-two-cols,
  .push-events-grid {
    grid-template-columns: 1fr;
    gap: 0;
  }
  .push-events-grid {
    gap: 8px;
  }
  .header-row-item {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .header-val-input {
    grid-column: 1 / -1;
  }
  .log-time {
    margin-left: 0;
    width: 100%;
  }
}
</style>
