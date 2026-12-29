import type { Bindings } from '../app-types'
import {
  describeSchedule,
  formatEpochInTz,
  nextScheduleRun,
  validateCron,
  validateInterval,
  validateTimezone,
  type IntervalUnit,
  type ScheduleSpec,
  type ScheduleType
} from '../lib/schedule'
import { formatBeijingTimestamp } from '../lib/discipline'
import { readDisciplineSettings, saveDisciplineSettings } from './discipline-settings'
import { executeScheduledTaskRun, type SchedulerBackupRunner } from './scheduler-runner'
import { readInAppReminders } from './in-app-reminders'

export type ScheduledTaskType = 'backup' | 'discipline_review' | 'reminder'

export const BUILTIN_BACKUP_ID = 'builtin-backup-daily'
export const BUILTIN_AI_ID = 'builtin-ai-daily-review'
export const SCHEDULER_CRON_EXPR = '* * * * *'
export const SCHEDULER_HEARTBEAT_KV_KEY = 'sched:heartbeat'

interface TaskRow {
  id: string
  type: ScheduledTaskType
  name: string
  enabled: number
  builtin: number
  schedule_type: ScheduleType
  cron_expr: string
  interval_unit: string
  interval_value: number
  run_at: number | null
  timezone: string
  params_json: string
  next_run: number | null
  last_run: number | null
  last_status: string
  last_detail: string
  created_at: string
  updated_at: string
}

export interface ScheduledTaskInput {
  name?: string
  type?: ScheduledTaskType
  enabled?: boolean
  schedule_type?: ScheduleType
  cron_expr?: string
  interval_unit?: string
  interval_value?: number
  run_at?: number | null
  timezone?: string
  params?: Record<string, unknown>
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  try {
    return text ? (JSON.parse(text) as T) : fallback
  } catch {
    return fallback
  }
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

export function rowToSpec(
  row: Pick<TaskRow, 'schedule_type' | 'cron_expr' | 'interval_unit' | 'interval_value' | 'run_at' | 'timezone'>
): ScheduleSpec {
  return {
    schedule_type: row.schedule_type,
    cron_expr: row.cron_expr,
    interval_unit: row.interval_unit || undefined,
    interval_value: Number(row.interval_value || 0) || undefined,
    run_at: row.run_at ?? null,
    timezone: row.timezone || 'Asia/Shanghai'
  }
}

export function normalizeTaskParams(
  type: ScheduledTaskType,
  name: string,
  raw: Record<string, unknown> | undefined
): Record<string, unknown> {
  const p = raw || {}
  if (type === 'backup') {
    return { retention: clampInt(p.retention, 1, 30, 7), run_gc: p.run_gc !== false }
  }
  if (type === 'discipline_review') {
    return {
      date_mode: p.date_mode === 'today' ? 'today' : 'yesterday',
      skip_existing: p.skip_existing !== false,
      neuron_guard: clampInt(p.neuron_guard, 0, 100_000, 6000)
    }
  }
  const webhookUrl = String(p.webhook_url || '')
    .trim()
    .slice(0, 500)
  if (webhookUrl) {
    let u: URL
    try {
      u = new URL(webhookUrl)
    } catch {
      throw new Error('Webhook 地址格式不正确')
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Webhook 地址需以 http:// 或 https:// 开头')
  }
  return {
    title:
      String(p.title || '')
        .trim()
        .slice(0, 100) || name,
    body: String(p.body || '').slice(0, 1000),
    notify_telegram: Boolean(p.notify_telegram),
    webhook_url: webhookUrl,
    push_channel_ids: Array.isArray(p.push_channel_ids)
      ? [
          ...new Set(
            p.push_channel_ids.map((x) => String(x || '').trim()).filter((x) => /^[a-zA-Z0-9_-]{1,80}$/.test(x))
          )
        ].slice(0, 20)
      : []
  }
}

export function serializeScheduledTask(row: TaskRow) {
  const params = parseJson<Record<string, unknown>>(row.params_json, {})
  const spec = rowToSpec(row)
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    enabled: Boolean(row.enabled),
    builtin: Boolean(row.builtin),
    schedule_type: row.schedule_type,
    cron_expr: row.cron_expr,
    interval_unit: row.interval_unit,
    interval_value: row.interval_value,
    run_at: row.run_at,
    timezone: row.timezone,
    params,
    next_run: row.next_run,
    next_run_text: row.next_run ? formatEpochInTz(row.next_run, 'Asia/Shanghai') : null,
    last_run: row.last_run,
    last_run_text: row.last_run ? formatEpochInTz(row.last_run, 'Asia/Shanghai') : null,
    last_status: row.last_status || '',
    last_detail: row.last_detail || '',
    schedule_text: describeSchedule(spec),
    created_at: formatBeijingTimestamp(row.created_at),
    updated_at: formatBeijingTimestamp(row.updated_at)
  }
}

function serializeRun(row: Record<string, any>) {
  return {
    id: String(row.id),
    task_id: String(row.task_id),
    task_name: String(row.task_name || ''),
    task_type: String(row.task_type || ''),
    trigger_kind: String(row.trigger_kind || 'cron'),
    scheduled_for: Number(row.scheduled_for || 0),
    scheduled_for_text: formatEpochInTz(Number(row.scheduled_for || 0), 'Asia/Shanghai'),
    status: String(row.status || ''),
    detail: String(row.detail || ''),
    created_at: formatBeijingTimestamp(row.created_at),
    completed_at: row.completed_at ? formatBeijingTimestamp(row.completed_at) : null
  }
}

async function readAppConfig(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT config_value FROM app_config WHERE config_key=?')
    .bind(key)
    .first<{ config_value: string }>()
  return row?.config_value ?? null
}

async function writeAppConfig(db: D1Database, key: string, value: string, description = '') {
  await db
    .prepare(
      `INSERT INTO app_config (config_key, config_value, description) VALUES (?, ?, ?)
       ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`
    )
    .bind(key, value, description)
    .run()
}

let ensureCacheUntil = 0
export function resetSchedulerModuleState(): void {
  ensureCacheUntil = 0
}

/**
 * 幂等初始化两条内置任务（每日 02:00 备份与每日 AI 复盘）。
 * 首次初始化时从原 discipline_settings.auto_daily_review_enabled 同步 AI 开关，之后两边修改双向同步。
 * 对 next_run 为空的启用任务自动补齐下次运行时间（老备份恢复 / 新装环境自愈）。
 */
export async function ensureBuiltInTasks(db: D1Database, now: Date = new Date(), force = false): Promise<void> {
  const nowMs = Date.now()
  if (!force && nowMs < ensureCacheUntil) return

  const seededFlag = await readAppConfig(db, 'scheduler_builtin_seeded')
  const nowSec = Math.floor(now.getTime() / 1000)

  if (seededFlag !== '1') {
    const ds = await readDisciplineSettings(db)
    await db
      .prepare(
        `INSERT OR IGNORE INTO scheduled_tasks
         (id,type,name,enabled,builtin,schedule_type,cron_expr,timezone,params_json,next_run)
         VALUES (?,?,?,1,1,'cron','0 2 * * *','Asia/Shanghai',?,NULL)`
      )
      .bind(BUILTIN_BACKUP_ID, 'backup', '每日自动备份与对象回收', '{"retention":7,"run_gc":true}')
      .run()
    await db
      .prepare(
        `INSERT OR IGNORE INTO scheduled_tasks
         (id,type,name,enabled,builtin,schedule_type,cron_expr,timezone,params_json,next_run)
         VALUES (?,?,?,0,1,'cron','0 2 * * *','Asia/Shanghai',?,NULL)`
      )
      .bind(
        BUILTIN_AI_ID,
        'discipline_review',
        '每日 AI 纪律复盘',
        '{"date_mode":"yesterday","skip_existing":true,"neuron_guard":6000}'
      )
      .run()
    // 把迁移或历史开关值同步进内置 AI 任务（仅在首次初始化执行一次）
    await db
      .prepare("UPDATE scheduled_tasks SET enabled=?, updated_at=datetime('now') WHERE id=?")
      .bind(ds.auto_daily_review_enabled ? 1 : 0, BUILTIN_AI_ID)
      .run()
    await writeAppConfig(db, 'scheduler_builtin_seeded', '1', '统一调度器内置任务初始化标记')
  } else {
    // 已初始化：补齐被删除的内置备份任务不强制恢复（尊重用户删除），但首次恢复的库里缺失 AI 行时补上
    await db
      .prepare(
        `INSERT OR IGNORE INTO scheduled_tasks
         (id,type,name,enabled,builtin,schedule_type,cron_expr,timezone,params_json,next_run)
         VALUES (?,?,?,0,1,'cron','0 2 * * *','Asia/Shanghai',?,NULL)`
      )
      .bind(
        BUILTIN_AI_ID,
        'discipline_review',
        '每日 AI 纪律复盘',
        '{"date_mode":"yesterday","skip_existing":true,"neuron_guard":6000}'
      )
      .run()
  }

  // 回填启用但 next_run 为空（如新建种子行、单次任务重新启用等）的下次运行时间
  const pending = await db
    .prepare('SELECT * FROM scheduled_tasks WHERE enabled=1 AND next_run IS NULL LIMIT 50')
    .all<TaskRow>()
  for (const row of pending.results || []) {
    const next = nextScheduleRun(rowToSpec(row), nowSec)
    await db
      .prepare("UPDATE scheduled_tasks SET next_run=?, updated_at=datetime('now') WHERE id=?")
      .bind(next, row.id)
      .run()
  }
  ensureCacheUntil = nowMs + 5 * 60 * 1000
}

function buildSpecFromInput(
  input: ScheduledTaskInput,
  existing: TaskRow | null,
  nowSec: number,
  enabled: boolean
): ScheduleSpec {
  const timezone = String(input.timezone ?? existing?.timezone ?? 'Asia/Shanghai').trim() || 'Asia/Shanghai'
  const tzErr = validateTimezone(timezone)
  if (tzErr) throw new Error(tzErr)

  const scheduleType: ScheduleType = (input.schedule_type ?? existing?.schedule_type ?? 'cron') as ScheduleType
  if (!['cron', 'interval', 'once'].includes(scheduleType))
    throw new Error('时间模式只支持定时重复 / 间隔重复 / 单次执行')

  if (scheduleType === 'cron') {
    const cronExpr = String(input.cron_expr ?? existing?.cron_expr ?? '0 2 * * *').trim()
    const cronErr = validateCron(cronExpr)
    if (cronErr) throw new Error(cronErr)
    return { schedule_type: 'cron', cron_expr: cronExpr, timezone }
  }
  if (scheduleType === 'interval') {
    const unit = String(input.interval_unit ?? existing?.interval_unit ?? 'hour')
    const value = Number(input.interval_value ?? existing?.interval_value ?? 1)
    const ivErr = validateInterval(unit, value)
    if (ivErr) throw new Error(ivErr)
    // 间隔锚点：显式传 run_at 用显式值；同间隔规则编辑时保留原锚点；切换为间隔模式时从当前时间起算。
    let anchor = Number(input.run_at ?? existing?.run_at ?? 0) || nowSec
    const keepExisting =
      input.run_at === undefined &&
      existing?.schedule_type === 'interval' &&
      (input.interval_unit === undefined || input.interval_unit === existing.interval_unit) &&
      (input.interval_value === undefined || Number(input.interval_value) === Number(existing.interval_value))
    if (!keepExisting && input.run_at === undefined) anchor = nowSec
    return {
      schedule_type: 'interval',
      interval_unit: unit as IntervalUnit,
      interval_value: value,
      run_at: anchor,
      timezone
    }
  }
  const runAt = Number(input.run_at ?? existing?.run_at ?? 0)
  if (!Number.isInteger(runAt) || runAt < 1_600_000_000 || runAt > 4_102_444_800) {
    throw new Error('单次执行时间无效')
  }
  if (enabled && runAt <= nowSec) throw new Error('单次执行时间需晚于当前时间')
  return { schedule_type: 'once', run_at: runAt, timezone }
}

async function readTaskById(db: D1Database, id: string): Promise<TaskRow | null> {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id=?').bind(id).first<TaskRow>()
}

export async function createScheduledTask(db: D1Database, input: ScheduledTaskInput): Promise<TaskRow> {
  const name = String(input.name || '')
    .trim()
    .slice(0, 60)
  if (!name) throw new Error('请填写任务名称')
  const type = (input.type || 'reminder') as ScheduledTaskType
  if (!['backup', 'discipline_review', 'reminder'].includes(type))
    throw new Error('任务类型只支持定时备份 / AI 复盘 / 定时提醒')
  const enabled = input.enabled !== false
  const nowSec = Math.floor(Date.now() / 1000)
  const spec = buildSpecFromInput(input, null, nowSec, enabled)
  const params = normalizeTaskParams(type, name, input.params)
  const nextRun = enabled ? nextScheduleRun(spec, nowSec) : null

  const id = crypto.randomUUID()
  await db
    .prepare(
      `INSERT INTO scheduled_tasks
       (id,type,name,enabled,builtin,schedule_type,cron_expr,interval_unit,interval_value,run_at,timezone,params_json,next_run)
       VALUES (?,?,?,?,0,?,?,?,?,?,?,?,?)`
    )
    .bind(
      id,
      type,
      name,
      enabled ? 1 : 0,
      spec.schedule_type,
      spec.cron_expr || '',
      spec.interval_unit || '',
      spec.interval_value || 0,
      spec.run_at ?? null,
      spec.timezone || 'Asia/Shanghai',
      JSON.stringify(params),
      nextRun
    )
    .run()
  return (await readTaskById(db, id))!
}

export async function updateScheduledTask(db: D1Database, id: string, input: ScheduledTaskInput): Promise<TaskRow> {
  const existing = await readTaskById(db, id)
  if (!existing) throw new Error('定时任务不存在')
  const name = input.name !== undefined ? String(input.name).trim().slice(0, 60) : existing.name
  if (!name) throw new Error('任务名称不能为空')
  const type = existing.type
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : Boolean(existing.enabled)
  const nowSec = Math.floor(Date.now() / 1000)
  const spec = buildSpecFromInput(input, existing, nowSec, enabled)
  const mergedParams = { ...parseJson<Record<string, unknown>>(existing.params_json, {}), ...(input.params || {}) }
  const params = normalizeTaskParams(type, name, mergedParams)
  const nextRun = enabled ? nextScheduleRun(spec, nowSec) : null

  await db
    .prepare(
      `UPDATE scheduled_tasks SET name=?, enabled=?, schedule_type=?, cron_expr=?, interval_unit=?, interval_value=?, run_at=?, timezone=?, params_json=?, next_run=?, updated_at=datetime('now')
       WHERE id=?`
    )
    .bind(
      name,
      enabled ? 1 : 0,
      spec.schedule_type,
      spec.cron_expr || '',
      spec.interval_unit || '',
      spec.interval_value || 0,
      spec.run_at ?? null,
      spec.timezone || 'Asia/Shanghai',
      JSON.stringify(params),
      nextRun,
      id
    )
    .run()

  if (id === BUILTIN_AI_ID && input.enabled !== undefined && enabled !== Boolean(existing.enabled)) {
    await saveDisciplineSettings(db, { auto_daily_review_enabled: enabled })
  }
  return (await readTaskById(db, id))!
}

export async function deleteScheduledTask(db: D1Database, id: string): Promise<void> {
  const existing = await readTaskById(db, id)
  if (!existing) throw new Error('定时任务不存在')
  await db.prepare('DELETE FROM scheduled_tasks WHERE id=?').bind(id).run()
  if (id === BUILTIN_AI_ID) {
    await saveDisciplineSettings(db, { auto_daily_review_enabled: false }).catch(() => undefined)
  }
}

export interface SchedulerPreviewResult {
  schedule_text: string
  next_runs: number[]
  next_runs_text: string[]
}

export function previewSchedule(input: ScheduledTaskInput, now: Date = new Date()): SchedulerPreviewResult {
  const nowSec = Math.floor(now.getTime() / 1000)
  const spec = buildSpecFromInput(input, null, nowSec, true)
  const times: number[] = []
  let cursor = nowSec
  for (let i = 0; i < 3; i += 1) {
    const next = nextScheduleRun(spec, cursor)
    if (!next) break
    times.push(next)
    cursor = next
  }
  return {
    schedule_text: describeSchedule(spec),
    next_runs: times,
    next_runs_text: times.map((t) => formatEpochInTz(t, 'Asia/Shanghai'))
  }
}

export interface RunDispatchResult {
  run_id: string
  status: string
}

async function startWorkflowOrInline(
  env: Bindings,
  runId: string,
  backupRunner: SchedulerBackupRunner
): Promise<string> {
  const runInline = async () => {
    await executeScheduledTaskRun(env, runId, undefined, backupRunner)
  }
  if (env.BACKUP_WORKFLOW) {
    try {
      await env.BACKUP_WORKFLOW.create({
        id: runId,
        params: { action: 'scheduled_task', jobId: runId, scheduledRunId: runId },
        retention: { successRetention: '7 days', errorRetention: '14 days' },
        locationHint: 'apac'
      })
      return 'queued'
    } catch {
      // Workflow 创建异常时降级后台内联执行，Cron 15 分钟墙钟足够完成单次任务。
      await runInline()
      const row = await env.DB.prepare('SELECT status FROM scheduled_task_runs WHERE id=?')
        .bind(runId)
        .first<{ status: string }>()
      return row?.status || 'running'
    }
  }
  await runInline()
  const row = await env.DB.prepare('SELECT status FROM scheduled_task_runs WHERE id=?')
    .bind(runId)
    .first<{ status: string }>()
  return row?.status || 'completed'
}

/**
 * Cron 每分钟心跳入口（CPU 极轻：只做索引查表、原子占位与推进 next_run，重活全部派发 Workflow）。
 * - 用 D1 scheduled_task_runs.run_key UNIQUE 做原子占位，同一排期槽位并发重入也只会派发一次；
 * - 每次只处理最多 10 条到期任务（防突发超限，剩余下一分钟自然补处理）；
 * - KV 只在每 15 分钟或实际触发任务时写一次心跳快照（每天写入 << 1000 次免费上限）。
 */
export async function runSchedulerTick(
  env: Bindings,
  ctx: ExecutionContext,
  now: Date = new Date(),
  backupRunner?: SchedulerBackupRunner
): Promise<{ due: number; dispatched: number }> {
  const nowSec = Math.floor(now.getTime() / 1000)
  await ensureBuiltInTasks(env.DB, now)

  const dueRows = await env.DB.prepare(
    'SELECT * FROM scheduled_tasks WHERE enabled=1 AND next_run IS NOT NULL AND next_run <= ? ORDER BY next_run ASC LIMIT 10'
  )
    .bind(nowSec)
    .all<TaskRow>()

  const runsToDispatch: string[] = []
  for (const row of dueRows.results || []) {
    const nextRun = nextScheduleRun(rowToSpec(row), nowSec)
    const runId = crypto.randomUUID()
    const runKey = `slot:${row.id}:${row.next_run}`
    const insertRes = await env.DB.prepare(
      `INSERT OR IGNORE INTO scheduled_task_runs
       (id, task_id, task_name, task_type, run_key, trigger_kind, scheduled_for, status, snapshot_json)
       VALUES (?,?,?,?,?, 'cron', ?, 'queued', ?)`
    )
      .bind(
        runId,
        row.id,
        row.name,
        row.type,
        runKey,
        row.next_run,
        JSON.stringify({ type: row.type, name: row.name, params: parseJson(row.params_json, {}) })
      )
      .run()

    if (!insertRes.meta.changes) {
      // 该槽位已被并发心跳占位，只推进 next_run 避免重复扫描
      await env.DB.prepare("UPDATE scheduled_tasks SET next_run=?, updated_at=datetime('now') WHERE id=?")
        .bind(nextRun, row.id)
        .run()
      continue
    }

    await env.DB.prepare(
      "UPDATE scheduled_tasks SET next_run=?, last_run=?, last_status='queued', last_detail='已触发，排队执行', updated_at=datetime('now') WHERE id=?"
    )
      .bind(nextRun, row.next_run, row.id)
      .run()
    runsToDispatch.push(runId)
  }

  if (runsToDispatch.length) {
    const runner = backupRunner as SchedulerBackupRunner
    ctx.waitUntil(
      Promise.all(runsToDispatch.map((rid) => startWorkflowOrInline(env, rid, runner))).catch((e) =>
        console.error('[scheduler] dispatch error', e)
      )
    )
  }

  const minute = new Date(nowSec * 1000).getUTCMinutes()
  if (env.APP_KV && (minute % 15 === 0 || runsToDispatch.length > 0)) {
    ctx.waitUntil(
      env.APP_KV.put(
        SCHEDULER_HEARTBEAT_KV_KEY,
        JSON.stringify({
          last_tick_epoch: nowSec,
          last_tick_beijing: formatEpochInTz(nowSec, 'Asia/Shanghai'),
          due_this_tick: dueRows.results?.length || 0,
          dispatched_this_tick: runsToDispatch.length
        }),
        { expirationTtl: 7_200 }
      ).catch(() => undefined)
    )
  }

  return { due: dueRows.results?.length || 0, dispatched: runsToDispatch.length }
}

/** 手动「立即运行一次」：不影响原排期 next_run，写入独立 manual 运行记录。 */
export async function triggerScheduledTaskManual(
  env: Bindings,
  taskId: string,
  backupRunner?: SchedulerBackupRunner
): Promise<RunDispatchResult> {
  await ensureBuiltInTasks(env.DB)
  const row = await readTaskById(env.DB, taskId)
  if (!row) throw new Error('定时任务不存在')
  const nowSec = Math.floor(Date.now() / 1000)
  const runId = crypto.randomUUID()
  const runKey = `manual:${crypto.randomUUID()}`
  await env.DB.prepare(
    `INSERT INTO scheduled_task_runs
     (id, task_id, task_name, task_type, run_key, trigger_kind, scheduled_for, status, snapshot_json)
     VALUES (?,?,?,?,?, 'manual', ?, 'queued', ?)`
  )
    .bind(
      runId,
      row.id,
      row.name,
      row.type,
      runKey,
      nowSec,
      JSON.stringify({ type: row.type, name: row.name, params: parseJson(row.params_json, {}) })
    )
    .run()

  if (env.BACKUP_WORKFLOW) {
    try {
      await env.BACKUP_WORKFLOW.create({
        id: runId,
        params: { action: 'scheduled_task', jobId: runId, scheduledRunId: runId },
        retention: { successRetention: '7 days', errorRetention: '14 days' },
        locationHint: 'apac'
      })
      await env.DB.prepare(
        "UPDATE scheduled_tasks SET last_status='queued', last_detail='手动触发，排队执行' WHERE id=?"
      )
        .bind(taskId)
        .run()
      return { run_id: runId, status: 'queued' }
    } catch {
      // 降级后台执行
    }
  }

  await executeScheduledTaskRun(env, runId, undefined, backupRunner as SchedulerBackupRunner)
  const settled = await env.DB.prepare('SELECT status FROM scheduled_task_runs WHERE id=?')
    .bind(runId)
    .first<{ status: string }>()
  return { run_id: runId, status: settled?.status || 'completed' }
}

export async function getSchedulerOverview(env: Bindings) {
  await ensureBuiltInTasks(env.DB)
  // 同一请求内 c.env.DB 可能绑定同一个 D1DatabaseSession，顺序查询避免同会话并发读写异常
  const tasksRes = await env.DB.prepare(
    'SELECT * FROM scheduled_tasks ORDER BY builtin DESC, created_at DESC, id ASC'
  ).all<TaskRow>()
  const runsRes = await env.DB.prepare(
    'SELECT * FROM scheduled_task_runs ORDER BY created_at DESC, id DESC LIMIT 50'
  ).all<Record<string, any>>()
  let heartbeat: Record<string, unknown> | null = null
  let kvReadable = false
  if (env.APP_KV) {
    try {
      heartbeat = await env.APP_KV.get(SCHEDULER_HEARTBEAT_KV_KEY, 'json')
      kvReadable = true
    } catch {
      kvReadable = false
    }
  }
  return {
    tasks: (tasksRes.results || []).map(serializeScheduledTask),
    runs: (runsRes.results || []).map(serializeRun),
    reminders: await readInAppReminders(env.DB),
    status: {
      cron_expr: SCHEDULER_CRON_EXPR,
      cron_triggers_count: 1,
      mode: '单 Cron 每分钟心跳 → 查到期 next_run → Workflow 后台执行',
      timezone: 'Asia/Shanghai',
      server_time_beijing: formatEpochInTz(Math.floor(Date.now() / 1000), 'Asia/Shanghai'),
      kv_bound: Boolean(env.APP_KV),
      kv_readable: kvReadable,
      kv_heartbeat: heartbeat,
      kv_free_limits: {
        reads_per_day: 100_000,
        writes_per_day: 1_000,
        note: 'KV 仅缓存模型列表与每 15 分钟心跳快照，每天写入通常 <100 次，远低于 1,000 次上限'
      }
    }
  }
}
