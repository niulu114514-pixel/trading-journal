import type { WorkflowStep } from 'cloudflare:workers'
import type { Bindings } from '../app-types'
import { formatBeijingTimestamp } from '../lib/discipline'
import { getAllConfig } from './config'
import { runDayReview, hasRealAiReview } from './discipline-jobs'
import { readDisciplineSettings } from './discipline-settings'
import { readAiUsageSummary } from './ai-usage'
import { appendInAppReminder } from './in-app-reminders'
import { createMaintenanceJob, findActiveJobByDedupe } from './maintenance-jobs'

/**
 * 由 routes/backups.ts 注入的备份执行闭包（避免 service <-> route 循环依赖）。
 * 备份的 SQL、分块上传、校验、保留策略与 GC 全部复用原 BackupWorkflow 同一套实现。
 */
export interface SchedulerBackupRunner {
  runBackupWithGc: (
    env: Bindings,
    step: WorkflowStep | undefined,
    input: { backupId: string; labelPrefix: string; retention: number; runGc: boolean }
  ) => Promise<{ row_count: number; table_count: number; verified: boolean; gc_removed?: number; label: string }>
}

type StepLike = Pick<WorkflowStep, 'do'> | undefined

function stepDo<T>(step: StepLike, name: string, config: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  if (step) return (step.do as any)(name, config as any, fn)
  return fn()
}

function beijingDateKeyOf(epochMs: number): string {
  return new Date(epochMs + 8 * 3600_000).toISOString().slice(0, 10)
}

function shiftDateKey(key: string, delta: number): string {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10)
}

async function finalizeRun(
  db: D1Database,
  run: { id: string; task_id: string; scheduled_for: number },
  status: 'completed' | 'failed' | 'skipped',
  detail: string
): Promise<void> {
  const detailClean = String(detail || '').slice(0, 400)
  await db.batch([
    db
      .prepare("UPDATE scheduled_task_runs SET status=?, detail=?, completed_at=datetime('now') WHERE id=?")
      .bind(status, detailClean, run.id),
    db
      .prepare(
        "UPDATE scheduled_tasks SET last_status=?, last_detail=?, last_run=?, updated_at=datetime('now') WHERE id=?"
      )
      .bind(status, detailClean, run.scheduled_for, run.task_id)
  ])
}

/**
 * 执行单次定时任务运行记录：由 Workflow 分支（带 step）或内联降级（不带 step）调用。
 * 所有异常在内部捕获并落 failed 状态，绝不向外抛出触发 Workflow 整体重跑导致重复备份。
 */
export async function executeScheduledTaskRun(
  env: Bindings,
  runId: string,
  step?: WorkflowStep,
  backupRunner?: SchedulerBackupRunner
): Promise<{ status: string; detail: string }> {
  const run = await env.DB.prepare('SELECT * FROM scheduled_task_runs WHERE id=?')
    .bind(runId)
    .first<Record<string, any>>()
  if (!run) return { status: 'missing', detail: '运行记录不存在' }
  if (run.status === 'completed' || run.status === 'skipped') {
    return { status: String(run.status), detail: String(run.detail || '') }
  }

  let snapshot: { type?: string; name?: string; params?: Record<string, any> } = {}
  try {
    snapshot = JSON.parse(String(run.snapshot_json || '{}'))
  } catch {
    snapshot = {}
  }
  let type = String(snapshot.type || run.task_type || '')
  let params = snapshot.params || {}
  let name = String(snapshot.name || run.task_name || '')
  if (!type || !snapshot.type) {
    const taskRow = await env.DB.prepare('SELECT * FROM scheduled_tasks WHERE id=?')
      .bind(run.task_id)
      .first<Record<string, any>>()
    if (taskRow) {
      type = String(taskRow.type)
      name = String(taskRow.name)
      try {
        params = JSON.parse(String(taskRow.params_json || '{}'))
      } catch {
        params = {}
      }
    }
  }

  await stepDo(step, '定时任务-标记运行中', { retries: { limit: 2, delay: '1 seconds' } }, async () => {
    await env.DB.prepare("UPDATE scheduled_task_runs SET status='running' WHERE id=?").bind(runId).run()
    await env.DB.prepare("UPDATE scheduled_tasks SET last_status='running', last_detail='正在执行…' WHERE id=?")
      .bind(run.task_id)
      .run()
    return true
  })

  try {
    if (type === 'backup') {
      if (!backupRunner) throw new Error('备份执行器未就绪')
      const backupId = runId
      const labelPrefix = run.trigger_kind === 'cron' ? '定时备份' : '手动备份（定时任务）'
      const retention = Math.min(30, Math.max(1, Number(params.retention || 7)))
      const runGc = params.run_gc !== false
      const result = await backupRunner.runBackupWithGc(env, step, { backupId, labelPrefix, retention, runGc })
      const detail = `完整备份并校验通过（${result.row_count} 行、${result.table_count} 张表）${runGc ? `，对象回收清理 ${result.gc_removed ?? 0} 个` : ''}`
      await stepDo(step, '定时备份-写回运行结果', { retries: { limit: 2, delay: '1 seconds' } }, async () =>
        finalizeRun(
          env.DB,
          { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
          'completed',
          detail
        )
      )
      return { status: 'completed', detail }
    }

    if (type === 'discipline_review') {
      const settings = await readDisciplineSettings(env.DB)
      if (!settings.ai_review_enabled) {
        const detail = 'AI 纪律复盘已在「设置 → 纪律复盘」中关闭，本次跳过'
        await finalizeRun(
          env.DB,
          { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
          'skipped',
          detail
        )
        return { status: 'skipped', detail }
      }

      const refMs = run.trigger_kind === 'cron' ? Number(run.scheduled_for) * 1000 : Date.now()
      const todayKey = beijingDateKeyOf(refMs)
      const date = params.date_mode === 'today' ? todayKey : shiftDateKey(todayKey, -1)

      if (params.skip_existing !== false) {
        const existing = await env.DB.prepare('SELECT * FROM discipline_reviews WHERE trade_date=?')
          .bind(date)
          .first<any>()
        // 已有真实 AI 复盘才跳过；若之前留的是规则兜底或单笔占位，自动复盘会覆盖为正式 AI 复盘
        if (existing && hasRealAiReview(existing)) {
          const detail = `${date} 已有 AI 复盘，按「跳过已有」规则未重复生成`
          await finalizeRun(
            env.DB,
            { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
            'skipped',
            detail
          )
          return { status: 'skipped', detail }
        }
      }

      const neuronGuard = Number(params.neuron_guard ?? 6000)
      if (neuronGuard > 0) {
        const usage = await readAiUsageSummary(env.DB)
        if (Number(usage.today.neurons || 0) >= neuronGuard) {
          const detail = `今日 CF Neurons 已用 ${usage.today.neurons}，达到保护阈值 ${neuronGuard}，本次跳过`
          await finalizeRun(
            env.DB,
            { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
            'skipped',
            detail
          )
          return { status: 'skipped', detail }
        }
      }

      const hasTrade = await env.DB.prepare('SELECT id FROM trades WHERE substr(entry_time,1,10)=? LIMIT 1')
        .bind(date)
        .first()
      if (!hasTrade) {
        const detail = `${date} 没有交易记录，无需 AI 复盘`
        await finalizeRun(
          env.DB,
          { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
          'skipped',
          detail
        )
        return { status: 'skipped', detail }
      }

      // 在右下角后台任务中心同步登记一条 discipline_review 任务，复用同一日去重键避免与手动点击重复并发。
      const dedupeKey = `discipline_review:${date}`
      const active = await findActiveJobByDedupe(env.DB, dedupeKey)
      if (active && active.id !== runId) {
        const detail = `${date} 已有正在进行的 AI 复盘任务（任务中心可查看），本次跳过`
        await finalizeRun(
          env.DB,
          { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
          'skipped',
          detail
        )
        return { status: 'skipped', detail }
      }
      try {
        await createMaintenanceJob(env, 'discipline_review', date, {
          id: runId,
          stage: '定时 AI 复盘排队中',
          meta: { date, label: `定时 AI 纪律复盘 · ${date}`, scheduled: true, scheduled_run_id: runId },
          dedupeKey
        })
      } catch (e) {
        if (!/UNIQUE|constraint/i.test(String((e as Error)?.message || e))) throw e
      }

      const review = await runDayReview(env, date, { jobId: runId, ...(step ? { step } : {}) })
      const detail = `AI 复盘完成（${date}）：评级 ${review.verdict || '—'}，模型 ${review.model || '—'}${review.is_fallback ? '（规则兜底）' : ''}`
      await finalizeRun(
        env.DB,
        { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
        'completed',
        detail
      )
      return { status: 'completed', detail }
    }

    if (type === 'reminder') {
      const beijingNow = formatBeijingTimestamp(new Date().toISOString())
      const dateText = beijingNow.slice(0, 10)
      const timeText = beijingNow.slice(11)
      const replaceVars = (s: string) =>
        String(s || '')
          .replace(/\{\{date\}\}/g, dateText)
          .replace(/\{\{time\}\}/g, timeText)
          .replace(/\{\{datetime\}\}/g, beijingNow)

      const title = replaceVars(params.title || name) || name
      const body = replaceVars(params.body || '')
      const channelNotes: string[] = []

      await stepDo(
        step,
        '定时提醒-写入站内消息',
        { retries: { limit: 2, delay: '1 seconds' }, timeout: '1 minute' },
        async () => {
          await appendInAppReminder(env.DB, {
            id: runId,
            title,
            body,
            task_name: name,
            created_at: beijingNow
          })
          return true
        }
      )
      channelNotes.push('已写入站内提醒')

      if (params.notify_telegram) {
        const config = await getAllConfig(env.DB, env.CONFIG_ENCRYPTION_KEY || '')
        const botToken = String(config.tg_bot_token || '').trim()
        const chatId = String(config.tg_chat_id || '').trim()
        if (!botToken || !chatId) {
          channelNotes.push('Telegram 未配置 Token/Chat ID，未推送')
        } else {
          try {
            const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: chatId,
                text: `🔔 ${title}${body ? `\n${body}` : ''}\n时间：${beijingNow}`
              }),
              signal: AbortSignal.timeout(15_000)
            })
            const data: any = await res.json().catch(() => ({}))
            if (res.ok && data.ok) channelNotes.push('Telegram 推送成功')
            else channelNotes.push(`Telegram 推送失败：${String(data.description || res.status).slice(0, 80)}`)
          } catch (e) {
            channelNotes.push(`Telegram 推送异常：${String((e as Error)?.message || e).slice(0, 60)}`)
          }
        }
      }

      if (params.webhook_url) {
        try {
          const res = await fetch(String(params.webhook_url), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title,
              body,
              time: beijingNow,
              task_id: run.task_id,
              task_name: name,
              source: 'trading-journal'
            }),
            signal: AbortSignal.timeout(15_000)
          })
          if (res.ok) channelNotes.push(`Webhook 推送成功（HTTP ${res.status}）`)
          else channelNotes.push(`Webhook 返回 HTTP ${res.status}`)
        } catch (e) {
          channelNotes.push(`Webhook 异常：${String((e as Error)?.message || e).slice(0, 60)}`)
        }
      }

      // 外部推送若全部失败（且用户勾选了外部渠道），状态标 failed 方便一眼发现，但站内提醒已留存。
      const externalRequested = Boolean(params.notify_telegram || params.webhook_url)
      const externalOk =
        (!params.notify_telegram || channelNotes.some((n) => n === 'Telegram 推送成功')) &&
        (!params.webhook_url || channelNotes.some((n) => n.startsWith('Webhook 推送成功')))
      const status = externalRequested && !externalOk ? 'failed' : 'completed'
      const detail = `${beijingNow} ｜ ${channelNotes.join('；')}`

      await stepDo(step, '定时提醒-写回运行结果', { retries: { limit: 2, delay: '1 seconds' } }, async () =>
        finalizeRun(
          env.DB,
          { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
          status,
          detail
        )
      )
      return { status, detail }
    }

    throw new Error(`未知的定时任务类型：${type}`)
  } catch (error) {
    const detail = `执行失败：${String(error instanceof Error ? error.message : error).slice(0, 240)}`
    try {
      await env.DB.prepare(
        "UPDATE maintenance_jobs SET status='failed', stage='失败', error=?, updated_at=datetime('now'), completed_at=datetime('now') WHERE id=? AND kind='discipline_review' AND status IN ('queued','running')"
      )
        .bind(detail, runId)
        .run()
      await finalizeRun(
        env.DB,
        { id: runId, task_id: run.task_id, scheduled_for: Number(run.scheduled_for) },
        'failed',
        detail
      )
    } catch {
      /* 兜底落库失败不再抛出 */
    }
    return { status: 'failed', detail }
  }
}
