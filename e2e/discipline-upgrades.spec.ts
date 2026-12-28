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
        body: JSON.stringify({ settings: defaultSettings })
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ settings: defaultSettings, ai_usage: null })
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

  await expect(page.getByText('触发时间：每日北京时间 02:00（固定）')).toBeVisible()
})

test('持仓时长统一显示 天/小时/分钟/秒（8小时36分钟05秒），规则兜底与单笔占位不再伪装成「一般」', async ({ page }) => {
  await login(page)
  await page.setViewportSize({ width: 1366, height: 960 })

  const d1 = '2026-09-17'
  const d2 = '2026-09-18'
  const createTrade = async (data: Record<string, unknown>) => {
    const res = await page.request.post('/api/trades', { data })
    expect(res.ok()).toBeTruthy()
    return (await res.json()) as { id: number }
  }
  const tA = await createTrade({
    symbol: 'XAUUSD',
    direction: '多',
    lots: 0.1,
    entry_price: 3000,
    exit_price: 3008.5,
    entry_time: `${d1} 01:00:00`,
    exit_time: `${d1} 09:36:05`,
    return_amount: 85
  })
  await createTrade({
    symbol: 'XAUUSD',
    direction: '空',
    lots: 0.1,
    entry_price: 3005,
    exit_price: 3006,
    entry_time: `${d1} 12:00:00`,
    exit_time: `${d1} 12:03:05`,
    return_amount: -10
  })
  const tB = await createTrade({
    symbol: 'XAUUSD',
    direction: '多',
    lots: 0.1,
    entry_price: 3000,
    exit_price: 3001,
    entry_time: `${d2} 03:00:00`,
    exit_time: `${d2} 03:03:05`,
    return_amount: 12
  })
  // tA 精确持仓 8小时36分钟05秒，也可从 review 原始墙钟恢复（再插一笔无 exit_time 的验证秒级兜底）
  await createTrade({
    symbol: 'XAUUSD',
    direction: '空',
    lots: 0.1,
    entry_price: 3000,
    exit_price: 2990,
    entry_time: `${d2} 05:00:00`,
    exit_time: `${d2} 13:36:05`,
    return_amount: -30,
    review: `MT5；原始墙钟 ${d2}T05:00:00→${d2}T13:36:05`
  })
  expect(tA.id).toBeTruthy()
  expect(tB.id).toBeTruthy()

  await page.route('**/api/discipline/service-status**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        market: { ok: true, configured: true, detail: 'ok', latency_ms: 20 },
        yaf_note: { ok: true, configured: true, detail: 'ok', latency_ms: 20 },
        checked_at: '2026-09-18 14:00:00',
        cached: false
      })
    })
  )

  let mode: 'fallback' | 'partial' | 'normal' = 'fallback'
  await page.route('**/api/discipline/context?*', async (route) => {
    const url = new URL(route.request().url())
    const date = url.searchParams.get('date') || d1
    const response = await route.fetch()
    const json = await response.json()
    if (date === d1 && mode === 'fallback') {
      json.review = {
        date: d1,
        status: 'completed',
        summary: `${d1} AI 响应超时，以下为规则统计结果`,
        verdict: '无法判断',
        model: '规则降级',
        data_source: '行情 MCP',
        markdown: '# md',
        kline_meta: {},
        note_memo_id: null,
        note_url: null,
        note_uploaded_at: null,
        note_error: null,
        is_partial: false,
        is_fallback: true,
        ai_error: 'llama-3.3-70b-instruct-fp8-fast：AI 响应超时（>50秒未返回）',
        updated_at: '2026-09-17 20:00:00',
        review: {
          summary: '规则统计参考结论。',
          verdict: '无法判断',
          problems: [],
          trades: [],
          tomorrow_rules: [],
          cooling_line: ''
        }
      }
    } else if (date === d2 && mode === 'partial') {
      json.review = {
        date: d2,
        status: 'partial',
        summary: `${d2} 单笔 AI 分析（尚未生成整日总结）`,
        verdict: '部分指正',
        model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
        data_source: '仅交易记录',
        markdown: '',
        kline_meta: { single_trade_id: tB.id },
        note_memo_id: null,
        note_url: null,
        note_uploaded_at: null,
        note_error: null,
        is_partial: true,
        is_fallback: false,
        ai_error: null,
        updated_at: '2026-09-18 12:00:00',
        review: {
          summary: `${d2} 单笔 AI 分析（尚未生成整日总结）`,
          verdict: '无法判断',
          problems: [],
          trades: [{ trade_id: tB.id, verdict: 'good', issues: [], comment: '按计划执行。' }],
          tomorrow_rules: [],
          cooling_line: ''
        }
      }
    } else if (date === d2 && mode === 'normal') {
      json.review = {
        date: d2,
        status: 'completed',
        summary: '当天出现明显失控，纪律评级较差。',
        verdict: '较差',
        model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
        data_source: '行情 MCP',
        markdown: '',
        kline_meta: {},
        note_memo_id: null,
        note_url: null,
        note_uploaded_at: null,
        note_error: null,
        is_partial: false,
        is_fallback: false,
        ai_error: null,
        verdict_counts: { good: 1, mixed: 0, mistake: 3, unclear: 0 },
        updated_at: '2026-09-18 14:00:00',
        review: {
          summary: '当天出现明显失控，纪律评级较差。',
          verdict: '较差',
          problems: [],
          trades: [],
          tomorrow_rules: [],
          cooling_line: ''
        }
      }
    } else {
      json.review = null
    }
    await route.fulfill({ response, json })
  })

  await page.route('**/api/discipline/calendar?*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        month: '2026-09',
        reviews: [
          {
            trade_date: d1,
            verdict: '规则兜底',
            summary: '规则统计',
            model: '规则降级',
            is_partial: false,
            is_fallback: true,
            updated_at: '2026-09-17 20:00:00'
          },
          {
            trade_date: d2,
            verdict: '部分指正',
            summary: `${d2} 单笔 AI 分析（尚未生成整日总结）`,
            model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            is_partial: true,
            is_fallback: false,
            updated_at: '2026-09-18 12:00:00'
          }
        ]
      })
    })
  )

  await page.route('**/api/discipline/reviews/*?*', async (route) => {
    const date = route.request().url().split('/').pop()!.split('?')[0]
    if (date === d1 && mode === 'fallback') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          date: d1,
          verdict: '无法判断',
          model: '规则降级',
          is_fallback: true,
          is_partial: false,
          ai_error: 'llama-3.3-70b-instruct-fp8-fast：AI 响应超时（>50秒未返回）',
          verdict_counts: { good: 0, mixed: 2, mistake: 0, unclear: 0 },
          review: { summary: '规则统计参考结论。', trades: [] },
          updated_at: '2026-09-17 20:00:00'
        })
      })
      return
    }
    await route.continue()
  })

  await page.goto('/discipline')
  await page.locator('input[aria-label="选择复盘日期"]').fill(d1)
  await expect(page.locator('.discipline-result-head .discipline-verdict-row .n-tag')).toHaveText('规则兜底')
  await expect(page.locator('.discipline-fallback-alert')).toContainText('本次 AI 未成功完成')
  await expect(page.locator('.discipline-fallback-alert')).toContainText('AI 响应超时')
  // 持仓时长统计卡：30965 秒与 185 秒的平均 = 15575 秒 = 4小时19分钟35秒，最短 3分钟05秒
  await expect(page.locator('.discipline-hold-card strong')).toHaveText('4小时19分钟35秒')
  await expect(page.locator('.discipline-hold-card small')).toContainText('最短 3分钟05秒')

  // 纪律日历中兜底与部分格分别显示「兜底」「部分」而不是「一般」
  await page
    .locator('.critique-calendar-panel .calendar-nav button')
    .filter({ hasText: /2026年\d+月/ })
    .click()
  const monthBtn = page.locator('.critique-calendar-panel .calendar-nav button').nth(1)
  for (let i = 0; i < 12; i += 1) {
    const t = await monthBtn.innerText()
    if (t === '2026年9月') break
    await page.locator('.critique-calendar-panel .calendar-nav button[aria-label="上个月"]').click()
    await page.waitForTimeout(60)
  }
  await expect(monthBtn).toHaveText('2026年9月')
  const d1Cell = page.locator(`.critique-calendar-panel .calendar-day[aria-label^="${d1}"]`)
  await expect(d1Cell.locator('strong')).toHaveText('兜底')

  // 打开 d1 当日逐笔弹窗：每笔显示精确持仓时长，点击单笔进详情也显示 8小时36分钟05秒
  await d1Cell.click()
  const critiqueModal = page.locator('.critique-day-modal')
  await expect(critiqueModal).toBeVisible()
  await expect(critiqueModal.locator('.n-tag').first()).toContainText('规则兜底')
  await expect(critiqueModal.locator('.critique-day-trade')).toHaveCount(2)
  const rowA = critiqueModal.locator('.critique-day-trade').filter({ hasText: '01:00:00' })
  const rowB = critiqueModal.locator('.critique-day-trade').filter({ hasText: '12:00:00' })
  await expect(rowA).toContainText('持仓 8小时36分钟05秒')
  await expect(rowB).toContainText('持仓 3分钟05秒')

  await rowA.click()
  const detailModal = page.locator('.trade-detail-modal').last()
  await expect(detailModal).toBeVisible()
  await expect(detailModal.locator('.exec-hold-line')).toContainText('8小时36分钟05秒')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  await page.keyboard.press('Escape')
  await expect(critiqueModal).toBeHidden()

  // d2：单笔占位显示「部分指正」，切换整日复盘后显示「较差」与逐笔分布
  mode = 'partial'
  await page.locator('input[aria-label="选择复盘日期"]').fill(d2)
  await expect(page.locator('.discipline-verdict-row .n-tag')).toHaveText('部分指正')
  await expect(page.locator('.discipline-panel')).toContainText('当前仅为单笔 AI 指正')

  mode = 'normal'
  await page.locator('input[aria-label="选择复盘日期"]').fill(d1)
  await page.locator('input[aria-label="选择复盘日期"]').fill(d2)
  await expect(page.locator('.discipline-verdict-row .n-tag')).toHaveText('较差')
  await expect(page.locator('.verdict-breakdown')).toContainText('合规 1 · 有瑕疵 0 · 失误 3')
  await expect(page.locator('.discipline-hold-card strong')).toContainText('小时')
  await expect(page.locator('.discipline-hold-card strong')).toHaveText('4小时19分钟35秒')
})
