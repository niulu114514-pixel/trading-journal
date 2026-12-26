import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import { api, ApiError } from '../services/api'
import { uploadImageWithRetry } from '../lib/upload-image'

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed'
export type TaskSource = 'maintenance' | 'export' | 'import' | 'upload'

export interface TaskItem {
  key: string
  jobId: string
  source: TaskSource
  kind: string
  label: string
  status: TaskStatus
  progress: number
  total: number
  percent: number | null
  stage: string
  error: string | null
  meta: Record<string, any>
  result: any
  targetId: string | null
  downloadUrl?: string
  downloadFilename?: string
  localTransfer?: boolean
  dismissible?: boolean
  updatedAt: number
  createdAt: number
}

interface ServerJob {
  id: string
  kind: string
  target_id: string | null
  status: TaskStatus
  progress: number
  total: number
  stage: string | null
  meta: Record<string, any>
  result: any
  error: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
}

interface TransferTrack {
  type: 'export' | 'import'
  jobId: string
  backupId?: string
  label: string
  filename?: string
  addedAt: number
  autoDownload?: boolean
}

interface LocalBatch {
  id: string
  kind: string
  label: string
  done: number
  total: number
  stage: string
  targetId?: string
  failedCount?: number
  startedAt: number
}

export interface ToastNotice {
  id: number
  type: 'success' | 'error' | 'info' | 'warning'
  text: string
  duration?: number
}

const LS_TRANSFERS = 'trading-journal:jobs-transfers-v1'
const LS_DISMISSED = 'trading-journal:jobs-dismissed-v1'

const KIND_LABELS: Record<string, string> = {
  verify_backup: '备份完整性校验',
  restore_backup: '恢复完整备份',
  delete_folder: '删除文件夹及图片',
  reconcile_images: 'R2 存储对账',
  gc_backup_objects: '清理未引用备份对象',
  export_backup: '备份导出打包',
  import_backup: '导入本地备份',
  discipline_review: 'AI 纪律复盘',
  discipline_single_analysis: '单笔 AI 立即分析',
  discipline_upload_note: 'YAF 笔记上传'
}

const IMPORT_STAGE_TEXT: Record<string, string> = {
  scan: '正在检查压缩包',
  tables: '正在导入数据表',
  objects: '正在导入图片文件',
  verify: '正在复核完整性'
}

function parseServerTime(text: string | null | undefined): number {
  if (!text) return Date.now()
  const normalized = text.includes('T') || text.includes('Z') ? text : text.replace(' ', 'T') + 'Z'
  const value = Date.parse(normalized)
  return Number.isFinite(value) ? value : Date.now()
}

function isActiveStatus(status: string): boolean {
  return status === 'queued' || status === 'running'
}

function safeReadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

function safeWriteJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* 隐私模式或空间不足时仅保留内存状态 */
  }
}

function uuid(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function triggerBrowserDownload(url: string, filename?: string): void {
  const link = document.createElement('a')
  link.href = url
  if (filename) link.download = filename
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

export const useJobsStore = defineStore('jobs', () => {
  const serverTasks = ref<Record<string, TaskItem>>({})
  const transferTasks = ref<Record<string, TaskItem>>({})
  const localBatches = reactive<Record<string, LocalBatch>>({})
  const finishedLocalTasks = ref<Record<string, TaskItem>>({})
  const dismissed = ref<Record<string, number>>(safeReadJson(LS_DISMISSED, {}))
  const transfers = ref<TransferTrack[]>(safeReadJson(LS_TRANSFERS, []))
  const lastCompletedByKey = reactive<Record<string, TaskItem>>({})
  const lastCompletedByKind = reactive<Record<string, TaskItem>>({})
  const toasts = ref<ToastNotice[]>([])
  const toastVersion = ref(0)
  const panelOpen = ref(false)
  const running = ref(false)
  const hasPolled = ref(false)

  const knownJobStatuses = new Map<string, string>()
  let timer: number | undefined
  let pollInFlight = false
  let pollQueued = false
  let lastPollAt = 0
  let toastSeq = 0

  const allTasks = computed<TaskItem[]>(() => {
    const merged: Record<string, TaskItem> = {
      ...serverTasks.value,
      ...transferTasks.value,
      ...finishedLocalTasks.value
    }
    for (const batch of Object.values(localBatches)) {
      const total = batch.total
      const percent = total > 0 ? Math.min(99, Math.floor((batch.done / total) * 100)) : null
      if (batch.kind === 'import_bytes_upload' && batch.targetId) {
        delete merged[`import:${batch.targetId}`]
      }
      merged[`local:${batch.id}`] = {
        key: `local:${batch.id}`,
        jobId: batch.id,
        source: 'upload',
        kind: batch.kind,
        label: batch.label,
        status: 'running',
        progress: batch.done,
        total,
        percent,
        stage: batch.stage,
        error: null,
        meta: {},
        result: null,
        targetId: batch.targetId || null,
        localTransfer: true,
        updatedAt: Date.now(),
        createdAt: batch.startedAt
      }
    }
    const list = Object.values(merged).filter((item) => !dismissed.value[item.key])
    return list.sort((a, b) => {
      const aActive = isActiveStatus(a.status) ? 0 : 1
      const bActive = isActiveStatus(b.status) ? 0 : 1
      if (aActive !== bActive) return aActive - bActive
      return b.updatedAt - a.updatedAt
    })
  })

  const activeTasks = computed(() => allTasks.value.filter((task) => isActiveStatus(task.status)))
  const activeCount = computed(() => activeTasks.value.length)
  /** 是否正在从浏览器上传文件字节（刷新会中断，需要 beforeunload 保护）。 */
  const hasBrowserTransfers = computed(() => Object.keys(localBatches).length > 0)
  const visibleTasks = computed(() => allTasks.value.slice(0, 25))

  function emitToast(type: ToastNotice['type'], text: string, duration?: number) {
    toasts.value.push({ id: ++toastSeq, type, text, duration })
    if (toasts.value.length > 20) toasts.value.splice(0, toasts.value.length - 20)
    toastVersion.value += 1
  }

  function consumeToasts(): ToastNotice[] {
    const current = toasts.value
    if (!current.length) return []
    toasts.value = []
    return current
  }

  function persistTransfers() {
    safeWriteJson(LS_TRANSFERS, transfers.value)
  }

  function persistDismissed() {
    const entries = Object.entries(dismissed.value).slice(-150)
    dismissed.value = Object.fromEntries(entries)
    safeWriteJson(LS_DISMISSED, dismissed.value)
  }

  function recordCompletion(item: TaskItem) {
    lastCompletedByKey[`${item.kind}:${item.targetId || ''}`] = item
    lastCompletedByKind[item.kind] = item
  }

  function handleObservedTransition(item: TaskItem, prevStatus: string | undefined) {
    if (!hasPolled.value) return
    const newlyCompleted =
      item.status === 'completed' &&
      prevStatus !== 'completed' &&
      (prevStatus !== undefined || Date.now() - item.createdAt < 10 * 60 * 1000)
    const newlyFailed =
      item.status === 'failed' &&
      prevStatus !== 'failed' &&
      (prevStatus !== undefined || Date.now() - item.createdAt < 10 * 60 * 1000)

    if (newlyCompleted) {
      recordCompletion(item)
      if (item.source === 'import') return // 导入完成提示在下方统一处理
      if (item.kind === 'discipline_review') {
        const result = item.result || {}
        if (result.note_warning) emitToast('warning', `AI 复盘完成：${result.note_warning}`, 8000)
        else if (result.note_upload_failed) {
          emitToast('warning', 'AI 复盘完成，但新版笔记上传失败，已保留原笔记（可在任务中心重试或稍后重传）', 8000)
        } else if (result.note_uploaded) emitToast('success', 'AI 纪律复盘完成，已同步到 YAF 笔记')
        else emitToast('success', `AI 纪律复盘已完成（${item.targetId || ''}）`)
      } else if (item.kind === 'discipline_single_analysis') {
        emitToast('success', '本笔交易 AI 立即分析已完成')
      } else if (item.kind === 'discipline_upload_note') {
        emitToast('success', '复盘笔记已上传到 YAF')
      } else if (item.source === 'export') {
        // 下载提示在导出下载触发处单独给。
      } else {
        emitToast('success', `${item.label} · 已完成`)
      }
    } else if (newlyFailed) {
      if (item.dismissible) return // 手动取消的任务不弹错误
      emitToast('error', `${item.label}失败：${item.error || '未知原因'}`, 8000)
    }
  }

  function mapServerJob(row: ServerJob): TaskItem {
    const progress = Number(row.progress || 0)
    const total = Number(row.total || 0)
    return {
      key: `m:${row.id}`,
      jobId: row.id,
      source: 'maintenance',
      kind: row.kind,
      label: String(row.meta?.label || KIND_LABELS[row.kind] || '后台任务'),
      status: row.status,
      progress,
      total,
      percent: total > 0 ? Math.min(100, Math.round((progress / total) * 100)) : null,
      stage: row.stage || (row.status === 'completed' ? '已完成' : row.status === 'failed' ? '失败' : '处理中'),
      error: row.error || null,
      meta: row.meta || {},
      result: row.result ?? null,
      targetId: row.target_id,
      createdAt: parseServerTime(row.created_at),
      updatedAt: parseServerTime(row.updated_at)
    }
  }

  async function pollTransfers(nextTransfers: Record<string, TaskItem>) {
    const now = Date.now()
    // 清理超过 24 小时的跟踪记录
    const alive = transfers.value.filter((entry) => now - entry.addedAt < 24 * 3600 * 1000)
    if (alive.length !== transfers.value.length) {
      transfers.value = alive
      persistTransfers()
    }

    await Promise.all(
      alive.map(async (entry) => {
        const key = `${entry.type}:${entry.jobId}`
        try {
          if (entry.type === 'export' && entry.backupId) {
            const job = await api.get<any>(`/backups/${entry.backupId}/export?job=${encodeURIComponent(entry.jobId)}`)
            const prev = transferTasks.value[key]
            let status: TaskStatus = 'queued'
            let stage = '排队打包中'
            let progress = 0
            let total = 0
            let error: string | null = null
            if (job.status === 'running') {
              status = 'running'
              progress = Number(job.progress?.done || 0)
              total = Number(job.progress?.total || 0)
              stage = total ? `正在打包 ZIP（${progress}/${total}）` : '正在打包 ZIP…'
            } else if (job.status === 'complete') {
              status = 'completed'
              progress = Number(job.progress?.done || 1)
              total = Number(job.progress?.total || progress || 1)
              stage = '打包完成，已生成下载'
            } else if (job.status === 'failed' || job.status === 'expired') {
              status = 'failed'
              stage = '失败'
              error = job.error || (job.status === 'expired' ? '导出包已过期' : '导出失败')
            }
            const item: TaskItem = {
              key,
              jobId: entry.jobId,
              source: 'export',
              kind: 'export_backup',
              label: `备份导出 · ${entry.label}`,
              status,
              progress,
              total,
              percent: total > 0 ? Math.min(100, Math.round((progress / total) * 100)) : null,
              stage,
              error,
              meta: { backupId: entry.backupId },
              result: job.result || null,
              targetId: entry.backupId,
              downloadUrl: job.result?.download_url,
              downloadFilename: job.result?.filename,
              createdAt: entry.addedAt,
              updatedAt: now
            }
            handleObservedTransition(item, prev?.status)
            if (status === 'completed' && job.result?.download_url && entry.autoDownload) {
              // 先落盘清除标记再触发下载，防止刷新或下一次轮询重复弹出下载。
              entry.autoDownload = false
              persistTransfers()
              triggerBrowserDownload(job.result.download_url, job.result.filename)
              emitToast('success', `备份已打包完成（${job.result.entries ?? '?'} 个文件），已开始下载`)
            }
            nextTransfers[key] = item
          } else if (entry.type === 'import') {
            const job = await api.get<any>(`/backups/import/${entry.jobId}`)
            const prev = transferTasks.value[key]
            let status: TaskStatus = 'queued'
            let stage = '排队中'
            let progress = 0
            let total = 0
            let error: string | null = null
            let localFailed = false
            if (job.status === 'uploading') {
              // 文件分块上传发生在浏览器；若对应本地上传不在进行，说明刷新中断过。
              const uploadingLocally = Boolean(localBatches[`import-${entry.jobId}`])
              if (!uploadingLocally && now - entry.addedAt > 20 * 1000) {
                status = 'failed'
                localFailed = true
                stage = '上传未完成（刷新导致中断）'
                error = '文件分块未传完时页面刷新或上传中断，服务端未收到完整 ZIP。请重新选择文件导入。'
              } else {
                status = 'running'
                stage = '正在上传 ZIP 分块…'
              }
            } else if (job.status === 'queued') {
              status = 'queued'
              stage = '排队处理中'
            } else if (job.status === 'running') {
              status = 'running'
              progress = Number(job.progress?.done || 0)
              total = Number(job.progress?.total || 0)
              stage = `${IMPORT_STAGE_TEXT[job.progress?.stage] || '正在处理'}${
                total ? ` ${Math.min(progress, total)}/${total}` : '…'
              }`
            } else if (job.status === 'complete') {
              status = 'completed'
              progress = 100
              total = 100
              stage = '导入完成（已加入备份列表，需手动点「恢复」才覆盖数据）'
            } else if (job.status === 'failed') {
              status = 'failed'
              stage = '失败'
              error = job.error || '导入失败'
            }
            const item: TaskItem = {
              key,
              jobId: entry.jobId,
              source: 'import',
              kind: 'import_backup',
              label: `导入备份 · ${entry.filename || entry.label}`,
              status,
              progress,
              total: total || (status === 'completed' ? 100 : 0),
              percent:
                total > 0 ? Math.min(100, Math.round((progress / total) * 100)) : status === 'completed' ? 100 : null,
              stage,
              error,
              meta: { jobId: entry.jobId, localFailed },
              result: job.result || null,
              targetId: entry.jobId,
              createdAt: entry.addedAt,
              updatedAt: now
            }
            handleObservedTransition(item, prev?.status)
            if (status === 'completed') {
              if (!prev || isActiveStatus(prev.status)) recordCompletion(item)
              if (prev && isActiveStatus(prev.status)) {
                emitToast(
                  'success',
                  `导入完成：已还原 ${job.result?.row_count ?? 0} 条记录、${job.result?.object_count ?? 0} 个文件到备份列表`,
                  8000
                )
              }
            }
            nextTransfers[key] = item
          }
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            // 服务端已清理的任务从跟踪列表移除。
            transfers.value = transfers.value.filter((entry) => entry.jobId !== itemKeyJob(key))
            persistTransfers()
            return
          }
        }
      })
    )
  }

  function itemKeyJob(key: string): string {
    return key.split(':')[1] || key
  }

  async function poll(force = false) {
    if (pollInFlight) {
      if (force) pollQueued = true
      return
    }
    const now = Date.now()
    const hasActive = Object.values(serverTasks.value).some((t) => isActiveStatus(t.status))
    const intervalMs = hasActive || panelOpen.value || transfers.value.length > 0 ? 2000 : 10000
    if (!force && now - lastPollAt < intervalMs) return
    pollInFlight = true
    lastPollAt = now
    try {
      const data = await api.get<{ jobs?: ServerJob[] }>('/maintenance-jobs?limit=40')
      const nextServer: Record<string, TaskItem> = {}
      for (const row of data.jobs || []) {
        const item = mapServerJob(row)
        const prevStatus = knownJobStatuses.get(item.jobId) || serverTasks.value[item.key]?.status
        handleObservedTransition(item, prevStatus)
        knownJobStatuses.set(item.jobId, item.status)
        nextServer[item.key] = item
      }
      serverTasks.value = nextServer
      hasPolled.value = true

      const nextTransfers: Record<string, TaskItem> = {}
      await pollTransfers(nextTransfers)
      transferTasks.value = nextTransfers
    } catch {
      // 临时网络抖动或会话过期时不打扰用户；会话过期由全局 auth:expired 处理。
    } finally {
      pollInFlight = false
      if (pollQueued) {
        pollQueued = false
        void poll(true)
      }
    }
  }

  function start() {
    if (running.value) return
    running.value = true
    void poll(true)
    timer = window.setInterval(() => {
      void poll(false)
    }, 1000)
  }

  function stop() {
    running.value = false
    window.clearInterval(timer)
    timer = undefined
    serverTasks.value = {}
    transferTasks.value = {}
    for (const key of Object.keys(localBatches)) delete localBatches[key]
    knownJobStatuses.clear()
    hasPolled.value = false
  }

  function isKindActive(kind: string, targetId?: string): boolean {
    return activeTasks.value.some(
      (task) => task.kind === kind && (targetId === undefined || String(task.targetId ?? '') === String(targetId))
    )
  }

  function activeTaskFor(kind: string, targetId?: string): TaskItem | undefined {
    return activeTasks.value.find(
      (task) => task.kind === kind && (targetId === undefined || String(task.targetId ?? '') === String(targetId))
    )
  }

  function dismiss(key: string) {
    dismissed.value[key] = Date.now()
    persistDismissed()
    const task = allTasks.value.find((item) => item.key === key)
    if (task?.source === 'import' && task.status === 'failed') {
      void api.del(`/backups/import/${task.jobId}`).catch(() => {})
      transfers.value = transfers.value.filter((entry) => entry.jobId !== task.jobId)
      persistTransfers()
      const next = { ...transferTasks.value }
      delete next[key]
      transferTasks.value = next
    }
  }

  function clearFinished() {
    for (const item of allTasks.value) {
      if (!isActiveStatus(item.status)) dismissed.value[item.key] = Date.now()
    }
    persistDismissed()
  }

  function openPanel() {
    panelOpen.value = true
  }
  function closePanel() {
    panelOpen.value = false
  }

  // ---------- 纪律后台任务启动 ----------
  async function startDisciplineReview(date: string) {
    const res = await api.post<{ job_id: string }>('/background-tasks/discipline-review', { date })
    emitToast('info', `已提交 ${date} 纪律复盘后台任务，刷新网页也不会中断`, 5000)
    await poll(true)
    return res
  }

  async function startSingleAnalysis(tradeId: number) {
    const res = await api.post<{ job_id: string }>('/background-tasks/single-analysis', { trade_id: tradeId })
    emitToast('info', '已提交单笔 AI 分析后台任务，完成后会自动更新点评', 5000)
    await poll(true)
    return res
  }

  async function startUploadNote(date: string) {
    const res = await api.post<{ job_id: string | null; already?: boolean }>('/background-tasks/upload-note', { date })
    if (res.already) {
      emitToast('info', '这一天已经上传过笔记，无需重复上传')
      return res
    }
    emitToast('info', 'YAF 笔记上传已转入后台执行，刷新不会丢失进度')
    await poll(true)
    return res
  }

  // ---------- 备份导出 / 导入跟踪（localStorage 持久化，刷新恢复） ----------
  function trackExport(backupId: string, jobId: string, label: string) {
    transfers.value = transfers.value.filter((entry) => !(entry.type === 'export' && entry.jobId === jobId))
    transfers.value.unshift({
      type: 'export',
      jobId,
      backupId,
      label,
      addedAt: Date.now(),
      autoDownload: true
    })
    persistTransfers()
    void poll(true)
  }

  function untrackTransfer(jobId: string) {
    transfers.value = transfers.value.filter((entry) => entry.jobId !== jobId)
    persistTransfers()
    const nextT = { ...transferTasks.value }
    delete nextT[`import:${jobId}`]
    delete nextT[`export:${jobId}`]
    transferTasks.value = nextT
  }

  function trackImport(jobId: string, filename: string) {
    transfers.value = transfers.value.filter((entry) => !(entry.type === 'import' && entry.jobId === jobId))
    transfers.value.unshift({
      type: 'import',
      jobId,
      filename,
      label: filename,
      addedAt: Date.now()
    })
    persistTransfers()
    void poll(true)
  }

  function getExportForBackup(backupId: string): TaskItem | undefined {
    const candidates = allTasks.value.filter((task) => task.source === 'export' && task.meta?.backupId === backupId)
    return candidates[0]
  }

  function getImportTask(jobId: string): TaskItem | undefined {
    return allTasks.value.find((task) => task.source === 'import' && task.jobId === jobId)
  }

  function activeImportTasks(): TaskItem[] {
    return allTasks.value.filter((task) => task.source === 'import')
  }

  // ---------- 浏览器文件字节上传跟踪（防误刷新 + 跨页面继续） ----------
  function beginBrowserBatch(input: {
    id: string
    kind: string
    label: string
    total: number
    stage: string
    targetId?: string
  }) {
    localBatches[input.id] = {
      ...input,
      done: 0,
      startedAt: Date.now()
    }
  }

  function updateBrowserBatch(id: string, patch: Partial<LocalBatch>) {
    if (localBatches[id]) Object.assign(localBatches[id], patch)
  }

  function removeLocalBatch(id: string) {
    delete localBatches[id]
    const next = { ...finishedLocalTasks.value }
    delete next[`local:${id}`]
    finishedLocalTasks.value = next
  }

  function finishBrowserBatch(
    id: string,
    outcome: { ok: boolean; stage: string; failedCount?: number; meta?: Record<string, any> }
  ) {
    const batch = localBatches[id]
    delete localBatches[id]
    const key = `local:${id}`
    // ZIP 分块上传成功移交后台处理后，由 import: 任务继续展示进度，不重复保留本地记录。
    if (outcome.ok && batch?.kind === 'import_bytes_upload') return
    const item: TaskItem = {
      key,
      jobId: id,
      source: 'upload',
      kind: batch?.kind || 'local_upload',
      label: batch?.label || '文件上传',
      status: outcome.ok ? 'completed' : outcome.failedCount ? 'completed' : 'failed',
      progress: batch?.done || 0,
      total: batch?.total || 0,
      percent: batch?.total ? Math.round(((batch.done || 0) / batch.total) * 100) : 100,
      stage: outcome.stage,
      error: !outcome.ok && !outcome.failedCount ? outcome.stage : null,
      meta: outcome.meta || {},
      result: outcome.meta || null,
      targetId: batch?.targetId || null,
      createdAt: batch?.startedAt || Date.now(),
      updatedAt: Date.now()
    }
    finishedLocalTasks.value = { ...finishedLocalTasks.value, [key]: item }
    if (outcome.ok) emitToast('success', outcome.stage)
    else if (outcome.failedCount) emitToast('warning', `${outcome.stage}（失败 ${outcome.failedCount} 张）`, 8000)
    else emitToast('error', outcome.stage, 8000)
    recordCompletion(item)
  }

  /** 图床多图上传：放在全局 store 执行，切换页面或关闭上传区后仍继续，进度在任务中心可见。 */
  async function startGalleryUpload(
    files: File[],
    meta: { caption: string; category: string; tags: string; resource_url: string },
    folderId: number | null
  ) {
    const valid: File[] = []
    const rejected: string[] = []
    for (const file of files) {
      if (!file.type.startsWith('image/')) rejected.push(`${file.name} 不是图片`)
      else if (file.size > 10 * 1024 * 1024) rejected.push(`${file.name} 超过 10MB`)
      else valid.push(file)
    }
    for (const text of rejected) emitToast('warning', text)
    if (!valid.length) return

    const id = uuid()
    beginBrowserBatch({
      id,
      kind: 'gallery_upload',
      label: folderId ? '图床图片上传' : '图床上传图片',
      total: valid.length,
      stage: `正在上传第 1/${valid.length} 张（刷新网页会中断上传）`,
      targetId: folderId ? String(folderId) : undefined
    })
    let done = 0
    let failedCount = 0
    try {
      for (let index = 0; index < valid.length; index++) {
        const file = valid[index]
        updateBrowserBatch(id, {
          stage: `正在上传第 ${index + 1}/${valid.length} 张（刷新网页会中断上传）`
        })
        try {
          const body = new FormData()
          body.append('file', file)
          body.append('caption', meta.caption)
          if (meta.category) body.append('category', meta.category)
          body.append('tags', meta.tags)
          body.append('resource_url', meta.resource_url)
          if (folderId) body.append('folder_id', String(folderId))
          await uploadImageWithRetry(body)
          done++
        } catch {
          failedCount++
        }
        updateBrowserBatch(id, { done })
        if (index < valid.length - 1) await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      finishBrowserBatch(id, {
        ok: failedCount === 0,
        failedCount,
        stage:
          failedCount === 0
            ? folderId
              ? `成功上传 ${done} 张图片到文件夹（图床已自动刷新）`
              : `成功上传 ${done} 张图片`
            : `上传结束：成功 ${done} 张、失败 ${failedCount} 张`,
        meta: { uploadedCount: done, failedCount, folderId }
      })
    } catch (error) {
      finishBrowserBatch(id, {
        ok: false,
        failedCount,
        stage: `上传中断：${error instanceof Error ? error.message : '上传失败'}（已完成 ${done} 张）`
      })
    }
  }

  /** 当日 K 线多图上传：跨页面继续执行。 */
  async function startDailyChartUpload(files: File[], date: string) {
    const id = uuid()
    beginBrowserBatch({
      id,
      kind: 'daily_chart_upload',
      label: `当日 K 线上传 · ${date}`,
      total: files.length,
      stage: `正在上传 K 线 1/${files.length}（刷新网页会中断上传）`,
      targetId: date
    })
    let done = 0
    try {
      for (let index = 0; index < files.length; index++) {
        const file = files[index]
        updateBrowserBatch(id, {
          stage: `正在上传 K 线 ${index + 1}/${files.length}（刷新网页会中断上传）`
        })
        const body = new FormData()
        body.append('file', file)
        body.append('caption', `${date} 全天K线走势`)
        body.append('display_name', `${date} 全天K线走势`)
        body.append('tags', `日K线,${date}`)
        const result = await uploadImageWithRetry(body)
        await api.post(`/daily-charts/${date}`, { image_id: result.id })
        done++
        updateBrowserBatch(id, { done })
        if (index < files.length - 1) await new Promise((resolve) => setTimeout(resolve, 1100))
      }
      finishBrowserBatch(id, {
        ok: true,
        stage: `${date} 已添加 ${done} 张 K 线`,
        meta: { date, count: done }
      })
    } catch (error) {
      finishBrowserBatch(id, {
        ok: false,
        stage: `全天K线上传中断：${error instanceof Error ? error.message : '上传失败'}（已添加 ${done} 张）`,
        meta: { date, count: done, partial: done > 0 }
      })
    }
  }

  return {
    tasks: allTasks,
    activeTasks,
    activeCount,
    visibleTasks,
    hasBrowserTransfers,
    lastCompletedByKey,
    lastCompletedByKind,
    panelOpen,
    start,
    stop,
    poll,
    isKindActive,
    activeTaskFor,
    dismiss,
    clearFinished,
    openPanel,
    closePanel,
    toastVersion,
    consumeToasts,
    startDisciplineReview,
    startSingleAnalysis,
    startUploadNote,
    trackExport,
    trackImport,
    untrackTransfer,
    getExportForBackup,
    getImportTask,
    activeImportTasks,
    beginBrowserBatch,
    updateBrowserBatch,
    removeLocalBatch,
    finishBrowserBatch,
    startGalleryUpload,
    startDailyChartUpload,
    emitToast
  }
})
