import type { AppEnv, Bindings } from '../app-types'
import type { BackupWorkflowParams, MaintenanceAction } from '../workflows/types'

export type MaintenanceJobKind =
  | 'verify_backup'
  | 'restore_backup'
  | 'delete_folder'
  | 'reconcile_images'
  | 'gc_backup_objects'
  | 'export_backup'
  | 'import_backup'
  | 'discipline_review'
  | 'discipline_single_analysis'
  | 'discipline_upload_note'

/** 活跃任务超过 20 分钟没有任何进度更新，视为已中断，避免永久占住去重键。 */
export const STALE_ACTIVE_MINUTES = 20

export interface MaintenanceJobRow {
  id: string
  kind: MaintenanceJobKind
  target_id: string | null
  status: 'queued' | 'running' | 'completed' | 'failed'
  progress: number
  total: number
  stage?: string | null
  meta_json?: string | null
  result_json: string | null
  error: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
}

export function serializeMaintenanceJob(row: MaintenanceJobRow) {
  let meta: Record<string, unknown> = {}
  let result: unknown = null
  try {
    if (row.meta_json) meta = JSON.parse(row.meta_json)
  } catch {
    meta = {}
  }
  try {
    if (row.result_json) result = JSON.parse(row.result_json)
  } catch {
    result = null
  }
  return {
    id: row.id,
    kind: row.kind,
    target_id: row.target_id,
    status: row.status,
    progress: Number(row.progress || 0),
    total: Number(row.total || 0),
    stage: row.stage || null,
    meta,
    result,
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
    completed_at: row.completed_at
  }
}

export async function cleanupStaleMaintenanceJobs(db: D1Database): Promise<void> {
  await db
    .prepare(
      `UPDATE maintenance_jobs
       SET status='failed', stage='已中断', error='任务长时间未更新进度，已标记中断', updated_at=datetime('now'), completed_at=datetime('now')
       WHERE status IN ('queued','running') AND updated_at < datetime('now', ?)`
    )
    .bind(`-${STALE_ACTIVE_MINUTES} minutes`)
    .run()
}

export async function findActiveJobByDedupe(db: D1Database, dedupeKey: string): Promise<MaintenanceJobRow | null> {
  return db
    .prepare(
      `SELECT * FROM maintenance_jobs
       WHERE dedupe_key=? AND status IN ('queued','running')
       ORDER BY created_at DESC LIMIT 1`
    )
    .bind(dedupeKey)
    .first<MaintenanceJobRow>()
}

export async function createMaintenanceJob(
  env: Bindings,
  kind: MaintenanceJobKind,
  targetId?: string,
  options: { id?: string; stage?: string; meta?: Record<string, unknown>; dedupeKey?: string } = {}
): Promise<string> {
  const id = options.id || crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO maintenance_jobs(id,kind,target_id,status,stage,meta_json,dedupe_key) VALUES(?,?,?,?,?,?,?)'
    ).bind(
      id,
      kind,
      targetId || null,
      'queued',
      options.stage || '排队中',
      options.meta ? JSON.stringify(options.meta) : null,
      options.dedupeKey || null
    ),
    env.DB.prepare("DELETE FROM maintenance_jobs WHERE completed_at < datetime('now','-30 days')")
  ])
  return id
}

export async function updateMaintenanceJob(
  env: Bindings,
  id: string,
  status: 'running' | 'completed' | 'failed',
  values: { progress?: number; total?: number; result?: unknown; error?: string; stage?: string } = {}
): Promise<void> {
  const defaultStage =
    values.stage !== undefined ? values.stage : status === 'completed' ? '已完成' : status === 'failed' ? '失败' : null
  await env.DB.prepare(
    `UPDATE maintenance_jobs SET status=?,progress=COALESCE(?,progress),total=COALESCE(?,total),stage=COALESCE(?,stage),result_json=COALESCE(?,result_json),error=?,updated_at=datetime('now'),completed_at=CASE WHEN ? IN ('completed','failed') THEN datetime('now') ELSE completed_at END WHERE id=?`
  )
    .bind(
      status,
      values.progress ?? null,
      values.total ?? null,
      defaultStage,
      values.result === undefined ? null : JSON.stringify(values.result),
      values.error || null,
      status,
      id
    )
    .run()
}

/**
 * 启动一个可跨刷新恢复的 Workflow 后台任务。
 * - 相同 dedupeKey 已有活跃任务时直接复用，不重复排队（防连点/刷新重复提交烧 AI 额度）。
 * - 生产走 BACKUP_WORKFLOW；测试环境未绑定 Workflow 时同步执行内联回调，保证确定性。
 * - 若 Workflow 创建偶发失败，降级用 ctx.waitUntil 在服务端继续跑完，客户端立即拿到 job_id。
 */
export async function startWorkflowMaintenanceTask(
  context: { env: AppEnv['Bindings']; executionCtx: ExecutionContext },
  options: {
    kind: MaintenanceJobKind
    action: MaintenanceAction
    targetId?: string
    dedupeKey?: string
    stage?: string
    meta?: Record<string, unknown>
    params?: Partial<BackupWorkflowParams>
    runInline: (jobId: string) => Promise<void>
  }
): Promise<{ job_id: string; status: string; deduped: boolean }> {
  const { env, executionCtx } = context
  await cleanupStaleMaintenanceJobs(env.DB)

  if (options.dedupeKey) {
    const existing = await findActiveJobByDedupe(env.DB, options.dedupeKey)
    if (existing) return { job_id: existing.id, status: existing.status, deduped: true }
  }

  const jobId = crypto.randomUUID()
  try {
    await createMaintenanceJob(env, options.kind, options.targetId, {
      id: jobId,
      stage: options.stage || '排队中',
      meta: options.meta,
      dedupeKey: options.dedupeKey
    })
  } catch (error) {
    // 并发同时插入撞上部分唯一索引：复用先插入成功的那个任务。
    if (options.dedupeKey && /UNIQUE|constraint/i.test(String(error instanceof Error ? error.message : error))) {
      const existing = await findActiveJobByDedupe(env.DB, options.dedupeKey)
      if (existing) return { job_id: existing.id, status: existing.status, deduped: true }
    }
    throw error
  }

  const inlineFallback = async () => {
    try {
      await options.runInline(jobId)
    } catch (error) {
      await updateMaintenanceJob(env, jobId, 'failed', {
        error: String(error instanceof Error ? error.message : error).slice(0, 500)
      })
    }
  }

  if (env.BACKUP_WORKFLOW) {
    try {
      await env.BACKUP_WORKFLOW.create({
        id: jobId,
        params: { action: options.action, jobId, ...options.params },
        retention: { successRetention: '7 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
      return { job_id: jobId, status: 'queued', deduped: false }
    } catch {
      executionCtx.waitUntil(inlineFallback())
      return { job_id: jobId, status: 'running', deduped: false }
    }
  }

  await inlineFallback()
  const settled = await env.DB.prepare('SELECT status FROM maintenance_jobs WHERE id=?')
    .bind(jobId)
    .first<{ status: string }>()
  return { job_id: jobId, status: settled?.status || 'completed', deduped: false }
}
