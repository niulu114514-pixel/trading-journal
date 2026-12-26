<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useDialog, useMessage } from 'naive-ui'
import { ApiError, api, uploadBytes } from '../services/api'
import { useJobsStore } from '../stores/jobs'

const message = useMessage()
const dialog = useDialog()
const jobs = useJobsStore()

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
interface ExportResult {
  download_url: string
  filename: string
  size: number
  entries: number
  expires_at: string
}

const backups = ref<BackupEntry[]>([])
const backupName = ref('')
const backupBusy = ref(false)
let backupPoll: number | undefined

// 导入本地备份：ZIP 分块上传阶段由 store 跟踪进度并开启 beforeunload 防误刷新；
// 上传完成后转入 Workflow 后台处理，由全局任务中心持续轮询并持久化到 localStorage，刷新自动恢复。
const importFileInput = ref<HTMLInputElement | null>(null)
const importBytesUploading = ref(false)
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
let importAbort: AbortController | undefined
const IMPORT_MAX_ATTEMPTS = 3

const currentImportTask = computed(() => (importState.jobId ? jobs.getImportTask(importState.jobId) : undefined))
const importPercent = computed(() => {
  if (importState.processing && currentImportTask.value) {
    return currentImportTask.value.percent ?? 12
  }
  return importState.size ? Math.min(100, Math.floor((importState.sent / importState.size) * 100)) : 0
})

function readableSize(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1048576).toFixed(1)} MB`
}

async function refreshBackups() {
  backups.value = await api.get<BackupEntry[]>('/backups')
}

async function createBackup() {
  backupBusy.value = true
  try {
    await api.post<any>('/backups', { label: backupName.value })
    backupName.value = ''
    message.success('备份任务已进入后台，可离开或刷新页面')
    await refreshBackups()
  } finally {
    backupBusy.value = false
  }
}
async function cleanBackupStorage() {
  backupBusy.value = true
  try {
    await api.post<any>('/backups/gc', {})
    message.info('备份对象清理已进入后台任务中心，刷新自动恢复进度')
  } finally {
    backupBusy.value = false
  }
}
async function verifyBackup(item: BackupEntry) {
  backupBusy.value = true
  try {
    await api.post<any>(`/backups/${item.id}/verify`, {})
    message.info('备份校验已进入后台任务中心，完成后右下角通知结果')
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

// 导出按钮状态直接读取全局任务中心，刷新后按钮依然显示「打包中 x/y」或「下载到本地」。
function exportState(item: BackupEntry) {
  return jobs.getExportForBackup(item.id)
}
function exportBusy(item: BackupEntry) {
  const job = exportState(item)
  return !!job && (job.status === 'queued' || job.status === 'running')
}
function exportLabel(item: BackupEntry) {
  const job = exportState(item)
  if (!job || job.status === 'failed') return '导出到本地'
  if (job.status === 'queued') return '排队中…'
  if (job.status === 'running') return job.total ? `打包中 ${job.progress}/${job.total}` : '打包中…'
  return '下载到本地'
}
function exportTitle(item: BackupEntry) {
  const job = exportState(item)
  if (job?.status === 'completed' && job.result) {
    const result = job.result as ExportResult
    const until = new Date(result.expires_at).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
    return `${result.filename} · ${readableSize(result.size)} · ${until} 前可重复下载`
  }
  return '在后台打包成 ZIP，完成后自动下载；刷新网页不会丢失进度'
}
function saveExportFile(result: ExportResult) {
  const link = document.createElement('a')
  link.href = result.download_url
  link.download = result.filename
  document.body.appendChild(link)
  link.click()
  link.remove()
}
async function exportBackup(item: BackupEntry) {
  const existing = exportState(item)
  if (existing?.status === 'completed' && existing.result) {
    saveExportFile(existing.result as ExportResult)
    return
  }
  if (exportBusy(item)) {
    jobs.openPanel()
    return
  }
  try {
    const started = await api.post<{ job_id: string }>(`/backups/${item.id}/export`, {})
    jobs.trackExport(item.id, started.job_id, item.label)
    message.info('已开始在后台打包，完成后自动下载；刷新网页也不会丢失进度', { duration: 5000 })
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法启动导出任务')
  }
}

function pickImportFile() {
  if (!importState.active || importState.failed) importFileInput.value?.click()
}
function onImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) void importBackup(file)
}
function cancelImport() {
  importAbort?.abort()
  importBytesUploading.value = false
  if (importState.jobId) {
    jobs.removeLocalBatch(`import-${importState.jobId}`)
    jobs.untrackTransfer(importState.jobId)
    void api.del(`/backups/import/${importState.jobId}`).catch(() => {})
  }
  importState.active = false
  importState.failed = false
  importState.processing = false
}

async function sendImportPart(
  jobId: string,
  index: number,
  parts: number,
  offset: number,
  blob: Blob,
  signal: AbortSignal
) {
  const batchId = `import-${jobId}`
  for (let attempt = 1; ; attempt++) {
    try {
      await uploadBytes(
        `/backups/import/${jobId}/parts/${index}`,
        blob,
        (sent) => {
          importState.sent = offset + sent
          const fraction = blob.size ? sent / blob.size : 1
          jobs.updateBrowserBatch(batchId, {
            done: index + fraction,
            stage: `正在上传 ZIP 分块 ${index + 1}/${parts}（刷新网页会中断上传）`
          })
        },
        signal
      )
      jobs.updateBrowserBatch(batchId, { done: index + 1 })
      return
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0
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
    detail: '正在准备分块上传…'
  })
  importBytesUploading.value = true
  importAbort = new AbortController()
  const { signal } = importAbort
  let batchJobId = ''
  try {
    const started = await api.post<{
      job_id: string
      part_bytes: number
      parts: number
    }>('/backups/import', { filename: file.name, size: file.size })
    batchJobId = started.job_id
    if (signal.aborted) return
    importState.jobId = started.job_id
    jobs.beginBrowserBatch({
      id: `import-${started.job_id}`,
      kind: 'import_bytes_upload',
      label: `导入 ZIP 上传 · ${file.name}`,
      total: started.parts,
      stage: `正在上传 ZIP 分块 1/${started.parts}（刷新网页会中断上传）`,
      targetId: started.job_id
    })
    // 同时登记服务端跟踪（uploading 状态），这样若用户点取消或上传失败能正确清理。
    jobs.trackImport(started.job_id, file.name)
    for (let index = 0; index < started.parts; index++) {
      if (signal.aborted) return
      const offset = index * started.part_bytes
      await sendImportPart(
        started.job_id,
        index,
        started.parts,
        offset,
        file.slice(offset, Math.min(offset + started.part_bytes, file.size)),
        signal
      )
    }
    if (signal.aborted) return
    importState.sent = file.size
    jobs.finishBrowserBatch(`import-${started.job_id}`, {
      ok: true,
      stage: 'ZIP 分块上传完成，已转入服务端后台导入（现在刷新网页也不会丢失进度）'
    })
    importState.processing = true
    importState.detail = '上传完成，等待服务器处理…'
    await api.post(`/backups/import/${started.job_id}`, {})
    jobs.trackImport(started.job_id, file.name)
    importBytesUploading.value = false
  } catch (error) {
    if (batchJobId) {
      jobs.finishBrowserBatch(`import-${batchJobId}`, {
        ok: false,
        stage: `ZIP 上传中断：${error instanceof Error ? error.message : '上传失败'}`
      })
    }
    importBytesUploading.value = false
    if (batchJobId) jobs.untrackTransfer(batchJobId)
    if (signal.aborted) return
    importState.failed = true
    importState.detail = error instanceof Error ? error.message : '导入失败，请重试'
    message.error(importState.detail, { duration: 8000 })
  }
}

// 监听服务端导入处理进度（全局 store 每 2 秒轮询，刷新网页后自动恢复）。
watch(
  () => currentImportTask.value,
  (task) => {
    if (!task || !importState.processing || importBytesUploading.value) return
    if (task.jobId !== importState.jobId) return
    importState.detail = task.stage
    if (task.status === 'completed') {
      importState.active = false
      importState.processing = false
      void refreshBackups()
    } else if (task.status === 'failed') {
      importState.failed = true
      importState.detail = task.error || '导入失败，请重试'
    }
  }
)

// 其他页面（如存储对账、校验、清理）的后台任务在任务中心完成后，刷新备份列表。
watch(
  () => [
    jobs.lastCompletedByKind.verify_backup,
    jobs.lastCompletedByKind.gc_backup_objects,
    jobs.lastCompletedByKind.restore_backup
  ],
  (next, prev) => {
    if (next.some((item, index) => item && item !== prev[index])) void refreshBackups()
  }
)

onMounted(async () => {
  void refreshBackups()
  backupPoll = window.setInterval(() => {
    if (backups.value.some((item) => item.status === 'running')) void refreshBackups()
  }, 3000)
  // 刷新网页后若服务端仍在处理导入，自动把进度恢复到导入面板。
  await jobs.poll(true)
  if (!importState.active) {
    const runningImport = jobs.tasks.find(
      (task) => task.source === 'import' && (task.status === 'running' || task.status === 'queued')
    )
    if (runningImport) {
      Object.assign(importState, {
        active: true,
        failed: false,
        processing: true,
        jobId: runningImport.jobId,
        filename: runningImport.label.replace(/^导入备份 · /, ''),
        size: 0,
        detail: runningImport.stage
      })
    }
  }
})

onBeforeUnmount(() => {
  clearInterval(backupPoll)
  // 注意：不在这里 abort 正在进行的处理任务；只有仍在本页浏览器上传字节时才中止网络请求。
  if (importBytesUploading.value) importAbort?.abort()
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
