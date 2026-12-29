<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useDialog, useMessage } from 'naive-ui'
import { api } from '../services/api'

type TaskType = 'backup' | 'discipline_review' | 'reminder'
type ScheduleType = 'cron' | 'interval' | 'once'

interface ScheduledTask {
  id: string
  type: TaskType
  name: string
  enabled: boolean
  builtin: boolean
  schedule_type: ScheduleType
  cron_expr: string
  interval_unit: string
  interval_value: number
  run_at: number | null
  timezone: string
  params: Record<string, any>
  next_run: number | null
  next_run_text: string | null
  last_run: number | null
  last_run_text: string | null
  last_status: string
  last_detail: string
  schedule_text: string
}
interface TaskRun {
  id: string
  task_id: string
  task_name: string
  task_type: string
  trigger_kind: string
  status: string
  detail: string
  created_at: string
  completed_at: string | null
}
interface ReminderItem {
  id: string
  title: string
  body: string
  task_name: string
  created_at: string
}
interface OverviewPayload {
  tasks: ScheduledTask[]
  runs: TaskRun[]
  reminders: ReminderItem[]
  status: {
    cron_expr: string
    cron_triggers_count: number
    mode: string
    server_time_beijing: string
    kv_bound: boolean
    kv_heartbeat?: { last_tick_beijing?: string } | null
    kv_free_limits?: { note: string }
  }
}

const message = useMessage()
const dialog = useDialog()

const loading = ref(false)
const saving = ref(false)
const tasks = ref<ScheduledTask[]>([])
const runs = ref<TaskRun[]>([])
const reminders = ref<ReminderItem[]>([])
const statusInfo = ref<OverviewPayload['status'] | null>(null)
const runningIds = reactive(new Set<string>())
const togglingIds = reactive(new Set<string>())

const editorOpen = ref(false)
const editingId = ref<string | null>(null)
const form = reactive({
  type: 'backup' as TaskType,
  name: '',
  enabled: true,
  schedule_type: 'cron' as ScheduleType,
  cron_expr: '0 2 * * *',
  interval_unit: 'hour' as 'minute' | 'hour' | 'day' | 'week',
  interval_value: 1,
  timezone: 'Asia/Shanghai',
  retention: 7,
  run_gc: true,
  date_mode: 'yesterday' as 'yesterday' | 'today',
  skip_existing: true,
  neuron_guard: 6000,
  title: '',
  body: '',
  notify_telegram: false,
  webhook_url: '',
  push_channel_ids: [] as string[]
})

const pushChannels = ref<Array<{ id: string; name: string; enabled: boolean }>>([])
const pushChannelOptions = computed(() =>
  pushChannels.value.filter((c) => c.enabled).map((c) => ({ label: c.name, value: c.id }))
)
async function loadPushChannels() {
  try {
    const data = await api.get<{ channels: Array<{ id: string; name: string; enabled: boolean }> }>('/push/settings')
    pushChannels.value = data.channels || []
  } catch {
    pushChannels.value = []
  }
}

const customCron = ref(false)
const preset = ref<'daily' | 'workday' | 'weekly' | 'monthly'>('daily')
const timeStr = ref('02:00')
const dowList = ref<number[]>([1])
const domDay = ref(1)
const runAtLocal = ref('')

const previewInfo = reactive({ text: '', nextText: '', error: '' })
let previewSeq = 0
let previewTimer: ReturnType<typeof setTimeout> | undefined
let pollTimer: ReturnType<typeof setInterval> | undefined

const weekdays = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 0, label: '周日' }
]

const typeLabels: Record<TaskType, string> = {
  backup: '定时备份',
  discipline_review: 'AI 复盘',
  reminder: '定时提醒'
}

function typeTagType(type: string): 'info' | 'primary' | 'warning' | 'default' {
  if (type === 'backup') return 'info'
  if (type === 'discipline_review') return 'primary'
  if (type === 'reminder') return 'warning'
  return 'default'
}

function statusMeta(status: string): { label: string; type: 'success' | 'error' | 'warning' | 'info' | 'default' } {
  switch (status) {
    case 'completed':
      return { label: '成功', type: 'success' }
    case 'failed':
      return { label: '失败', type: 'error' }
    case 'skipped':
      return { label: '已跳过', type: 'default' }
    case 'running':
      return { label: '运行中', type: 'info' }
    case 'queued':
      return { label: '排队中', type: 'warning' }
    default:
      return { label: '未运行', type: 'default' }
  }
}

function buildCronFromPreset(): string {
  const m = /^(\d{1,2}):(\d{1,2})/.exec(timeStr.value || '')
  const hh = m ? m[1] : timeStr.value || '0'
  const mm = m ? m[2] : '0'
  if (preset.value === 'daily') return `${mm} ${hh} * * *`
  if (preset.value === 'workday') return `${mm} ${hh} * * 1-5`
  if (preset.value === 'monthly') return `${mm} ${hh} ${domDay.value} * *`
  const dows = [...dowList.value].sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b)).join(',')
  return `${mm} ${hh} * * ${dows || '*'}`
}

watch([preset, timeStr, domDay, () => [...dowList.value], customCron], () => {
  if (!customCron.value && editorOpen.value) form.cron_expr = buildCronFromPreset()
})

function applyCronToPreset(cron: string) {
  const s = String(cron || '').trim()
  let m: RegExpExecArray | null
  if ((m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(s))) {
    customCron.value = false
    preset.value = 'daily'
    timeStr.value = `${String(m[2]).padStart(2, '0')}:${String(m[1]).padStart(2, '0')}`
    return
  }
  if ((m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+1-5$/.exec(s))) {
    customCron.value = false
    preset.value = 'workday'
    timeStr.value = `${String(m[2]).padStart(2, '0')}:${String(m[1]).padStart(2, '0')}`
    return
  }
  if ((m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+([\d,]+)$/.exec(s))) {
    customCron.value = false
    preset.value = 'weekly'
    timeStr.value = `${String(m[2]).padStart(2, '0')}:${String(m[1]).padStart(2, '0')}`
    dowList.value = m[3]
      .split(',')
      .map(Number)
      .filter((n) => Number.isFinite(n) && n >= 0 && n <= 7)
      .map((n) => (n === 7 ? 0 : n))
    return
  }
  if ((m = /^(\d{1,2})\s+(\d{1,2})\s+(\d{1,2})\s+\*\s+\*$/.exec(s))) {
    customCron.value = false
    preset.value = 'monthly'
    domDay.value = Number(m[3])
    timeStr.value = `${String(m[2]).padStart(2, '0')}:${String(m[1]).padStart(2, '0')}`
    return
  }
  customCron.value = true
}

function toLocalInputFromEpoch(epochSec: number | null | undefined): string {
  if (!epochSec) return ''
  return new Date(epochSec * 1000 + 8 * 3600_000).toISOString().slice(0, 16)
}

function fromLocalInputToEpoch(value: string): number | undefined {
  if (!value) return undefined
  const s = value.length === 16 ? `${value}:00` : value.slice(0, 19)
  const ms = Date.parse(`${s}+08:00`)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined
}

function toggleDow(d: number) {
  if (dowList.value.includes(d)) {
    if (dowList.value.length > 1) dowList.value = dowList.value.filter((x) => x !== d)
  } else {
    dowList.value = [...dowList.value, d]
  }
}

function defaultTimeForType(type: TaskType): { cron: string; time: string } {
  if (type === 'backup') return { cron: '0 2 * * *', time: '02:00' }
  if (type === 'discipline_review') return { cron: '30 2 * * *', time: '02:30' }
  return { cron: '0 9 * * *', time: '09:00' }
}

function openCreate(type: TaskType) {
  editingId.value = null
  const def = defaultTimeForType(type)
  form.type = type
  form.name = type === 'backup' ? '定时完整备份' : type === 'discipline_review' ? '定时 AI 纪律复盘' : '定时提醒'
  form.enabled = true
  form.schedule_type = 'cron'
  form.cron_expr = def.cron
  form.interval_unit = 'hour'
  form.interval_value = 1
  form.timezone = 'Asia/Shanghai'
  form.retention = 7
  form.run_gc = true
  form.date_mode = 'yesterday'
  form.skip_existing = true
  form.neuron_guard = 6000
  form.title = ''
  form.body = ''
  form.notify_telegram = false
  form.webhook_url = ''
  form.push_channel_ids = []
  void loadPushChannels()
  customCron.value = false
  preset.value = 'daily'
  timeStr.value = def.time
  dowList.value = [1]
  domDay.value = 1
  runAtLocal.value = new Date(Date.now() + 8 * 3600_000 + 2 * 3600_000).toISOString().slice(0, 16)
  editorOpen.value = true
  schedulePreview(50)
}

function openEdit(task: ScheduledTask) {
  editingId.value = task.id
  form.type = task.type
  form.name = task.name
  form.enabled = task.enabled
  form.schedule_type = task.schedule_type
  form.cron_expr = task.cron_expr || '0 2 * * *'
  form.interval_unit = (task.interval_unit || 'hour') as any
  form.interval_value = Number(task.interval_value || 1)
  form.timezone = task.timezone || 'Asia/Shanghai'
  const p = task.params || {}
  form.retention = Number(p.retention || 7)
  form.run_gc = p.run_gc !== false
  form.date_mode = p.date_mode === 'today' ? 'today' : 'yesterday'
  form.skip_existing = p.skip_existing !== false
  form.neuron_guard = Number(p.neuron_guard ?? 6000)
  form.title = String(p.title || '')
  form.body = String(p.body || '')
  form.notify_telegram = Boolean(p.notify_telegram)
  form.webhook_url = String(p.webhook_url || '')
  form.push_channel_ids = Array.isArray(p.push_channel_ids) ? (p.push_channel_ids as unknown[]).map(String) : []
  void loadPushChannels()
  applyCronToPreset(form.cron_expr)
  runAtLocal.value =
    toLocalInputFromEpoch(task.run_at) || new Date(Date.now() + 8 * 3600_000 + 2 * 3600_000).toISOString().slice(0, 16)
  editorOpen.value = true
  schedulePreview(50)
}

const previewKey = computed(() =>
  JSON.stringify([
    form.schedule_type,
    form.cron_expr,
    form.interval_unit,
    form.interval_value,
    form.timezone,
    form.schedule_type === 'once' ? runAtLocal.value : null
  ])
)

watch(previewKey, () => {
  if (editorOpen.value) schedulePreview(300)
})

function schedulePreview(delay: number) {
  if (previewTimer) clearTimeout(previewTimer)
  previewTimer = setTimeout(() => void runPreview(), delay)
}

async function runPreview() {
  const seq = ++previewSeq
  const payload: Record<string, unknown> = {
    schedule_type: form.schedule_type,
    timezone: form.timezone
  }
  if (form.schedule_type === 'cron') payload.cron_expr = form.cron_expr
  if (form.schedule_type === 'interval') {
    payload.interval_unit = form.interval_unit
    payload.interval_value = Number(form.interval_value || 1)
    payload.run_at = Math.floor(Date.now() / 1000)
  }
  if (form.schedule_type === 'once') {
    const epoch = fromLocalInputToEpoch(runAtLocal.value)
    if (!epoch) {
      previewInfo.error = '请选择有效的单次执行日期时间'
      previewInfo.text = ''
      previewInfo.nextText = ''
      return
    }
    payload.run_at = epoch
  }
  try {
    const res = await api.post<{ schedule_text: string; next_runs_text: string[] }>('/scheduler/preview', payload)
    if (seq !== previewSeq) return
    previewInfo.text = res.schedule_text
    previewInfo.nextText = (res.next_runs_text || []).map((s) => s.slice(0, 16)).join('  /  ')
    previewInfo.error = ''
  } catch (e) {
    if (seq !== previewSeq) return
    previewInfo.error = e instanceof Error ? e.message : '时间规则无效'
    previewInfo.text = ''
    previewInfo.nextText = ''
  }
}

function buildPayload(): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  if (form.type === 'backup') {
    params.retention = Number(form.retention || 7)
    params.run_gc = Boolean(form.run_gc)
  } else if (form.type === 'discipline_review') {
    params.date_mode = form.date_mode
    params.skip_existing = Boolean(form.skip_existing)
    params.neuron_guard = Number(form.neuron_guard || 0)
  } else {
    params.title = form.title.trim()
    params.body = form.body
    params.notify_telegram = Boolean(form.notify_telegram)
    params.webhook_url = form.webhook_url.trim()
    params.push_channel_ids = [...form.push_channel_ids]
  }
  const body: Record<string, unknown> = {
    name: form.name.trim(),
    type: form.type,
    enabled: form.enabled,
    schedule_type: form.schedule_type,
    timezone: form.timezone,
    params
  }
  if (form.schedule_type === 'cron') body.cron_expr = form.cron_expr.trim()
  if (form.schedule_type === 'interval') {
    body.interval_unit = form.interval_unit
    body.interval_value = Number(form.interval_value || 1)
  }
  if (form.schedule_type === 'once') {
    const epoch = fromLocalInputToEpoch(runAtLocal.value)
    if (!epoch) throw new Error('请选择有效的单次执行时间')
    body.run_at = epoch
  }
  return body
}

async function saveTask() {
  if (saving.value) return
  saving.value = true
  try {
    const payload = buildPayload()
    if (editingId.value) await api.put(`/scheduler/tasks/${encodeURIComponent(editingId.value)}`, payload)
    else await api.post('/scheduler/tasks', payload)
    message.success(editingId.value ? '定时任务已保存' : '定时任务已创建')
    editorOpen.value = false
    await loadOverview()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    saving.value = false
  }
}

async function toggleTask(task: ScheduledTask, value: boolean) {
  if (togglingIds.has(task.id)) return
  togglingIds.add(task.id)
  try {
    await api.put(`/scheduler/tasks/${encodeURIComponent(task.id)}`, { enabled: value })
    await loadOverview(true)
    message.success(value ? `已启用「${task.name}」` : `已停用「${task.name}」`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '切换失败')
  } finally {
    togglingIds.delete(task.id)
  }
}

async function runNow(task: ScheduledTask) {
  if (runningIds.has(task.id)) return
  runningIds.add(task.id)
  try {
    const res = await api.post<{ run_id: string; status: string }>(
      `/scheduler/tasks/${encodeURIComponent(task.id)}/run`
    )
    if (res.status === 'completed') message.success(`「${task.name}」执行完成`)
    else if (res.status === 'failed') message.warning(`「${task.name}」执行未成功，详见下方运行记录`)
    else if (res.status === 'skipped') message.info(`「${task.name}」已按规则跳过，详见运行记录`)
    else message.info(`「${task.name}」已提交后台执行`)
    await loadOverview(true)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '触发失败')
  } finally {
    runningIds.delete(task.id)
  }
}

function removeTask(task: ScheduledTask) {
  dialog.warning({
    title: '删除定时任务？',
    content: `确定删除「${task.name}」吗？历史运行记录会保留，已生成的备份或复盘不会被删除。`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.del(`/scheduler/tasks/${encodeURIComponent(task.id)}`)
        message.success('已删除定时任务')
        await loadOverview(true)
      } catch (e) {
        message.error(e instanceof Error ? e.message : '删除失败')
      }
    }
  })
}

async function loadOverview(silent = false) {
  if (!silent) loading.value = true
  try {
    const data = await api.get<OverviewPayload>('/scheduler/overview')
    tasks.value = data.tasks || []
    runs.value = data.runs || []
    reminders.value = data.reminders || []
    statusInfo.value = data.status
  } catch (e) {
    if (!silent) message.error(e instanceof Error ? e.message : '加载定时任务失败')
  } finally {
    loading.value = false
  }
}

const hasActiveRuns = computed(
  () =>
    runs.value.some((r) => r.status === 'queued' || r.status === 'running') ||
    tasks.value.some((t) => t.last_status === 'queued' || t.last_status === 'running')
)

watch(hasActiveRuns, (active) => {
  if (active && !pollTimer) {
    pollTimer = setInterval(() => void loadOverview(true), 3_000)
  } else if (!active && pollTimer) {
    clearInterval(pollTimer)
    pollTimer = undefined
  }
})

onMounted(() => void loadOverview())
onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
  if (previewTimer) clearTimeout(previewTimer)
})
</script>

<template>
  <div class="scheduler-panel settings-stack">
    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>统一调度器（借鉴单 Cron 多任务模式）</h3>
          <p>
            只使用账户已有的 1 个 Cron 触发器（每分钟心跳一次），按各任务自己的时间规则派发；备份与 AI 复盘交给 Workflow
            后台执行，刷新网页也不中断。
          </p>
        </div>
        <n-button size="small" secondary :loading="loading" @click="loadOverview()">刷新</n-button>
      </header>

      <div class="sched-status-grid">
        <div class="sched-status-item">
          <span>Cloudflare Cron</span>
          <strong>{{ statusInfo?.cron_expr || '* * * * *' }}（仅 1 个触发器）</strong>
          <small>每分钟检查一次到期任务；剩余免费 Cron 名额不增加占用</small>
        </div>
        <div class="sched-status-item">
          <span>KV 缓存状态</span>
          <strong>
            <n-tag size="tiny" :type="statusInfo?.kv_bound ? 'success' : 'default'" :bordered="false">
              {{ statusInfo?.kv_bound ? 'KV 已连接' : 'KV 未绑定' }}
            </n-tag>
            <em v-if="statusInfo?.kv_heartbeat?.last_tick_beijing" class="kv-heartbeat-text">
              心跳采样：{{ statusInfo.kv_heartbeat.last_tick_beijing }}
            </em>
          </strong>
          <small>{{ statusInfo?.kv_free_limits?.note || 'KV 用于模型列表缓存与心跳采样，写入远低于免费上限' }}</small>
        </div>
        <div class="sched-status-item">
          <span>服务器北京时间</span>
          <strong>{{ statusInfo?.server_time_beijing || '—' }}</strong>
          <small>所有时间规则默认按所选时区精确计算（默认可选北京时间）</small>
        </div>
      </div>

      <div class="quick-add-row">
        <n-button size="small" type="primary" class="add-backup-btn" @click="openCreate('backup')">+ 定时备份</n-button>
        <n-button size="small" type="primary" secondary class="add-ai-btn" @click="openCreate('discipline_review')">
          + 定时 AI 复盘
        </n-button>
        <n-button size="small" secondary class="add-reminder-btn" @click="openCreate('reminder')">+ 定时提醒</n-button>
      </div>
    </section>

    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>定时任务列表（{{ tasks.length }}）</h3>
          <p>默认保留每天北京时间 02:00 的完整备份与对象回收；时间与规则都可以点「编辑」自定义。</p>
        </div>
      </header>

      <n-spin :show="loading">
        <div v-if="!tasks.length && !loading" class="empty-box compact">
          <strong>还没有定时任务</strong>
          <p>点击上方「+ 定时备份 / AI 复盘 / 定时提醒」添加第一条任务。</p>
        </div>
        <div class="sched-task-list">
          <article
            v-for="task in tasks"
            :key="task.id"
            class="sched-task-card"
            :class="{ 'is-disabled': !task.enabled }"
            :data-task-id="task.id"
          >
            <div class="sched-task-main">
              <div class="sched-task-title-row">
                <n-tag size="small" :type="typeTagType(task.type)" :bordered="false" round>{{
                  typeLabels[task.type]
                }}</n-tag>
                <n-tag v-if="task.builtin" size="tiny" :bordered="false">内置</n-tag>
                <strong>{{ task.name }}</strong>
                <n-tag size="small" :type="statusMeta(task.last_status).type" :bordered="false" round>
                  {{ statusMeta(task.last_status).label }}
                </n-tag>
              </div>
              <div class="sched-task-sched">{{ task.schedule_text }}</div>
              <div class="sched-task-meta">
                <span>下次运行：{{ task.enabled ? (task.next_run_text || '—') + '（北京时间）' : '已停用' }}</span>
                <span v-if="task.last_detail" :title="task.last_detail">最近结果：{{ task.last_detail }}</span>
              </div>
            </div>
            <div class="sched-task-actions">
              <n-switch
                size="small"
                :value="task.enabled"
                :loading="togglingIds.has(task.id)"
                :aria-label="`启用任务 ${task.name}`"
                class="task-enable-switch"
                @update:value="(v: boolean) => toggleTask(task, v)"
              />
              <n-button
                size="tiny"
                type="primary"
                secondary
                class="run-now-btn"
                :loading="runningIds.has(task.id)"
                @click="runNow(task)"
              >
                立即运行
              </n-button>
              <n-button size="tiny" secondary class="edit-task-btn" @click="openEdit(task)">编辑</n-button>
              <n-button size="tiny" quaternary type="error" class="delete-task-btn" @click="removeTask(task)"
                >删除</n-button
              >
            </div>
          </article>
        </div>
      </n-spin>
    </section>

    <div class="sched-lower-grid">
      <section class="settings-card panel sched-reminders-card">
        <header class="settings-card-head">
          <div>
            <h3>最近站内提醒</h3>
            <p>勾选了 Telegram 或 Webhook 的提醒也会同时向外推送</p>
          </div>
        </header>
        <div v-if="!reminders.length" class="empty-box compact"><strong>暂无提醒消息</strong></div>
        <ul v-else class="reminder-list">
          <li v-for="item in reminders.slice(0, 10)" :key="item.id">
            <div class="reminder-head">
              <strong>{{ item.title }}</strong>
              <small>{{ item.created_at }}</small>
            </div>
            <p v-if="item.body">{{ item.body }}</p>
            <small class="reminder-src">来自：{{ item.task_name }}</small>
          </li>
        </ul>
      </section>

      <section class="settings-card panel sched-runs-card">
        <header class="settings-card-head">
          <div>
            <h3>运行记录</h3>
            <p>最近 20 条触发记录（含手动与自动）</p>
          </div>
          <n-button size="tiny" secondary @click="loadOverview(true)">刷新记录</n-button>
        </header>
        <div v-if="!runs.length" class="empty-box compact"><strong>暂无运行记录</strong></div>
        <ul v-else class="run-list">
          <li v-for="r in runs.slice(0, 20)" :key="r.id">
            <div class="run-head">
              <n-tag size="tiny" :type="statusMeta(r.status).type" :bordered="false" round>{{
                statusMeta(r.status).label
              }}</n-tag>
              <strong>{{ r.task_name }}</strong>
              <small>{{ r.trigger_kind === 'manual' ? '手动' : '定时' }} · {{ r.created_at }}</small>
            </div>
            <p v-if="r.detail" :title="r.detail">{{ r.detail }}</p>
          </li>
        </ul>
      </section>
    </div>

    <n-modal
      v-model:show="editorOpen"
      preset="card"
      :title="editingId ? '编辑定时任务' : '新建定时任务'"
      class="sched-editor-modal"
      style="width: min(680px, calc(100vw - 24px))"
    >
      <n-form label-placement="top" @submit.prevent>
        <div class="editor-fields">
          <div class="two-col">
            <n-form-item label="任务类型">
              <n-select
                :value="form.type"
                :disabled="Boolean(editingId)"
                :options="[
                  { label: '定时备份（完整备份到 R2）', value: 'backup' },
                  { label: '定时 AI 纪律复盘', value: 'discipline_review' },
                  { label: '定时提醒（站内/Telegram/Webhook）', value: 'reminder' }
                ]"
                class="type-select"
                @update:value="
                  (v: TaskType) => {
                    form.type = v
                  }
                "
              />
            </n-form-item>
            <n-form-item label="任务名称">
              <n-input v-model:value="form.name" placeholder="例如：每天凌晨备份" maxlength="60" />
            </n-form-item>
          </div>

          <n-form-item label="时间模式">
            <n-radio-group v-model:value="form.schedule_type" class="schedule-type-group">
              <n-radio-button value="cron">定时重复</n-radio-button>
              <n-radio-button value="interval">间隔重复</n-radio-button>
              <n-radio-button value="once">单次执行</n-radio-button>
            </n-radio-group>
          </n-form-item>

          <template v-if="form.schedule_type === 'cron'">
            <div v-if="!customCron" class="visual-cron-box">
              <div class="two-col">
                <n-form-item label="重复频率">
                  <n-select
                    v-model:value="preset"
                    :options="[
                      { label: '每天', value: 'daily' },
                      { label: '工作日（周一至周五）', value: 'workday' },
                      { label: '每周（选星期几）', value: 'weekly' },
                      { label: '每月（选几号）', value: 'monthly' }
                    ]"
                  />
                </n-form-item>
                <n-form-item label="执行时间">
                  <input v-model="timeStr" type="time" class="native-input sched-time-input" aria-label="执行时间" />
                </n-form-item>
              </div>
              <div v-if="preset === 'weekly'" class="dow-chips">
                <button
                  v-for="d in weekdays"
                  :key="d.value"
                  type="button"
                  :class="{ active: dowList.includes(d.value) }"
                  :data-dow="d.value"
                  @click="toggleDow(d.value)"
                >
                  {{ d.label }}
                </button>
              </div>
              <n-form-item v-if="preset === 'monthly'" label="每月几号（1–31）">
                <n-input-number v-model:value="domDay" :min="1" :max="31" />
              </n-form-item>
            </div>
            <n-form-item v-else label="自定义 5 段 Cron 表达式（分 时 日 月 周）">
              <n-input v-model:value="form.cron_expr" placeholder="例如 30 2 * * *" class="cron-expr-input" />
            </n-form-item>
            <label class="switch-line-label">
              <n-switch v-model:value="customCron" size="small" />
              <span>手动输入 Cron 表达式（高级模式）</span>
            </label>
          </template>

          <div v-if="form.schedule_type === 'interval'" class="two-col">
            <n-form-item label="每隔多少">
              <n-input-number
                v-model:value="form.interval_value"
                :min="1"
                :max="
                  form.interval_unit === 'minute'
                    ? 10080
                    : form.interval_unit === 'hour'
                      ? 720
                      : form.interval_unit === 'day'
                        ? 365
                        : 52
                "
                class="interval-value-input"
              />
            </n-form-item>
            <n-form-item label="单位">
              <n-select
                v-model:value="form.interval_unit"
                :options="[
                  { label: '分钟', value: 'minute' },
                  { label: '小时', value: 'hour' },
                  { label: '天', value: 'day' },
                  { label: '周', value: 'week' }
                ]"
              />
            </n-form-item>
          </div>
          <p v-if="form.schedule_type === 'interval'" class="interval-hint">
            按固定间隔执行（从保存或启用时刻起算间隔）。
          </p>

          <n-form-item v-if="form.schedule_type === 'once'" label="单次执行时间（按北京时间 UTC+8）">
            <input
              v-model="runAtLocal"
              type="datetime-local"
              class="native-input run-at-input"
              aria-label="单次执行时间"
            />
          </n-form-item>

          <div class="two-col">
            <n-form-item label="时区（定时重复 / Cron 生效）">
              <n-select
                v-model:value="form.timezone"
                filterable
                tag
                :options="[
                  { label: 'Asia/Shanghai（北京时间）', value: 'Asia/Shanghai' },
                  { label: 'Asia/Tokyo（东京）', value: 'Asia/Tokyo' },
                  { label: 'Asia/Singapore（新加坡）', value: 'Asia/Singapore' },
                  { label: 'UTC', value: 'UTC' },
                  { label: 'America/New_York（纽约）', value: 'America/New_York' },
                  { label: 'Europe/London（伦敦）', value: 'Europe/London' }
                ]"
              />
            </n-form-item>
            <n-form-item label="保存后立即启用">
              <n-switch v-model:value="form.enabled" size="small" />
            </n-form-item>
          </div>

          <n-alert :type="previewInfo.error ? 'error' : 'info'" :bordered="false" class="sched-preview-box">
            <template v-if="!previewInfo.error">
              <strong>{{ previewInfo.text || '计算中…' }}</strong>
              <div v-if="previewInfo.nextText" class="preview-next-line">
                接下来 3 次：{{ previewInfo.nextText }}（北京时间）
              </div>
            </template>
            <template v-else>{{ previewInfo.error }}</template>
          </n-alert>

          <!-- 类型专属参数 -->
          <template v-if="form.type === 'backup'">
            <div class="two-col">
              <n-form-item label="保留最近多少份完整备份（1–30）">
                <n-input-number v-model:value="form.retention" :min="1" :max="30" />
              </n-form-item>
              <n-form-item label="备份后顺带清理未引用对象">
                <n-switch v-model:value="form.run_gc" size="small" />
              </n-form-item>
            </div>
          </template>

          <template v-else-if="form.type === 'discipline_review'">
            <div class="two-col">
              <n-form-item label="复盘哪一天的交易">
                <n-radio-group v-model:value="form.date_mode" size="small">
                  <n-radio-button value="yesterday">昨日（推荐凌晨跑）</n-radio-button>
                  <n-radio-button value="today">当日</n-radio-button>
                </n-radio-group>
              </n-form-item>
              <n-form-item label="当日 CF Neurons 保护阈值（0=不限）">
                <n-input-number v-model:value="form.neuron_guard" :min="0" :max="100000" :step="500" />
              </n-form-item>
            </div>
            <div class="switch-line-label">
              <n-switch v-model:value="form.skip_existing" size="small" />
              <span>已有 AI 复盘则跳过不覆盖（规则兜底/单笔占位会自动补做正式复盘）</span>
            </div>
          </template>

          <template v-else>
            <n-form-item label="提醒标题">
              <n-input v-model:value="form.title" placeholder="留空则使用任务名称" maxlength="100" />
            </n-form-item>
            <n-form-item label="提醒正文（支持 {{date}}、{{time}}、{{datetime}} 变量）">
              <n-input
                v-model:value="form.body"
                type="textarea"
                :rows="3"
                placeholder="例如：休息一下眼睛，复盘当前持仓是否符合计划。"
                maxlength="1000"
              />
            </n-form-item>
            <div class="switch-line-label">
              <n-switch v-model:value="form.notify_telegram" size="small" />
              <span>同时推送到 Telegram（需在「图片存储」中已配置 Bot Token 与 Chat ID）</span>
            </div>
            <n-form-item label="自定义 Webhook 地址（可选，http/https POST JSON）">
              <n-input v-model:value="form.webhook_url" placeholder="https://example.com/webhook（留空不推送）" />
            </n-form-item>
            <n-form-item label="推送到消息推送渠道（支持自定义请求头与 Body 模板）">
              <div class="w-full">
                <n-select
                  v-model:value="form.push_channel_ids"
                  multiple
                  clearable
                  class="reminder-push-channels-select"
                  :options="pushChannelOptions"
                  placeholder="不选则推给「消息推送」中订阅了定时提醒的启用渠道"
                />
                <small class="field-hint"
                  >未选择时按订阅规则自动分发；需要多平台模板请到
                  <router-link class="push-inline-link" to="/settings/push">设置 → 消息推送</router-link> 配置。
                </small>
              </div>
            </n-form-item>
          </template>
        </div>
      </n-form>

      <template #footer>
        <div class="editor-footer">
          <n-button @click="editorOpen = false">取消</n-button>
          <n-button type="primary" class="save-task-btn" :loading="saving" @click="saveTask">保存任务</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.sched-status-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
.sched-status-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 11px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
  min-width: 0;
}
.sched-status-item > span {
  font-size: 11.5px;
  color: var(--muted);
}
.sched-status-item > strong {
  font-size: 13px;
  color: var(--text-strong);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.sched-status-item > small {
  font-size: 11px;
  color: var(--muted);
  line-height: 1.45;
}
.kv-heartbeat-text {
  font-style: normal;
  font-weight: 500;
  font-size: 11.5px;
  color: var(--text-2);
}
.quick-add-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.sched-task-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sched-task-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
}
.sched-task-card.is-disabled {
  opacity: 0.72;
}
.sched-task-main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.sched-task-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.sched-task-title-row > strong {
  font-size: 14px;
  color: var(--text-strong);
}
.sched-task-sched {
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
}
.sched-task-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11.5px;
  color: var(--muted);
}
.sched-task-meta span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.sched-task-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  flex-shrink: 0;
}
.sched-lower-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  align-items: start;
}
.reminder-list,
.run-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 460px;
  overflow-y: auto;
}
.reminder-list li,
.run-list li {
  padding: 10px 11px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}
.reminder-head,
.run-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.reminder-head strong,
.run-head strong {
  font-size: 12.5px;
  color: var(--text-strong);
}
.reminder-head small,
.run-head small {
  margin-left: auto;
  font-size: 11px;
  color: var(--muted);
}
.reminder-list p,
.run-list p {
  margin: 5px 0 3px;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.5;
  word-break: break-word;
}
.reminder-src {
  font-size: 10.5px;
  color: var(--muted);
}
.editor-fields {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.two-col {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.native-input {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text-strong);
  font-size: 14px;
  box-sizing: border-box;
}
.dow-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: -4px 0 12px;
}
.dow-chips button {
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.dow-chips button.active {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.switch-line-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-2);
  margin-bottom: 14px;
  flex-wrap: wrap;
}
.sched-preview-box {
  margin-bottom: 14px;
}
.preview-next-line {
  margin-top: 4px;
  font-size: 12px;
}
.interval-hint {
  margin: -8px 0 12px;
  font-size: 11.5px;
  color: var(--muted);
}
.editor-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
@media (max-width: 900px) {
  .sched-status-grid,
  .sched-lower-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 640px) {
  .sched-task-card {
    flex-direction: column;
    align-items: flex-start;
  }
  .sched-task-actions {
    justify-content: flex-start;
    width: 100%;
  }
  .two-col {
    grid-template-columns: 1fr;
    gap: 0;
  }
}
</style>
