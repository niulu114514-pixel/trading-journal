<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useDialog, useMessage } from 'naive-ui'
import { ApiError, api, uploadBytes } from '../services/api'

const message = useMessage()
const dialog = useDialog()

interface BackupEntry {
  id: string
  label: string
  status: 'running' | 'completed' | 'failed'
  table_count: number
  row_count: number
  object_count: number
  reused_object_count: number
  total_size: number
  error?: string
  verified_at?: string
  created_at: string
  completed_at?: string
}

const backups = ref<BackupEntry[]>([])
const backupName = ref('')
const backupBusy = ref(false)
let backupPoll: number | undefined
// 导出到本地：后台打包成 ZIP，轮询进度，完成后自动下载；24 小时内可重复下载同一份导出包。
interface ExportResult {
  download_url: string
  filename: string
  size: number
  entries: number
  expires_at: string
}
interface ExportJob {
  jobId: string
  status: 'queued' | 'running' | 'complete' | 'failed' | 'expired'
  done?: number
  total?: number
  result?: ExportResult
  error?: string
}
const exportJobs = reactive<Record<string, ExportJob>>({})
const exportTimers = new Set<number>()
const maintenancePolls = new Set<number>()
// 导入本地备份：ZIP 按 8 MB 分块上传，再轮询后台导入进度。
// 导入只把导出包还原成备份列表里的一份备份，不改动当前数据；要覆盖数据仍需点「恢复」。
const importFileInput = ref<HTMLInputElement | null>(null)
const importState = reactive({
  active: false,
  failed: false,
  processing: false,
  jobId: '',
  filename: '',
  size: 0,
  sent: 0,
  detail: ''
})
const importPercent = computed(() =>
  importState.size ? Math.min(100, Math.floor((importState.sent / importState.size) * 100)) : 0
)
let importAbort: AbortController | undefined
let importPoll: number | undefined
const IMPORT_POLL_INTERVAL = 1500
const IMPORT_TIMEOUT_MS = 30 * 60 * 1000
const IMPORT_MAX_ATTEMPTS = 3
const IMPORT_STAGE_TEXT: Record<string, string> = {
  scan: '正在检查压缩包',
  tables: '正在导入数据表',
  objects: '正在导入图片文件',
  verify: '正在复核完整性'
}
function readableSize(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1048576).toFixed(1)} MB`
}
function monitorMaintenance(jobId: string, onComplete: (job: any) => void) {
  const timer = window.setInterval(async () => {
    try {
      const job = await api.get<any>(`/maintenance-jobs/${jobId}`)
      if (job.status === 'completed') {
        clearInterval(timer)
        maintenancePolls.delete(timer)
        onComplete(job)
      } else if (job.status === 'failed') {
        clearInterval(timer)
        maintenancePolls.delete(timer)
        message.error(job.error || '后台任务失败')
      }
    } catch {
      clearInterval(timer)
      maintenancePolls.delete(timer)
    }
  }, 2500)
  maintenancePolls.add(timer)
}
async function refreshBackups() {
  backups.value = await api.get<BackupEntry[]>('/backups')
}
async function createBackup() {
  backupBusy.value = true
  try {
    await api.post<any>('/backups', { label: backupName.value })
    backupName.value = ''
    message.success('备份任务已进入后台，可离开此页面')
    await refreshBackups()
  } finally {
    backupBusy.value = false
  }
}
async function cleanBackupStorage() {
  backupBusy.value = true
  try {
    const result = await api.post<any>('/backups/gc', {})
    message.info('备份对象清理已进入后台，可安全离开页面')
    if (result.job_id)
      monitorMaintenance(result.job_id, (job) => {
        const summary = job.result || {}
        message.success(`清理完成：扫描 ${summary.scanned || 0} 个对象，删除 ${summary.deleted || 0} 个未引用对象`)
      })
  } finally {
    backupBusy.value = false
  }
}
async function verifyBackup(item: BackupEntry) {
  backupBusy.value = true
  try {
    const result = await api.post<any>(`/backups/${item.id}/verify`, {})
    message.info('备份校验已进入后台，可安全离开页面')
    if (result.job_id)
      monitorMaintenance(result.job_id, (job) => {
        const summary = job.result || {}
        message.success(`校验通过：${summary.row_count || 0} 条记录、${summary.object_count || 0} 个文件`)
        void refreshBackups()
      })
  } finally {
    backupBusy.value = false
  }
}
function restoreBackup(item: BackupEntry) {
  dialog.warning({
    title: '恢复完整备份',
    content: `将用“${item.label}”覆盖当前数据库和全部图片。系统会先创建安全备份，并在 Cloudflare Workflow 中分阶段恢复；任务启动后当前会话会失效。`,
    positiveText: '启动恢复',
    negativeText: '取消',
    async onPositiveClick() {
      backupBusy.value = true
      try {
        await api.post(`/backups/${item.id}/restore`, { confirm: 'RESTORE' })
        message.success('恢复任务已进入后台，请稍后重新登录查看结果')
        window.setTimeout(() => window.location.assign('/login'), 1200)
      } catch (error) {
        message.error(error instanceof Error ? error.message : '备份恢复失败')
      } finally {
        backupBusy.value = false
      }
    }
  })
}
function removeBackup(item: BackupEntry) {
  dialog.warning({
    title: '删除备份',
    content: `确定永久删除“${item.label}”及其中的全部图片副本吗？`,
    positiveText: '永久删除',
    negativeText: '取消',
    async onPositiveClick() {
      try {
        await api.del(`/backups/${item.id}`)
        message.success('备份已删除')
        await refreshBackups()
      } catch (error) {
        message.error(error instanceof Error ? error.message : '备份删除失败')
      }
    }
  })
}
function backupStatus(item: BackupEntry) {
  return item.status === 'completed' ? '可恢复' : item.status === 'running' ? '备份中' : '失败'
}
function stopExportTimer(timer: number) {
  clearInterval(timer)
  exportTimers.delete(timer)
}
function exportBusy(item: BackupEntry) {
  const job = exportJobs[item.id]
  return !!job && (job.status === 'queued' || job.status === 'running')
}
function exportLabel(item: BackupEntry) {
  const job = exportJobs[item.id]
  if (!job || job.status === 'failed' || job.status === 'expired') return '导出到本地'
  if (job.status === 'queued') return '排队中…'
  if (job.status === 'running') return `打包中 ${job.done ?? 0}/${job.total ?? '?'}`
  return '下载到本地'
}
function exportTitle(item: BackupEntry) {
  const job = exportJobs[item.id]
  if (job?.status === 'complete' && job.result) {
    const until = new Date(job.result.expires_at).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
    return `${job.result.filename} · ${readableSize(job.result.size)} · ${until} 前可重复下载`
  }
  return '把这份备份（数据库 + 全部图片）打包成 ZIP，保存到本机'
}
function saveExportFile(result: ExportResult) {
  // 同源地址会带上会话 Cookie；服务端返回 attachment，浏览器直接存入「下载」。
  const link = document.createElement('a')
  link.href = result.download_url
  link.download = result.filename
  document.body.appendChild(link)
  link.click()
  link.remove()
}
async function exportBackup(item: BackupEntry) {
  const existing = exportJobs[item.id]
  if (existing?.status === 'complete' && existing.result) return saveExportFile(existing.result)
  try {
    const started = await api.post<{ job_id: string }>(`/backups/${item.id}/export`, {})
    const jobId = started.job_id
    exportJobs[item.id] = { jobId, status: 'queued' }
    message.info('已开始在后台打包，完成后会自动下载')
    const startedAt = Date.now()
    const timer = window.setInterval(async () => {
      try {
        const job = await api.get<any>(`/backups/${item.id}/export?job=${jobId}`)
        if (exportJobs[item.id]?.jobId !== jobId) return stopExportTimer(timer)
        if (job.status === 'queued' || job.status === 'running') {
          if (Date.now() - startedAt > 10 * 60 * 1000) {
            stopExportTimer(timer)
            exportJobs[item.id] = {
              jobId,
              status: 'failed',
              error: '导出超时，请重试'
            }
            return message.error('导出超时，请重试')
          }
          exportJobs[item.id] = {
            jobId,
            status: job.status,
            done: job.progress?.done,
            total: job.progress?.total
          }
          return
        }
        stopExportTimer(timer)
        exportJobs[item.id] = {
          jobId,
          status: job.status,
          result: job.result,
          error: job.error
        }
        if (job.status === 'complete' && job.result) {
          saveExportFile(job.result)
          message.success(`已导出 ${job.result.entries} 个文件（${readableSize(job.result.size)}）`)
        } else if (job.status === 'expired') {
          message.error('导出包已过期，请重新导出')
        } else {
          message.error(job.error || '导出失败，请重试', { duration: 6000 })
        }
      } catch (error) {
        stopExportTimer(timer)
        exportJobs[item.id] = {
          jobId,
          status: 'failed',
          error: error instanceof Error ? error.message : '导出失败，请重试'
        }
        message.error(error instanceof Error ? error.message : '导出失败')
      }
    }, 1500)
    exportTimers.add(timer)
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法启动导出任务')
  }
}
function pickImportFile() {
  if (!importState.active) importFileInput.value?.click()
}
function onImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  // 清空选择，下次选同一个文件也会触发 change。
  input.value = ''
  if (file) void importBackup(file)
}
function stopImportPoll() {
  window.clearInterval(importPoll)
  importPoll = undefined
}
function failImport(text: string) {
  stopImportPoll()
  importState.failed = true
  importState.detail = text
  message.error(text, { duration: 8000 })
}
function cancelImport() {
  importAbort?.abort()
  stopImportPoll()
  // 上传到一半或还在处理：让服务器删掉这次上传的数据。
  if (!importState.failed && importState.jobId) void api.del(`/backups/import/${importState.jobId}`).catch(() => {})
  importState.active = false
}
async function sendImportPart(jobId: string, index: number, offset: number, blob: Blob, signal: AbortSignal) {
  for (let attempt = 1; ; attempt++) {
    try {
      await uploadBytes(
        `/backups/import/${jobId}/parts/${index}`,
        blob,
        (sent) => {
          importState.sent = offset + sent
        },
        signal
      )
      return
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0
      // 文件或请求本身有问题（4xx）重试也没用；网络抖动和服务端错误重试。
      if (signal.aborted || attempt >= IMPORT_MAX_ATTEMPTS || (status >= 400 && status < 500)) throw error
      await new Promise((resolve) => window.setTimeout(resolve, 1200 * attempt))
    }
  }
}
async function importBackup(file: File) {
  Object.assign(importState, {
    active: true,
    failed: false,
    processing: false,
    jobId: '',
    filename: file.name,
    size: file.size,
    sent: 0,
    detail: ''
  })
  importAbort = new AbortController()
  const { signal } = importAbort
  try {
    const started = await api.post<{
      job_id: string
      part_bytes: number
      parts: number
    }>('/backups/import', { filename: file.name, size: file.size })
    if (signal.aborted) return
    importState.jobId = started.job_id
    for (let index = 0; index < started.parts; index++) {
      if (signal.aborted) return
      const offset = index * started.part_bytes
      await sendImportPart(
        started.job_id,
        index,
        offset,
        file.slice(offset, Math.min(offset + started.part_bytes, file.size)),
        signal
      )
    }
    importState.sent = file.size
    importState.processing = true
    importState.detail = '上传完成，等待服务器处理…'
    await api.post(`/backups/import/${started.job_id}`, {})
    monitorImport(started.job_id, signal)
  } catch (error) {
    if (signal.aborted) return
    failImport(error instanceof Error ? error.message : '导入失败，请重试')
  }
}
function monitorImport(jobId: string, signal: AbortSignal) {
  const startedAt = Date.now()
  stopImportPoll()
  importPoll = window.setInterval(async () => {
    if (signal.aborted) return stopImportPoll()
    try {
      const job = await api.get<any>(`/backups/import/${jobId}`)
      if (job.status === 'complete' && job.result) {
        stopImportPoll()
        importState.active = false
        message.success(
          `已导入 ${job.result.row_count} 条记录、${job.result.object_count} 个文件，已在备份列表最上方；需要时点「恢复」`,
          { duration: 8000 }
        )
        void refreshBackups()
      } else if (job.status === 'failed') {
        failImport(job.error || '导入失败，请重试')
      } else if (Date.now() - startedAt > IMPORT_TIMEOUT_MS) {
        failImport('导入超时，请重试')
      } else {
        const progress = job.progress
        importState.detail =
          job.status === 'running' && progress
            ? `${IMPORT_STAGE_TEXT[progress.stage] || '正在处理'}${
                progress.total ? ` ${Math.min(progress.done, progress.total)}/${progress.total}` : '…'
              }`
            : '排队中…'
      }
    } catch (error) {
      failImport(error instanceof Error ? error.message : '查询导入进度失败')
    }
  }, IMPORT_POLL_INTERVAL)
}
onMounted(() => {
  void refreshBackups()
  backupPoll = window.setInterval(() => {
    if (backups.value.some((item) => item.status === 'running')) void refreshBackups()
  }, 3000)
})
onBeforeUnmount(() => {
  clearInterval(backupPoll)
  importAbort?.abort()
  stopImportPoll()
  maintenancePolls.forEach((timer) => clearInterval(timer))
  exportTimers.forEach((timer) => clearInterval(timer))
})
</script>

<template>
  <div class="settings-stack backup-settings">
    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>创建完整备份</h3>
          <p>后台执行，可安全离开页面 · 每日 02:00 自动备份 · 默认保留最近 7 份</p>
        </div>
      </header>
      <div class="form-body backup-create-body">
        <label class="field">
          <span>备份名称（可选）</span>
          <n-input v-model:value="backupName" maxlength="80" placeholder="例如：周末调整参数前" />
        </label>
        <div class="backup-actions-grid">
          <n-button type="primary" :loading="backupBusy" @click="createBackup">立即完整备份</n-button>
          <n-button :disabled="importState.active" @click="pickImportFile">导入本地备份</n-button>
          <n-button :loading="backupBusy" @click="cleanBackupStorage">清理未引用对象</n-button>
        </div>
        <input ref="importFileInput" type="file" accept=".zip,application/zip" hidden @change="onImportFile" />
        <div v-if="importState.active" class="import-panel" :class="{ failed: importState.failed }">
          <div class="import-head">
            <strong :title="importState.filename">{{ importState.filename }}</strong>
            <span>{{ readableSize(importState.size) }}</span>
            <button type="button" @click="cancelImport">{{ importState.failed ? '关闭' : '取消' }}</button>
          </div>
          <div class="import-bar" :class="{ indeterminate: importState.processing && !importState.failed }">
            <i :style="{ width: `${importPercent}%` }"></i>
          </div>
          <small>{{
            importState.detail || (importState.processing ? '' : `正在上传 ${readableSize(importState.sent)}`)
          }}</small>
        </div>
        <details class="backup-help">
          <summary>备份与恢复说明</summary>
          <p>
            敏感配置使用 AES-GCM 加密；未变化图片按内容指纹复用。Telegram
            图床的图片会在备份时下载并一并保存，恢复后统一存回 R2。恢复前会先校验清单和全部对象。导出包 24
            小时后自动清理；导入的本地 ZIP（不超过 4 GB）会还原成一份新备份，不会改动当前数据。
          </p>
        </details>
      </div>
    </section>

    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>备份记录</h3>
          <p>共 {{ backups.length }} 份备份</p>
        </div>
      </header>
      <div class="backup-list">
        <article v-for="item in backups" :key="item.id">
          <div class="backup-info">
            <div class="backup-title-row">
              <strong>{{ item.label }}</strong>
              <n-tag
                :type="item.status === 'completed' ? 'success' : item.status === 'running' ? 'warning' : 'error'"
                size="small"
                round
                >{{ backupStatus(item) }}</n-tag
              >
            </div>
            <span
              >{{ item.created_at }} · {{ item.row_count }} 条记录 · {{ item.object_count }} 个文件<span
                v-if="item.reused_object_count"
                >（复用 {{ item.reused_object_count }}）</span
              >
              · {{ readableSize(item.total_size) }}</span
            >
            <small v-if="item.verified_at">完整性已校验 · {{ item.verified_at }}</small>
            <small v-if="item.error" class="backup-error">{{ item.error }}</small>
          </div>
          <div class="backup-actions">
            <n-button
              size="small"
              type="primary"
              :loading="exportBusy(item)"
              :disabled="item.status !== 'completed'"
              :title="exportTitle(item)"
              @click="exportBackup(item)"
              >{{ exportLabel(item) }}</n-button
            >
            <n-button size="small" :disabled="item.status !== 'completed' || backupBusy" @click="restoreBackup(item)"
              >恢复</n-button
            >
            <n-button size="small" :disabled="item.status !== 'completed' || backupBusy" @click="verifyBackup(item)"
              >校验</n-button
            >
            <n-button size="small" type="error" ghost :disabled="item.status === 'running'" @click="removeBackup(item)"
              >删除</n-button
            >
          </div>
        </article>
        <div v-if="!backups.length" class="empty-box compact">
          <strong>还没有完整备份</strong>
          <p>建议在批量修改交易前创建一份</p>
        </div>
      </div>
    </section>
  </div>
</template>
