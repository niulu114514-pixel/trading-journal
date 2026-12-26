import { applyD1Migrations, env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  AUTO_REVIEW_NEURON_GUARD,
  autoReviewTargetDate,
  cronToAutoTimeSlot,
  maybeRunScheduledDisciplineReview
} from '../src/services/discipline-cron'
import { recordAiUsage } from '../src/services/ai-usage'
import { DEFAULT_DISCIPLINE_SETTINGS, saveDisciplineSettings } from '../src/services/discipline-settings'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

function fakeCtx(): ExecutionContext {
  const pending: Promise<unknown>[] = []
  return {
    waitUntil(p: Promise<unknown>) {
      pending.push(p)
    },
    passThroughOnException() {},
    props: {}
  } as unknown as ExecutionContext
}

async function insertTradeOn(date: string) {
  await env.DB.prepare(
    "INSERT INTO trades (symbol,direction,entry_time,exit_time,lots,entry_price,exit_price,return_amount) VALUES ('XAUUSD','多',?,?,'0.1',3600,3602,20)"
  )
    .bind(`${date} 10:00:00`, `${date} 10:05:00`)
    .run()
}

describe('scheduled auto discipline review', () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
    await env.DB.batch([
      env.DB.prepare('DELETE FROM maintenance_jobs'),
      env.DB.prepare('DELETE FROM trades'),
      env.DB.prepare('DELETE FROM discipline_reviews'),
      env.DB.prepare('DELETE FROM app_config'),
      env.DB.prepare('DELETE FROM discipline_memories')
    ])
  })

  it('maps cron slots and computes Beijing target date correctly across midnight boundaries', () => {
    expect(cronToAutoTimeSlot('30 22 * * *')).toBe('06:30')
    expect(cronToAutoTimeSlot('30 15 * * *')).toBe('23:30')
    expect(cronToAutoTimeSlot('0 18 * * *')).toBeNull()
    // UTC 2026-12-26 22:30 = 北京 2026-12-27 06:30 → 复盘昨日 2026-12-26
    expect(autoReviewTargetDate(new Date('2026-12-26T22:30:00Z'), '06:30')).toBe('2026-12-26')
    // UTC 2026-12-26 15:30 = 北京 2026-12-26 23:30 → 复盘当天 2026-12-26
    expect(autoReviewTargetDate(new Date('2026-12-26T15:30:00Z'), '23:30')).toBe('2026-12-26')
  })

  it('defaults auto_daily_review_enabled to false and respects time slot, existing review and empty-day skips', async () => {
    expect(DEFAULT_DISCIPLINE_SETTINGS.auto_daily_review_enabled).toBe(false)
    expect(DEFAULT_DISCIPLINE_SETTINGS.auto_mistake_tags_enabled).toBe(true)
    expect(DEFAULT_DISCIPLINE_SETTINGS.rule_check_enabled).toBe(true)
    expect(DEFAULT_DISCIPLINE_SETTINGS.trade_reminder_enabled).toBe(true)

    const cron = '30 22 * * *'
    const at = new Date('2026-12-26T22:30:00Z') // 目标日 2026-12-26

    // 1. 默认关闭
    const disabled = await maybeRunScheduledDisciplineReview(env as never, fakeCtx(), cron, at)
    expect(disabled).toEqual({ started: false, reason: 'disabled' })

    // 2. 开启自动复盘后，不匹配的时间槽不触发
    await saveDisciplineSettings(env.DB, { auto_daily_review_enabled: true, auto_daily_review_time: '06:30' })
    const mismatch = await maybeRunScheduledDisciplineReview(env as never, fakeCtx(), '30 15 * * *', at)
    expect(mismatch).toEqual({ started: false, reason: 'slot_mismatch' })

    // 3. 目标日没有交易
    const noTrade = await maybeRunScheduledDisciplineReview(env as never, fakeCtx(), cron, at)
    expect(noTrade).toMatchObject({ started: false, reason: 'no_trades', date: '2026-12-26' })

    // 4. 目标日已有复盘则跳过（不覆盖已有复盘和笔记）
    await insertTradeOn('2026-12-26')
    await env.DB.prepare(
      "INSERT INTO discipline_reviews (trade_date,status,summary,verdict,review_json,markdown) VALUES ('2026-12-26','completed','已有复盘','合规','{}','# 已有')"
    ).run()
    const exists = await maybeRunScheduledDisciplineReview(env as never, fakeCtx(), cron, at)
    expect(exists).toMatchObject({ started: false, reason: 'already_exists' })
  })

  it('skips when daily Neurons usage hits quota guard and persists new settings via HTTP routes', async () => {
    await saveDisciplineSettings(env.DB, { auto_daily_review_enabled: true, auto_daily_review_time: '06:30' })
    await insertTradeOn('2026-12-26')
    await recordAiUsage(env.DB, {
      model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      tokensIn: 1000,
      tokensOut: 1000,
      neurons: AUTO_REVIEW_NEURON_GUARD,
      success: true,
      estimated: false
    })
    const guarded = await maybeRunScheduledDisciplineReview(
      env as never,
      fakeCtx(),
      '30 22 * * *',
      new Date('2026-12-26T22:30:00Z')
    )
    expect(guarded).toMatchObject({ started: false, reason: 'quota_guard' })
  })

  it('reads/writes reminder and new discipline settings via authenticated HTTP endpoints', async () => {
    // 直接验证路由逻辑（通过 SELF 需登录 cookie，这里先 setup owner）
    const { SELF } = await import('cloudflare:test')
    const setup = await SELF.fetch('https://example.com/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'strong-passphrase', setup_token: 'test-setup-token' })
    })
    const cookie = setup.headers.get('set-cookie')?.split(';')[0] || ''
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    // 初始提醒为空但开关开启
    const r0 = await SELF.fetch('https://example.com/api/discipline/reminder', { headers })
    expect(r0.status).toBe(200)
    expect(await r0.json()).toMatchObject({ enabled: true, rules: [] })

    await env.DB.prepare(
      "INSERT INTO discipline_reviews (trade_date,status,summary,verdict,review_json,markdown) VALUES ('2026-12-25','completed','日评','一般',?, '# md')"
    )
      .bind(
        JSON.stringify({
          summary: '日评',
          verdict: '一般',
          problems: [],
          trades: [],
          tomorrow_rules: ['每10分钟最多开2笔，超过暂停20分钟'],
          cooling_line: '稳住'
        })
      )
      .run()
    await env.DB.prepare(
      "INSERT INTO discipline_memories (kind,content,pinned,source) VALUES ('commitment','单笔止损后先深呼吸60秒',1,'manual')"
    ).run()

    const r1 = await (await SELF.fetch('https://example.com/api/discipline/reminder', { headers })).json<any>()
    expect(r1.source_date).toBe('2026-12-25')
    expect(r1.rules).toEqual(['每10分钟最多开2笔，超过暂停20分钟'])
    expect(r1.commitments).toContain('单笔止损后先深呼吸60秒')

    // 关闭提醒开关后 reminder 返回 enabled=false
    const put = await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        trade_reminder_enabled: false,
        auto_daily_review_enabled: true,
        auto_daily_review_time: '23:30'
      })
    })
    expect(put.status).toBe(200)
    const putBody = (await put.json()) as any
    expect(putBody.auto_daily_review_time).toBe('23:30')
    expect(putBody.settings.auto_daily_review_enabled).toBe(true)
    expect(putBody.settings.auto_daily_review_time).toBeUndefined() // settings 保持纯布尔

    const get = await (await SELF.fetch('https://example.com/api/discipline/settings', { headers })).json<any>()
    expect(get.auto_daily_review_time).toBe('23:30')
    expect(get.settings.trade_reminder_enabled).toBe(false)

    const r2 = await (await SELF.fetch('https://example.com/api/discipline/reminder', { headers })).json<any>()
    expect(r2.enabled).toBe(false)
  })
})
