import { test, expect } from '@playwright/test'

const PASSWORD = 'e2e-strong-password'
const SETUP_TOKEN = 'e2e-setup-token'

test.beforeAll(async ({ request, baseURL }) => {
  const base = baseURL || 'http://127.0.0.1:8793'
  const status = await (await request.get(`${base}/api/auth/status`)).json<{ initialized: boolean }>()
  if (!status.initialized) {
    await request.post(`${base}/api/auth/setup`, {
      data: { password: PASSWORD, setup_token: SETUP_TOKEN }
    })
  }
})

async function login(page: import('@playwright/test').Page) {
  await page.goto('/login')
  await page.locator('input[type="password"]').first().fill(PASSWORD)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL('**/dashboard')
  await page.waitForSelector('.equity-panel', { timeout: 30_000 })
}

test('纪律日评展示昨日规则验收卡，近期错误支持前序到后序成对证据', async ({ page }) => {
  await login(page)

  await page.route('**/api/discipline/service-status**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        market: { ok: true, connected: true, message: '已连接' },
        yaf_note: { ok: true, connected: true, message: '已连接' },
        checked_at: '2026-12-26 12:00:00'
      })
    })
  )

  await page.route('**/api/discipline/context?*', async (route) => {
    const date = new URL(route.request().url()).searchParams.get('date') || '2026-12-24'
    const trades = Array.from({ length: 4 }, (_, i) => ({
      id: 261 + i,
      symbol: 'XAUUSD',
      direction: i % 2 === 0 ? '多' : '空',
      entry_time: `${date} 0${9 + i}:00:00`,
      exit_time: `${date} 0${9 + i}:10:00`,
      entry_price: 3600,
      exit_price: 3601,
      lots: 0.1,
      return_amount: i === 1 ? -25 : 20,
      result: i === 1 ? '负' : '胜',
      review: null
    }))
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        date,
        today: date,
        trades,
        summary: {
          total: 4,
          closed: 4,
          pending: 0,
          wins: 3,
          losses: 1,
          flats: 0,
          net: 35,
          win_rate: 75,
          payoff: 2.2,
          total_lots: 0.4,
          max_loss_streak: 1,
          after_loss_lot_increase: 1,
          max_trades_60m: 4
        },
        review: {
          date,
          status: 'completed',
          summary: '复盘结论',
          verdict: '一般',
          markdown: '# md',
          model: '@cf/test-model',
          data_source: '行情 MCP',
          kline_meta: {},
          note_memo_id: null,
          note_url: null,
          note_uploaded_at: null,
          note_error: null,
          updated_at: '2026-12-26 12:00:00',
          review: {
            summary: '今日整体执行中等，需减少连续追单。',
            verdict: '一般',
            problems: [],
            trades: [],
            tomorrow_rules: ['每10分钟最多开2笔，超过暂停20分钟'],
            cooling_line: '先稳后快',
            rule_check_source_date: '2026-12-23',
            rule_checks: [
              {
                rule: '每10分钟最多开2笔',
                status: 'broken',
                trade_ids: [261, 262],
                note: '09:10-09:15 连续开出 4 笔，超过 2 笔上限'
              },
              {
                rule: '连亏2笔后暂停30分钟',
                status: 'kept',
                trade_ids: [],
                note: '当日未触发连亏 2 笔，未违反'
              },
              {
                rule: '不在85%以上追多',
                status: 'partial',
                trade_ids: [263],
                note: '早盘有 1 笔在区间高位开仓'
              }
            ]
          }
        },
        recent: [
          { trade_date: date, verdict: '一般', summary: '复盘结论', model: '@cf/test-model', note_memo_id: null }
        ],
        config: { market: true, yaf_note: true }
      })
    })
  })

  await page.route('**/api/discipline/overview?*', async (route) => {
    const url = new URL(route.request().url())
    expect(url.searchParams.get('auto_tags')).toBe('1')
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        window: '30d',
        today: '2026-12-26',
        mistake_tag_options: ['追单', '重仓', '情绪化补仓'],
        latest_review: null,
        action_line: '先按计划执行',
        top_error: { tag: '追单', count: 2, total_loss: -45, auto_count: 2 },
        recent_mistake: {
          title: '亏损后加大手数',
          tag: '情绪化补仓',
          severity: 'high',
          evidence: '前笔亏损后下一笔手数放大 3 倍',
          fix: '保持固定基础手数',
          trade_ids: [262],
          trades: [
            { id: 262, symbol: 'XAUUSD', entry_time: '2026-12-25 09:08', return_amount: 30.3, lots: 0.3 },
            { id: 261, symbol: 'XAUUSD', entry_time: '2026-12-25 09:00', return_amount: -25, lots: 0.1 }
          ],
          evidence_pairs: [
            {
              label: '前笔亏损后手数放大 3 倍',
              from: { id: 261, symbol: 'XAUUSD', entry_time: '2026-12-25 09:00', return_amount: -25, lots: 0.1 },
              to: { id: 262, symbol: 'XAUUSD', entry_time: '2026-12-25 09:08', return_amount: 30.3, lots: 0.3 }
            }
          ],
          confidence: '中',
          review_date: '2026-12-25',
          updated_at: '2026-12-26 12:00:00'
        },
        errors: [
          {
            tag: '追单',
            count: 2,
            total_loss: -45,
            total_return: -45,
            max_loss: -25,
            last_at: '2026-12-25 09:08',
            trade_ids: [261, 262],
            sample_trades: [{ id: 262, symbol: 'XAUUSD', entry_time: '2026-12-25 09:08', return_amount: 30.3 }],
            auto_count: 2
          }
        ],
        memories: [],
        label_trades: []
      })
    })
  })

  await page.goto('/discipline', { waitUntil: 'networkidle' })
  await page.locator('.discipline-rule-checks').waitFor({ state: 'visible', timeout: 20_000 })
  const checksText = await page.locator('.discipline-rule-checks').innerText()
  expect(checksText).toContain('对照 2026-12-23 定下的规则逐条核对')
  expect(checksText).toContain('违反')
  expect(checksText).toContain('已遵守')
  expect(checksText).toContain('部分违反')
  expect(checksText).toContain('每10分钟最多开2笔')
  // 验收卡位置必须在「今日结论」上方
  const yChecks = (await page.locator('.discipline-rule-checks').boundingBox())!.y
  const ySummary = (await page.locator('.discipline-summary').boundingBox())!.y
  expect(yChecks).toBeLessThan(ySummary)

  // 展开近期错误，验证成对证据卡片（不再把盈利的后序单孤立当亏损证据）
  await page.locator('.module-index-item').filter({ hasText: '近期错误' }).click()
  await page.locator('.mistake-pair-card').first().waitFor({ state: 'visible', timeout: 15_000 })
  const pairText = await page.locator('.mistake-pair-card').first().innerText()
  expect(pairText).toContain('前笔亏损后手数放大 3 倍')
  expect(pairText).toContain('#261')
  expect(pairText).toContain('#262')
  expect(pairText).toContain('0.1 手')
  expect(pairText).toContain('0.3 手')

  // 展开错误档案，验证规则自动识别角标
  await page.locator('.module-index-item').filter({ hasText: '错误档案' }).click()
  await expect(page.locator('.auto-count-badge').first()).toContainText('规则识别 2')
})

test('新增交易弹窗顶部展示可折叠的「今日纪律红线」只读提醒且不写库', async ({ page }) => {
  await login(page)
  await page.route('**/api/discipline/reminder', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        enabled: true,
        source_date: '2026-12-25',
        rules: ['每10分钟最多开2笔，超过暂停20分钟', '连亏2笔后30分钟内不开新仓'],
        commitments: ['单笔止损后先深呼吸60秒']
      })
    })
  )

  await page.goto('/journal', { waitUntil: 'networkidle' })
  await page.locator('.page-head').getByRole('button', { name: '新增交易' }).click()
  const reminder = page.locator('.trade-modal .trade-discipline-reminder')
  await expect(reminder).toBeVisible()
  await expect(reminder).toContainText('来自 2026-12-25 复盘与置顶承诺')
  await expect(reminder).toContainText('每10分钟最多开2笔，超过暂停20分钟')
  await expect(reminder).toContainText('单笔止损后先深呼吸60秒')

  // 折叠/展开交互
  await reminder.locator('.reminder-toggle').click()
  await expect(reminder.locator('.reminder-list')).toBeHidden()
  await reminder.locator('.reminder-toggle').click()
  await expect(reminder.locator('.reminder-list')).toBeVisible()

  // 取消关闭弹窗（不创建交易）
  await page.locator('.trade-modal').getByRole('button', { name: '取消' }).click()
  await expect(page.locator('.trade-modal')).toBeHidden()
})

test('纪律设置页提供自动识别、规则验收、纪律红线与每日自动复盘开关及触发时间保存', async ({ page }) => {
  await login(page)
  const putBodies: Record<string, unknown>[] = []
  const defaultSettings = {
    ai_review_enabled: true,
    single_analysis_enabled: true,
    auto_upload_note: true,
    module_index_enabled: true,
    calendar_enabled: true,
    cooling_enabled: true,
    errors_enabled: true,
    recent_enabled: true,
    memory_enabled: true,
    label_enabled: true,
    auto_mistake_tags_enabled: true,
    rule_check_enabled: true,
    trade_reminder_enabled: true,
    auto_daily_review_enabled: false
  }
  await page.route('**/api/discipline/settings', async (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as Record<string, unknown>
      putBodies.push(body)
      Object.assign(defaultSettings, body)
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          settings: defaultSettings,
          auto_daily_review_time: body.auto_daily_review_time || '06:30'
        })
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ settings: defaultSettings, auto_daily_review_time: '06:30', ai_usage: null })
    })
  })

  await page.goto('/settings/discipline', { waitUntil: 'networkidle' })
  await expect(page.getByText('规则自动识别错误标签')).toBeVisible()
  await expect(page.getByText('昨日规则今日验收')).toBeVisible()
  await expect(page.getByText('新增交易显示纪律红线提醒')).toBeVisible()
  await expect(page.getByText('每日自动复盘（防忘点断档）')).toBeVisible()

  await page.getByRole('switch', { name: '启用每日自动纪律复盘' }).click()
  await expect.poll(() => putBodies.length).toBeGreaterThanOrEqual(1)
  expect(putBodies.at(-1)).toMatchObject({ auto_daily_review_enabled: true })

  await page.locator('.n-radio-button').filter({ hasText: '23:30' }).click()
  await expect.poll(() => putBodies.length).toBeGreaterThanOrEqual(2)
  expect(putBodies.at(-1)).toMatchObject({ auto_daily_review_time: '23:30' })
})
