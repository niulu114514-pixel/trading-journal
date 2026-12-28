import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSchedulerBackupRunner } from '../src/routes/backups'
import { readDisciplineSettings } from '../src/services/discipline-settings'
import {
  BUILTIN_AI_ID,
  BUILTIN_BACKUP_ID,
  resetSchedulerModuleState,
  runSchedulerTick,
  getSchedulerOverview
} from '../src/services/scheduler'
import { BACKUP_TABLES } from '../src/lib/backup-format'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

async function setupOwner(): Promise<string> {
  const res = await SELF.fetch('https://example.com/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'strong-passphrase', setup_token: 'test-setup-token' })
  })
  expect(res.status).toBe(201)
  return res.headers.get('set-cookie')?.split(';')[0] || ''
}

function beijingToday(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
}
function beijingYesterday(): string {
  return new Date(Date.now() + 8 * 3600_000 - 86_400_000).toISOString().slice(0, 10)
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM scheduled_task_runs'),
    env.DB.prepare('DELETE FROM scheduled_tasks'),
    env.DB.prepare('DELETE FROM maintenance_jobs'),
    env.DB.prepare('DELETE FROM backups'),
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare('DELETE FROM discipline_reviews'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare(
      "DELETE FROM app_config WHERE config_key IN ('scheduler_builtin_seeded','in_app_reminders','discipline_settings','discipline_ai_usage')"
    )
  ])
  resetSchedulerModuleState()
  delete (env as any).AI
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('统一调度器（单 Cron 多任务）', () => {
  it('seeds default daily 02:00 backup & AI review, and syncs auto_daily_review_enabled both ways', async () => {
    expect((await SELF.fetch('https://example.com/api/scheduler/overview')).status).toBe(401)
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    const ov = await (await SELF.fetch('https://example.com/api/scheduler/overview', { headers })).json<any>()
    expect(ov.status.cron_expr).toBe('* * * * *')
    expect(ov.status.cron_triggers_count).toBe(1)
    expect(ov.status.kv_bound).toBe(true)

    const backupTask = ov.tasks.find((t: any) => t.id === BUILTIN_BACKUP_ID)
    expect(backupTask.enabled).toBe(true)
    expect(backupTask.schedule_text).toContain('每天 02:00')
    expect(backupTask.next_run_text).toMatch(/02:00:00$/)
    expect(backupTask.next_run).toBeGreaterThan(Math.floor(Date.now() / 1000))

    // 内置 AI 复盘默认关闭（与 discipline_settings 默认一致）
    const aiTask = ov.tasks.find((t: any) => t.id === BUILTIN_AI_ID)
    expect(aiTask.enabled).toBe(false)

    // 调度器侧开启 -> discipline_settings.auto_daily_review_enabled 同步为 true
    await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_AI_ID}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ enabled: true })
    })
    expect((await readDisciplineSettings(env.DB)).auto_daily_review_enabled).toBe(true)

    // 纪律设置侧关闭 -> 调度器任务同步停用且 next_run=null
    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ auto_daily_review_enabled: false })
    })
    const ov2 = await (await SELF.fetch('https://example.com/api/scheduler/overview', { headers })).json<any>()
    const aiTask2 = ov2.tasks.find((t: any) => t.id === BUILTIN_AI_ID)
    expect(aiTask2.enabled).toBe(false)
    expect(aiTask2.next_run).toBeNull()

    // 调度器侧再开启并改时间为 03:15，discipline_settings 同步开启
    const putCustom = await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_AI_ID}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ enabled: true, cron_expr: '15 3 * * *', params: { date_mode: 'yesterday' } })
    })
    expect(putCustom.status).toBe(200)
    expect((await readDisciplineSettings(env.DB)).auto_daily_review_enabled).toBe(true)
    const ov3 = await (await SELF.fetch('https://example.com/api/scheduler/overview', { headers })).json<any>()
    const aiTask3 = ov3.tasks.find((t: any) => t.id === BUILTIN_AI_ID)
    expect(aiTask3.next_run_text).toMatch(/03:15:00$/)
    expect(aiTask3.params.date_mode).toBe('yesterday')
  })

  it('supports CRUD + live schedule preview with Chinese validation errors', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    const prevOk = await SELF.fetch('https://example.com/api/scheduler/preview', {
      method: 'POST',
      headers,
      body: JSON.stringify({ schedule_type: 'cron', cron_expr: '45 5 * * 1,3', timezone: 'Asia/Shanghai' })
    })
    expect(prevOk.status).toBe(200)
    const prevBody = await prevOk.json<any>()
    expect(prevBody.schedule_text).toContain('周一、三')
    expect(prevBody.next_runs_text).toHaveLength(3)
    expect(prevBody.next_runs_text[0]).toMatch(/05:45:00$/)

    const prevBad = await SELF.fetch('https://example.com/api/scheduler/preview', {
      method: 'POST',
      headers,
      body: JSON.stringify({ schedule_type: 'cron', cron_expr: '99 * * * *' })
    })
    expect(prevBad.status).toBe(400)
    expect((await prevBad.json<any>()).error).toContain('超出范围')

    const create = await SELF.fetch('https://example.com/api/scheduler/tasks', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'reminder',
        name: '喝水提醒',
        schedule_type: 'interval',
        interval_unit: 'minute',
        interval_value: 45,
        params: { title: '喝水', body: '起来活动一下' }
      })
    })
    expect(create.status).toBe(201)
    const task = (await create.json<any>()).task
    expect(task.schedule_text).toBe('每 45 分钟')
    expect(task.enabled).toBe(true)

    const del = await SELF.fetch(`https://example.com/api/scheduler/tasks/${task.id}`, { method: 'DELETE', headers })
    expect(del.status).toBe(200)
    const afterDel = await (await SELF.fetch('https://example.com/api/scheduler/overview', { headers })).json<any>()
    expect(afterDel.tasks.some((t: any) => t.id === task.id)).toBe(false)
  })

  it('Cron tick atomically claims each scheduled slot (UNIQUE run_key prevents duplicate firing even on retry tick)', async () => {
    await setupOwner()
    const nowSec = Math.floor(Date.now() / 1000)
    const taskId = 'cron-dedupe-reminder'
    await env.DB.prepare(
      `INSERT INTO scheduled_tasks (id,type,name,enabled,builtin,schedule_type,cron_expr,timezone,params_json,next_run)
       VALUES (?, 'reminder', '防重测试提醒', 1, 0, 'cron', '* * * * *', 'Asia/Shanghai', ?, ?)`
    )
      .bind(
        taskId,
        JSON.stringify({ title: '整点提醒', body: '现在是 {{time}}', notify_telegram: false, webhook_url: '' }),
        nowSec - 20
      )
      .run()

    const now = new Date(Math.floor(Date.now() / 1000) * 1000)
    const pending: Promise<unknown>[] = []
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        pending.push(p)
      }
    } as unknown as ExecutionContext

    const r1 = await runSchedulerTick(env, ctx, now, getSchedulerBackupRunner())
    await Promise.all(pending.splice(0))
    expect(r1.dispatched).toBe(1)
    expect(r1.due).toBe(1)

    let runs = await env.DB.prepare('SELECT * FROM scheduled_task_runs WHERE task_id=?').bind(taskId).all<any>()
    expect(runs.results).toHaveLength(1)
    expect(runs.results[0].status).toBe('completed')

    // 人为把 next_run 拨回同一排期槽位再触发一次：run_key UNIQUE 原子占位必须拦截重复执行！
    await env.DB.prepare('UPDATE scheduled_tasks SET next_run=? WHERE id=?')
      .bind(runs.results[0].scheduled_for, taskId)
      .run()
    await runSchedulerTick(env, ctx, now, getSchedulerBackupRunner())
    await Promise.all(pending.splice(0))
    runs = await env.DB.prepare('SELECT * FROM scheduled_task_runs WHERE task_id=?').bind(taskId).all<any>()
    expect(runs.results).toHaveLength(1)

    // 站内提醒写入且 {{time}} 已被替换
    const ov = await getSchedulerOverview(env)
    expect(ov.reminders.length).toBe(1)
    expect(ov.reminders[0].title).toBe('整点提醒')
    expect(ov.reminders[0].body).not.toContain('{{time}}')
  })

  it('once tasks fire at most once via cron and manual run endpoint works for reminders with Webhook', async () => {
    await setupOwner()
    const nowSec = Math.floor(Date.now() / 1000)
    await env.DB.prepare(
      `INSERT INTO scheduled_tasks (id,type,name,enabled,builtin,schedule_type,run_at,timezone,params_json,next_run)
       VALUES ('once-reminder', 'reminder', '单次提醒', 1, 0, 'once', ?, 'Asia/Shanghai', ?, ?)`
    )
      .bind(
        nowSec - 5,
        JSON.stringify({
          title: '单次事件',
          body: '',
          notify_telegram: false,
          webhook_url: 'https://hook.example.com/push'
        }),
        nowSec - 5
      )
      .run()

    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext
    await runSchedulerTick(env, ctx, new Date(nowSec * 1000), getSchedulerBackupRunner())
    await Promise.all(pending.splice(0))

    const taskRow = await env.DB.prepare("SELECT next_run FROM scheduled_tasks WHERE id='once-reminder'").first<any>()
    expect(taskRow.next_run).toBeNull() // once 执行完自动取消下次排期

    // 手动立即运行走内联（测试无 BACKUP_WORKFLOW 绑定），Webhook 收到真实 POST JSON
    let webhookBody: any = null
    vi.stubGlobal('fetch', async (_url: any, init: any) => {
      webhookBody = JSON.parse(String(init.body))
      return new Response('ok', { status: 200 })
    })
    const loginRes = await SELF.fetch('https://example.com/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'strong-passphrase' })
    })
    const ch = (loginRes.headers.get('set-cookie') || '').split(';')[0]

    const manual = await SELF.fetch('https://example.com/api/scheduler/tasks/once-reminder/run', {
      method: 'POST',
      headers: { Cookie: ch }
    })
    expect(manual.status).toBe(200)
    const manualBody = await manual.json<any>()
    expect(manualBody.status).toBe('completed')
    expect(webhookBody.title).toBe('单次事件')
    expect(webhookBody.source).toBe('trading-journal')
  })

  it('runs scheduled AI review with guards (skip existing real AI review, skip no-trades) and integrates maintenance_jobs', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    const yesterday = beijingYesterday()

    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        direction: '多',
        lots: 0.1,
        entry_time: `${yesterday} 10:00:00`,
        exit_time: `${yesterday} 10:10:00`,
        return_amount: 25
      })
    })

    // 开启纪律 AI 总开关
    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ai_review_enabled: true, auto_upload_note: false })
    })

    let aiCalls = 0
    ;(env as any).AI = {
      run: async () => {
        aiCalls += 1
        return {
          response: JSON.stringify({
            summary: '定时复盘测试总结，整体执行平稳。',
            verdict: '合规',
            problems: [],
            trades: [{ trade_id: 1, verdict: 'good', issues: [], comment: '本笔持仓 10分钟00秒，按计划止盈离场。' }],
            tomorrow_rules: ['每10分钟最多开2笔，超出暂停20分钟'],
            cooling_line: '稳住节奏。'
          })
        }
      }
    }

    await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_AI_ID}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ params: { date_mode: 'yesterday', skip_existing: true, neuron_guard: 6000 } })
    })

    const r1 = await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_AI_ID}/run`, {
      method: 'POST',
      headers
    })
    expect(r1.status).toBe(200)
    expect((await r1.json<any>()).status).toBe('completed')
    expect(aiCalls).toBeGreaterThan(0)

    const reviewRow = await env.DB.prepare('SELECT * FROM discipline_reviews WHERE trade_date=?')
      .bind(yesterday)
      .first<any>()
    expect(reviewRow).toBeTruthy()
    expect(reviewRow.verdict).toBe('合规')

    const jobRow = await env.DB.prepare(
      'SELECT kind,status FROM maintenance_jobs WHERE kind=? ORDER BY created_at DESC LIMIT 1'
    )
      .bind('discipline_review')
      .first<any>()
    expect(jobRow.status).toBe('completed')

    // 第二次手动触发：已有真实 AI 复盘 -> 跳过且不消耗 AI 调用
    aiCalls = 0
    const r2 = await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_AI_ID}/run`, {
      method: 'POST',
      headers
    })
    expect((await r2.json<any>()).status).toBe('skipped')
    expect(aiCalls).toBe(0)

    // 无交易日不触发 AI
    await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_AI_ID}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ params: { date_mode: 'yesterday' } })
    })
    // 直接构造 date_mode=today 的空日期测试无交易跳过：建一条临时 today 任务且清空当日
    await env.DB.prepare('DELETE FROM trades WHERE substr(entry_time,1,10)=?').bind(beijingToday()).run()
    await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_AI_ID}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ params: { date_mode: 'today', skip_existing: true } })
    })
    await env.DB.prepare('DELETE FROM discipline_reviews WHERE trade_date=?').bind(beijingToday()).run()
    const r3 = await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_AI_ID}/run`, {
      method: 'POST',
      headers
    })
    expect((await r3.json<any>()).status).toBe('skipped')
    expect(aiCalls).toBe(0)
  })

  it('runs scheduled backup task end-to-end inline and backs up scheduled_tasks table', async () => {
    const cookie = await setupOwner()
    const res = await SELF.fetch(`https://example.com/api/scheduler/tasks/${BUILTIN_BACKUP_ID}/run`, {
      method: 'POST',
      headers: { Cookie: cookie }
    })
    expect(res.status).toBe(200)
    const body = await res.json<any>()
    expect(body.status).toBe('completed')

    const backup = await env.DB.prepare('SELECT * FROM backups ORDER BY created_at DESC LIMIT 1').first<any>()
    expect(backup.status).toBe('completed')
    expect(backup.id).toBe(body.run_id)
    expect(Number(backup.table_count)).toBe(BACKUP_TABLES.length)
    expect(BACKUP_TABLES).toContain('scheduled_tasks')
  })
})
