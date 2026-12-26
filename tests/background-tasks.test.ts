import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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

let savedAi: unknown
beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  savedAi = (env as any).AI
  await env.DB.batch([
    env.DB.prepare('DELETE FROM maintenance_jobs'),
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare('DELETE FROM discipline_reviews'),
    env.DB.prepare('DELETE FROM discipline_memories'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare("DELETE FROM app_config WHERE config_key IN ('discipline_settings','discipline_ai_usage')")
  ])
})

afterEach(() => {
  ;(env as any).AI = savedAi
})

describe('global background tasks and task center endpoints', () => {
  it('requires login for maintenance job list', async () => {
    await setupOwner()
    const res = await SELF.fetch('https://example.com/api/maintenance-jobs')
    expect(res.status).toBe(401)
  })

  it('reuses active dedupe job without extra AI calls and runs single analysis once after completion', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    const tRes = await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: '2026-12-24 02:08:45',
        direction: '多',
        lots: 0.05,
        entry_price: 3620.73,
        exit_price: 3618.87,
        return_amount: -9.3
      })
    })
    const trade = await tRes.json<any>()
    const tradeId = Number(trade.id)

    // 预先放入一个正在运行的同去重键任务 -> 前端重复点击直接复用，不触发 AI。
    const existingJobId = crypto.randomUUID()
    await env.DB.prepare(
      `INSERT INTO maintenance_jobs (id,kind,target_id,status,stage,dedupe_key) VALUES (?,?,?,?,?,?)`
    )
      .bind(
        existingJobId,
        'discipline_single_analysis',
        String(tradeId),
        'running',
        'AI 分析中',
        `discipline_single:${tradeId}`
      )
      .run()

    let aiCalls = 0
    ;(env as any).AI = {
      run: async () => {
        aiCalls += 1
        return {
          response: JSON.stringify({
            verdict: 'mistake',
            issues: ['追单急', '持仓短'],
            comment: '入场后很快离场，属于冲动追单。'
          }),
          usage: { prompt_tokens: 600, completion_tokens: 90 }
        }
      }
    }

    const d1 = await (
      await SELF.fetch('https://example.com/api/background-tasks/single-analysis', {
        method: 'POST',
        headers,
        body: JSON.stringify({ trade_id: tradeId })
      })
    ).json<any>()
    expect(d1.deduped).toBe(true)
    expect(d1.job_id).toBe(existingJobId)
    expect(aiCalls).toBe(0)

    // 列表接口 active=1 能看到该进行中任务并包含解析后的 meta
    const activeList = await (
      await SELF.fetch('https://example.com/api/maintenance-jobs?active=1', { headers })
    ).json<any>()
    const found = activeList.jobs.find((j: any) => j.id === existingJobId)
    expect(found).toBeTruthy()
    expect(found.stage).toBe('AI 分析中')
    expect(found.meta).toBeTypeOf('object')

    // 把旧任务标记完成后再次发起 -> 真正执行一次并合并进复盘、不动 YAF 字段
    await env.DB.prepare("UPDATE maintenance_jobs SET status='completed' WHERE id=?").bind(existingJobId).run()
    const started = await SELF.fetch('https://example.com/api/background-tasks/single-analysis', {
      method: 'POST',
      headers,
      body: JSON.stringify({ trade_id: tradeId })
    })
    expect(started.status).toBe(202)
    const startedBody = await started.json<any>()
    expect(startedBody.job_id).not.toBe(existingJobId)
    expect(aiCalls).toBe(1)

    const detail = await (
      await SELF.fetch(`https://example.com/api/maintenance-jobs/${startedBody.job_id}`, { headers })
    ).json<any>()
    expect(detail.status).toBe('completed')
    expect(detail.result.critique.trade_id).toBe(tradeId)
    expect(detail.result.critique.verdict).toBe('mistake')

    const dayReview = await (
      await SELF.fetch(`https://example.com/api/discipline/reviews/2026-12-24?optional=1`, { headers })
    ).json<any>()
    expect(dayReview.review.trades).toHaveLength(1)
    expect(dayReview.review.trades[0].comment).toContain('冲动追单')
    expect(dayReview.note_memo_id).toBeNull()
  })

  it('runs day review background job end-to-end, persists memories and writes compact job result', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    for (const entry of ['2026-12-23 10:00:01', '2026-12-23 14:00:10']) {
      await SELF.fetch('https://example.com/api/trades', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          symbol: 'XAUUSD',
          entry_time: entry,
          exit_time: entry.slice(0, 16) + '30',
          direction: '多',
          lots: 0.1,
          return_amount: 12
        })
      })
    }

    ;(env as any).AI = {
      run: async () => ({
        response: JSON.stringify({
          summary: '后台日评已完成测试结论',
          verdict: '合规',
          problems: [
            {
              title: '节奏略急',
              severity: 'low',
              trade_ids: [],
              detail: '午间连续下单间隔偏短',
              fix: '午间强制休息十分钟'
            }
          ],
          trades: [],
          tomorrow_rules: ['不追第一根K线'],
          cooling_line: '按计划执行'
        }),
        usage: { prompt_tokens: 1200, completion_tokens: 200 }
      })
    }

    const started = await SELF.fetch('https://example.com/api/background-tasks/discipline-review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ date: '2026-12-23' })
    })
    expect(started.status).toBe(202)
    const { job_id: jobId } = await started.json<any>()

    const detail = await (
      await SELF.fetch(`https://example.com/api/maintenance-jobs/${jobId}`, { headers })
    ).json<any>()
    expect(detail.status).toBe('completed')
    expect(detail.stage).toBe('已完成')
    expect(detail.progress).toBe(100)
    expect(detail.result.verdict).toBe('合规')
    expect(detail.result).not.toHaveProperty('markdown') // 结果摘要保持轻量，列表轮询不带长文

    const review = await (
      await SELF.fetch('https://example.com/api/discipline/reviews/2026-12-23', { headers })
    ).json<any>()
    expect(review.summary).toBe('后台日评已完成测试结论')
    expect(review.review.trades.length).toBeGreaterThan(0)

    const memories = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM discipline_memories WHERE source='auto-rule' AND pinned=0 AND content GLOB '*[0-9]*'"
    ).first<any>()
    expect(Number(memories.c)).toBeGreaterThanOrEqual(1)
    // 旧式「问题标题+口号」记忆不再写入记忆库
    const legacy = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM discipline_memories WHERE source LIKE 'review:%' AND content NOT GLOB '*[0-9]*'"
    ).first<any>()
    expect(Number(legacy.c)).toBe(0)
  })

  it('enforces switches on background endpoints and clears stale active jobs blocking dedupe', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }
    await SELF.fetch('https://example.com/api/trades', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        symbol: 'XAUUSD',
        entry_time: '2026-12-22 10:00',
        direction: '多',
        lots: 0.1,
        return_amount: 5
      })
    })

    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ai_review_enabled: false })
    })
    const blocked = await SELF.fetch('https://example.com/api/background-tasks/discipline-review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ date: '2026-12-22' })
    })
    expect(blocked.status).toBe(403)
    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ai_review_enabled: true, single_analysis_enabled: false })
    })
    const blockedSingle = await SELF.fetch('https://example.com/api/background-tasks/single-analysis', {
      method: 'POST',
      headers,
      body: JSON.stringify({ trade_id: 1 })
    })
    expect(blockedSingle.status).toBe(403)
    await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ single_analysis_enabled: true })
    })

    // 40 分钟未更新的 running 任务视为中断，启动新任务时自动清理并允许重新入队。
    await env.DB.prepare(
      `INSERT INTO maintenance_jobs (id,kind,target_id,status,dedupe_key,created_at,updated_at)
       VALUES ('stale-job-1','discipline_review','2026-12-22','running','discipline_review:2026-12-22',datetime('now','-45 minutes'),datetime('now','-40 minutes'))`
    ).run()
    const restart = await SELF.fetch('https://example.com/api/background-tasks/discipline-review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ date: '2026-12-22' })
    })
    expect(restart.status).toBe(202)
    const body = await restart.json<any>()
    expect(body.deduped).toBe(false)
    expect(body.job_id).not.toBe('stale-job-1')

    const staleRow = await env.DB.prepare("SELECT status FROM maintenance_jobs WHERE id='stale-job-1'").first<any>()
    expect(staleRow.status).toBe('failed')
  })
})
