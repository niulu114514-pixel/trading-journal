import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  AUTO_REVIEW_NEURON_GUARD,
  autoReviewTargetDate,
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
  return {
    waitUntil() {},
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

describe('scheduled auto discipline review (reuses existing 02:00 Beijing backup cron)', () => {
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

  it('computes previous trading day in Beijing for 02:00 cron across UTC midnight boundaries', () => {
    // UTC 2026-12-26 18:00 = 北京 2026-12-27 02:00 → 复盘刚结束的昨日 2026-12-26
    expect(autoReviewTargetDate(new Date('2026-12-26T18:00:00Z'))).toBe('2026-12-26')
    // UTC 2026-12-31 18:00 = 北京 2027-01-01 02:00 → 跨年昨日 2026-12-31
    expect(autoReviewTargetDate(new Date('2026-12-31T18:00:00Z'))).toBe('2026-12-31')
  })

  it('defaults auto_daily_review_enabled to false and skips empty days and days that already have a review', async () => {
    expect(DEFAULT_DISCIPLINE_SETTINGS.auto_daily_review_enabled).toBe(false)
    expect(DEFAULT_DISCIPLINE_SETTINGS.auto_mistake_tags_enabled).toBe(true)
    expect(DEFAULT_DISCIPLINE_SETTINGS.rule_check_enabled).toBe(true)
    expect(DEFAULT_DISCIPLINE_SETTINGS.trade_reminder_enabled).toBe(true)

    const at = new Date('2026-12-26T18:00:00Z') // 目标日 2026-12-26

    // 1. 默认关闭
    const disabled = await maybeRunScheduledDisciplineReview(env as never, fakeCtx(), at)
    expect(disabled).toEqual({ started: false, reason: 'disabled' })

    // 2. 开启自动复盘，目标日没有交易
    await saveDisciplineSettings(env.DB, { auto_daily_review_enabled: true })
    const noTrade = await maybeRunScheduledDisciplineReview(env as never, fakeCtx(), at)
    expect(noTrade).toMatchObject({ started: false, reason: 'no_trades', date: '2026-12-26' })

    // 3. 目标日已有复盘则跳过（不覆盖已有复盘和笔记）
    await insertTradeOn('2026-12-26')
    await env.DB.prepare(
      "INSERT INTO discipline_reviews (trade_date,status,summary,verdict,review_json,markdown) VALUES ('2026-12-26','completed','已有复盘','合规','{}','# 已有')"
    ).run()
    const exists = await maybeRunScheduledDisciplineReview(env as never, fakeCtx(), at)
    expect(exists).toMatchObject({ started: false, reason: 'already_exists' })
  })

  it('skips when daily Neurons usage hits quota guard', async () => {
    await saveDisciplineSettings(env.DB, { auto_daily_review_enabled: true })
    await insertTradeOn('2026-12-26')
    await recordAiUsage(env.DB, {
      model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      tokensIn: 1000,
      tokensOut: 1000,
      neurons: AUTO_REVIEW_NEURON_GUARD,
      success: true,
      estimated: false
    })
    const guarded = await maybeRunScheduledDisciplineReview(env as never, fakeCtx(), new Date('2026-12-26T18:00:00Z'))
    expect(guarded).toMatchObject({ started: false, reason: 'quota_guard' })
  })

  it('reads/writes reminder and new discipline settings via authenticated HTTP endpoints', async () => {
    const setup = await SELF.fetch('https://example.com/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'strong-passphrase', setup_token: 'test-setup-token' })
    })
    const cookie = setup.headers.get('set-cookie')?.split(';')[0] || ''
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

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

    const put = await SELF.fetch('https://example.com/api/discipline/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ trade_reminder_enabled: false, auto_daily_review_enabled: true })
    })
    expect(put.status).toBe(200)
    const putBody = (await put.json()) as any
    expect(putBody.settings.auto_daily_review_enabled).toBe(true)
    expect(typeof putBody.settings).toBe('object')

    const get = await (await SELF.fetch('https://example.com/api/discipline/settings', { headers })).json<any>()
    expect(get.settings.auto_daily_review_enabled).toBe(true)
    expect(get.settings.trade_reminder_enabled).toBe(false)

    const r2 = await (await SELF.fetch('https://example.com/api/discipline/reminder', { headers })).json<any>()
    expect(r2.enabled).toBe(false)
  })
})
