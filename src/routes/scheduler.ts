import type { Hono } from 'hono'
import type { AppEnv } from '../app-types'
import { getSchedulerBackupRunner } from './backups'
import { readInAppReminders } from '../services/in-app-reminders'
import { z } from 'zod'
import { formatBeijingTimestamp } from '../lib/discipline'
import {
  createScheduledTask,
  deleteScheduledTask,
  getSchedulerOverview,
  previewSchedule,
  triggerScheduledTaskManual,
  updateScheduledTask,
  type ScheduledTaskInput
} from '../services/scheduler'

export function registerSchedulerRoutes(app: Hono<AppEnv>): void {
  // 挂在 registerAuthRoutes 的 /api/* 鉴权之后，需登录访问。

  app.get('/api/scheduler/overview', async (c) => {
    return c.json(await getSchedulerOverview(c.env), 200, { 'Cache-Control': 'no-store' })
  })

  app.get('/api/scheduler/reminders', async (c) => {
    return c.json({ reminders: await readInAppReminders(c.env.DB) }, 200, { 'Cache-Control': 'no-store' })
  })

  app.get('/api/scheduler/runs', async (c) => {
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') || 50) || 50))
    const rows = await c.env.DB.prepare('SELECT * FROM scheduled_task_runs ORDER BY created_at DESC, id DESC LIMIT ?')
      .bind(limit)
      .all<Record<string, any>>()
    return c.json(
      {
        runs: (rows.results || []).map((r) => ({
          id: r.id,
          task_id: r.task_id,
          task_name: r.task_name,
          task_type: r.task_type,
          trigger_kind: r.trigger_kind,
          scheduled_for_text: formatBeijingTimestamp(String(r.created_at || '')),
          status: r.status,
          detail: r.detail,
          created_at: formatBeijingTimestamp(r.created_at),
          completed_at: r.completed_at ? formatBeijingTimestamp(r.completed_at) : null
        }))
      },
      200,
      { 'Cache-Control': 'no-store' }
    )
  })

  app.post('/api/scheduler/preview', async (c) => {
    const raw = await c.req.json().catch(() => ({}))
    try {
      return c.json(previewSchedule((raw || {}) as ScheduledTaskInput))
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '时间规则无效' }, 400)
    }
  })

  app.post('/api/scheduler/tasks', async (c) => {
    const raw = (await c.req.json().catch(() => null)) as ScheduledTaskInput | null
    if (!raw || typeof raw !== 'object') return c.json({ error: '参数不能为空' }, 400)
    try {
      const row = await createScheduledTask(c.env.DB, raw)
      const overview = await getSchedulerOverview(c.env)
      const created = overview.tasks.find((t) => t.id === row.id)
      return c.json({ task: created, tasks: overview.tasks }, 201)
    } catch (error) {
      const msg =
        error instanceof z.ZodError
          ? error.issues[0]?.message || '参数无效'
          : error instanceof Error
            ? error.message
            : '创建失败'
      return c.json({ error: msg }, 400)
    }
  })

  app.put('/api/scheduler/tasks/:id', async (c) => {
    const id = c.req.param('id')
    const raw = (await c.req.json().catch(() => null)) as ScheduledTaskInput | null
    if (!raw || typeof raw !== 'object') return c.json({ error: '参数不能为空' }, 400)
    try {
      await updateScheduledTask(c.env.DB, id, raw)
      const overview = await getSchedulerOverview(c.env)
      return c.json({ tasks: overview.tasks })
    } catch (error) {
      const msg = error instanceof Error ? error.message : '更新失败'
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400)
    }
  })

  app.delete('/api/scheduler/tasks/:id', async (c) => {
    const id = c.req.param('id')
    try {
      await deleteScheduledTask(c.env.DB, id)
      const overview = await getSchedulerOverview(c.env)
      return c.json({ ok: true, tasks: overview.tasks })
    } catch (error) {
      const msg = error instanceof Error ? error.message : '删除失败'
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400)
    }
  })

  app.post('/api/scheduler/tasks/:id/run', async (c) => {
    const id = c.req.param('id')
    try {
      const result = await triggerScheduledTaskManual(c.env, id, getSchedulerBackupRunner())
      return c.json(
        result,
        result.status === 'completed' || result.status === 'failed' || result.status === 'skipped' ? 200 : 202
      )
    } catch (error) {
      const msg = error instanceof Error ? error.message : '触发失败'
      return c.json({ error: msg }, msg.includes('不存在') ? 404 : 400)
    }
  })
}
