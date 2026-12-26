import type { Hono } from 'hono'
import type { AppEnv } from '../app-types'
import { isValidDateKey } from '../lib/stats'
import { beijingToday, runDayReview, runSingleTradeAnalysis, runUploadNoteTask } from '../services/discipline-jobs'
import {
  cleanupStaleMaintenanceJobs,
  serializeMaintenanceJob,
  startWorkflowMaintenanceTask,
  updateMaintenanceJob,
  type MaintenanceJobKind
} from '../services/maintenance-jobs'
import { readDisciplineSettings } from '../services/discipline-settings'
import type { MaintenanceAction } from '../workflows/types'
import type { Bindings } from '../app-types'

function errorMessage(error: unknown): string {
  return String(error instanceof Error ? error.message : error).slice(0, 500)
}

export function registerBackgroundTaskRoutes(app: Hono<AppEnv>): void {
  /**
   * 全局任务中心列表：默认返回全部进行中任务 + 近 30 分钟内完成的任务（最多 40 条）。
   * ?active=1 只返回进行中任务。刷新网页后前端从这里恢复所有仍在跑的后台任务。
   */
  app.get('/api/maintenance-jobs', async (c) => {
    await cleanupStaleMaintenanceJobs(c.env.DB)
    const activeOnly = c.req.query('active') === '1'
    const limit = Math.max(1, Math.min(80, Number.parseInt(c.req.query('limit') || '40', 10) || 40))
    const where = activeOnly
      ? "status IN ('queued','running')"
      : "status IN ('queued','running') OR updated_at >= datetime('now','-30 minutes')"
    const rows = await c.env.DB.prepare(
      `SELECT * FROM maintenance_jobs WHERE ${where}
       ORDER BY CASE WHEN status IN ('queued','running') THEN 0 ELSE 1 END, updated_at DESC LIMIT ?`
    )
      .bind(limit)
      .all<any>()
    return c.json({ jobs: rows.results.map((row) => serializeMaintenanceJob(row)) }, 200, {
      'Cache-Control': 'no-store'
    })
  })

  const startDayReview = async (c: any) => {
    const env = c.env as Bindings
    const settings = await readDisciplineSettings(env.DB)
    if (!settings.ai_review_enabled) return c.json({ error: 'AI 纪律复盘已在「设置 → 纪律复盘」中关闭' }, 403)
    const body = (await c.req.json().catch(() => ({}))) as { date?: string }
    const date = String(body.date || beijingToday())
    if (!isValidDateKey(date)) return c.json({ error: 'date 必须是有效的 YYYY-MM-DD 日期' }, 400)
    if (date > beijingToday()) return c.json({ error: '不能分析未来日期' }, 400)
    const hasTrade = await env.DB.prepare('SELECT id FROM trades WHERE substr(entry_time,1,10)=? LIMIT 1')
      .bind(date)
      .first()
    if (!hasTrade) return c.json({ error: '这一天没有交易记录，无法进行纪律复盘' }, 400)

    const started = await startWorkflowMaintenanceTask(c, {
      kind: 'discipline_review',
      action: 'discipline_review',
      targetId: date,
      dedupeKey: `discipline_review:${date}`,
      stage: '排队中',
      meta: { date, label: `AI 纪律复盘 · ${date}` },
      params: { date },
      runInline: async (jobId) => {
        try {
          await runDayReview(env, date, { jobId })
        } catch (error) {
          await updateMaintenanceJob(env, jobId, 'failed', { stage: '失败', error: errorMessage(error) })
          throw error
        }
      }
    })
    return c.json(started, 202)
  }

  const startSingleAnalysis = async (c: any) => {
    const env = c.env as Bindings
    const body = (await c.req.json().catch(() => ({}))) as { trade_id?: number }
    const tradeId = Number(body.trade_id)
    if (!Number.isInteger(tradeId) || tradeId <= 0) return c.json({ error: 'trade_id 无效' }, 400)
    const settings = await readDisciplineSettings(env.DB)
    if (!settings.single_analysis_enabled) {
      return c.json({ error: '单笔立即分析已在「设置 → 纪律复盘」中关闭' }, 403)
    }
    const trade = await env.DB.prepare('SELECT id,symbol,entry_time FROM trades WHERE id=?')
      .bind(tradeId)
      .first<{ id: number; symbol: string; entry_time: string }>()
    if (!trade) return c.json({ error: '交易不存在' }, 404)
    const date = String(trade.entry_time || '').slice(0, 10)

    const started = await startWorkflowMaintenanceTask(c, {
      kind: 'discipline_single_analysis',
      action: 'discipline_single_analysis',
      targetId: String(tradeId),
      dedupeKey: `discipline_single:${tradeId}`,
      stage: '排队中',
      meta: {
        trade_id: tradeId,
        date,
        symbol: trade.symbol,
        label: `单笔 AI 分析 · ${trade.symbol || ''} #${tradeId}`
      },
      params: { tradeId },
      runInline: async (jobId) => {
        try {
          await runSingleTradeAnalysis(env, tradeId, { jobId })
        } catch (error) {
          await updateMaintenanceJob(env, jobId, 'failed', { stage: '失败', error: errorMessage(error) })
          throw error
        }
      }
    })
    return c.json(started, 202)
  }

  const startUploadNote = async (c: any) => {
    const env = c.env as Bindings
    const body = (await c.req.json().catch(() => ({}))) as { date?: string }
    const date = String(body.date || '')
    if (!isValidDateKey(date)) return c.json({ error: '日期格式无效' }, 400)
    const existing = await env.DB.prepare('SELECT note_memo_id FROM discipline_reviews WHERE trade_date=?')
      .bind(date)
      .first<{ note_memo_id: string | null }>()
    if (!existing) return c.json({ error: '请先生成这一天的复盘' }, 404)
    if (existing.note_memo_id) {
      return c.json({
        job_id: null,
        status: 'completed',
        deduped: false,
        already: true,
        note_memo_id: existing.note_memo_id
      })
    }

    const started = await startWorkflowMaintenanceTask(c, {
      kind: 'discipline_upload_note' as MaintenanceJobKind,
      action: 'discipline_upload_note' as MaintenanceAction,
      targetId: date,
      dedupeKey: `discipline_upload_note:${date}`,
      stage: '排队中',
      meta: { date, label: `YAF 笔记上传 · ${date}` },
      params: { date },
      runInline: async (jobId) => {
        try {
          await runUploadNoteTask(env, date, { jobId })
        } catch (error) {
          await updateMaintenanceJob(env, jobId, 'failed', { stage: '失败', error: errorMessage(error) })
          throw error
        }
      }
    })
    return c.json(started, 202)
  }

  app.post('/api/background-tasks/discipline-review', startDayReview)
  app.post('/api/background-tasks/single-analysis', startSingleAnalysis)
  app.post('/api/background-tasks/upload-note', startUploadNote)
}
