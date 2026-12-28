import { test, expect } from './fixtures'
import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'

const PASSWORD = 'e2e-strong-password'
const SETUP_TOKEN = 'e2e-setup-token'

let ownerCookie = ''
let baseUrl = ''

function cookieFrom(response: { headers: () => Record<string, string> }): string {
  const raw = response.headers()['set-cookie'] || ''
  return raw.split(';')[0]
}

function beijingDateKey(offsetDays = 0): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date())
  const date = new Date(`${parts}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + offsetDays)
  return date.toISOString().slice(0, 10)
}

function previousMonthLabel(): { key: string; label: string } {
  const [year, month] = beijingDateKey().split('-').map(Number)
  const prevYear = month === 1 ? year - 1 : year
  const prevMonth = month === 1 ? 12 : month - 1
  const key = `${prevYear}-${String(prevMonth).padStart(2, '0')}`
  return { key, label: `${prevYear}年${prevMonth}月` }
}

async function login(page: import('@playwright/test').Page) {
  await page.goto('/login')
  await page.locator('input[type="password"]').first().fill(PASSWORD)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL('**/dashboard')
  await page.waitForSelector('.equity-panel', { timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('.equity-line').length === 1, null, { timeout: 30_000 })
}

async function selectInDialog(dialog: import('@playwright/test').Locator, fieldLabel: string, optionText: string) {
  const item = dialog.locator('.n-form-item').filter({ hasText: fieldLabel }).first()
  await item.locator('.n-base-selection').click()
  await item.page().locator('.n-base-select-option').filter({ hasText: optionText }).last().click()
}

async function selectCalendarMonths(dialog: import('@playwright/test').Locator, labels: string[]) {
  // 先清空默认已选月份，防止点击已选标签触发反选
  await dialog
    .locator('.month-quick-picks button')
    .filter({ hasText: /^清空$/ })
    .click()
  const item = dialog.locator('.n-form-item').filter({ hasText: '盈亏日历月份' }).first()
  await item.locator('.n-base-selection').click()
  for (const text of labels) {
    await dialog.page().locator('.n-base-select-option:visible').filter({ hasText: text }).last().click()
  }
  // 点弹窗标题区域关闭多选下拉（避免 Esc 直接关掉整个导出弹窗）
  await dialog.locator('.n-card-header').first().click()
  await expect(dialog.page().locator('.n-base-select-menu:visible')).toHaveCount(0)
}

test.beforeAll(async ({ request, baseURL }) => {
  baseUrl = baseURL || 'http://127.0.0.1:8793'
  const status = await (await request.get(`${baseUrl}/api/auth/status`)).json<{ initialized: boolean }>()
  let cookie = ''
  if (!status.initialized) {
    const setup = await request.post(`${baseUrl}/api/auth/setup`, {
      data: { password: PASSWORD, setup_token: SETUP_TOKEN }
    })
    expect(setup.status()).toBe(201)
    cookie = cookieFrom(setup)
  } else {
    const loginResponse = await request.post(`${baseUrl}/api/auth/login`, { data: { password: PASSWORD } })
    expect(loginResponse.status()).toBe(200)
    cookie = cookieFrom(loginResponse)
  }
  ownerCookie = cookie

  // Playwright 在任意测试失败重启 worker 时会重跑 beforeAll；先清空已有交易，保证重跑时种子数据仍是 25 笔，不污染分页断言。
  const existing = await request.get(`${baseUrl}/api/trades?limit=500`, { headers: { Cookie: ownerCookie } })
  if (existing.status() === 200) {
    const list = (await existing.json()) as { trades?: Array<{ id: number }> }
    for (const item of list.trades || []) {
      await request.delete(`${baseUrl}/api/trades/${item.id}`, { headers: { Cookie: ownerCookie } })
    }
  }

  // 准备 25 笔交易：今日 3 笔 + 前几日若干，覆盖分页、日历与收益曲线。
  for (let index = 0; index < 25; index += 1) {
    const amount = (index % 3 === 0 ? -1 : 1) * (5 + index)
    const created = await request.post(`${baseUrl}/api/trades`, {
      headers: { Cookie: ownerCookie },
      data: {
        symbol: index % 2 === 0 ? 'XAUUSD' : 'EURUSD',
        entry_time: `${beijingDateKey(-(index % 4))} ${String(9 + (index % 8)).padStart(2, '0')}:${String((index * 7) % 60).padStart(2, '0')}`,
        direction: index % 2 === 0 ? '多' : '空',
        lots: 0.1,
        timeframe: ['5M'],
        return_amount: amount,
        review: `E2E 复盘日志 ${index}`
      }
    })
    expect(created.status()).toBe(201)
  }
})

test('交易日志下载图片原地实时预览、应用选项并导出高清报告 PNG', async ({ page }) => {
  await login(page)
  // 看板页不再有分享/下载按钮。
  await expect(page.getByRole('button', { name: '分享看板' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '下载图片' })).toHaveCount(0)

  await page.goto('/journal')
  await page.waitForSelector('.page-head .page-actions')
  const actions = await page.locator('.page-head .page-actions > *').allInnerTexts()
  expect(actions.map((text) => text.trim())).toEqual(['分享看板', '下载图片', '新增交易'])

  // 分享对话框选项包含“永不过期”。
  await page.getByRole('button', { name: '分享看板' }).click()
  const shareDialog = page.locator('.dashboard-share-dialog')
  await expect(shareDialog).toBeVisible()
  await shareDialog.locator('.n-base-selection').first().click()
  await expect(page.locator('.n-base-select-option')).toHaveText(['7 天', '30 天', '自定义天数', '永不过期'])
  await page
    .locator('.n-base-select-option')
    .filter({ hasText: /^永不过期$/ })
    .click()
  await shareDialog.locator('.n-base-close').first().click()
  await expect(shareDialog).toBeHidden()

  async function closeImageDialog(dialog: import('@playwright/test').Locator) {
    await dialog.locator('.poster-dialog-actions').getByRole('button', { name: '关闭' }).click()
    await expect(dialog).toBeHidden()
  }
  async function waitPreviewSynced(dialog: import('@playwright/test').Locator) {
    await dialog.locator('.export-preview-img').waitFor({ state: 'visible', timeout: 30_000 })
    await dialog.locator('.poster-preview-stage[data-syncing="0"]').waitFor({ state: 'attached', timeout: 30_000 })
  }

  // 1. 收益曲线：深色主题 + 近90天/按笔 + 自定义标题 + 实时预览 -> 原地高清下载，不跳转页面。
  await page.getByRole('button', { name: '下载图片' }).click()
  await page.locator('.n-dropdown-option').filter({ hasText: '收益曲线（PNG）' }).click()
  let dialog = page.locator('.dashboard-image-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.n-form-item').filter({ hasText: '收益曲线时间范围' })).toBeVisible()
  await selectInDialog(dialog, '收益曲线时间范围', '近 90 天')
  await selectInDialog(dialog, '收益曲线粒度', '按笔')
  await dialog.locator('.poster-theme-btn.dark').click()
  await dialog.locator('.poster-dialog-form input[placeholder]').first().fill('E2E 收益复盘')
  await waitPreviewSynced(dialog)
  const equityDownload = page.waitForEvent('download')
  await dialog.getByRole('button', { name: '下载高清 PNG' }).click()
  expect((await equityDownload).suggestedFilename()).toMatch(/^E2E 收益复盘-.*\.png$/)
  await expect(page).toHaveURL(/\/journal$/)
  await expect(dialog.locator('.export-preview-img')).toBeVisible()
  await expect(page.locator('.poster-offscreen-host')).toHaveCount(0)
  await closeImageDialog(dialog)

  // 2. 盈亏日历：多选两个月，按时间升序生成两张独立月卡并合并为一张 PNG；快捷选近 3 个月也可生效。
  const prev = previousMonthLabel()
  const [cy, cm] = beijingDateKey().slice(0, 7).split('-').map(Number)
  const currLabel = `${cy}年${cm}月`
  await page.getByRole('button', { name: '下载图片' }).click()
  await page.locator('.n-dropdown-option').filter({ hasText: '盈亏日历（PNG）' }).click()
  dialog = page.locator('.dashboard-image-dialog')
  await expect(dialog).toBeVisible()
  await selectCalendarMonths(dialog, [currLabel, prev.label])
  await expect(dialog.locator('.month-multi-tip')).toContainText('已选 2 个月')
  await waitPreviewSynced(dialog)
  const calendarDownload = page.waitForEvent('download')
  await dialog.getByRole('button', { name: '下载高清 PNG' }).click()
  const calName = (await calendarDownload).suggestedFilename()
  expect(calName).toMatch(/^盈亏日历-.*等2个月.*\.png$/)
  // 反序点击也按时间升序排列：首月应为更早的上个月
  expect(calName.startsWith(`盈亏日历-${prev.key}等2个月`)).toBe(true)
  await expect(page).toHaveURL(/\/journal$/)

  // 快捷选择「近 3 个月」更新预览与选项数量
  await dialog.locator('.month-quick-picks button').filter({ hasText: '近 3 个月' }).click()
  await expect(dialog.locator('.month-multi-tip')).toContainText('已选 3 个月')
  await waitPreviewSynced(dialog)
  await closeImageDialog(dialog)

  // 3. 自选组合 + 隐藏金额开关：只保留收益曲线与盈亏日历，导出成功且原地完成。
  await page.getByRole('button', { name: '下载图片' }).click()
  await page.locator('.n-dropdown-option').filter({ hasText: '自选组合（PNG）' }).click()
  dialog = page.locator('.dashboard-image-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.image-block-option')).toHaveCount(5)
  for (const label of ['指标概览', '品种统计', '复盘洞察']) {
    await dialog.locator('.image-block-option').filter({ hasText: label }).click()
  }
  await dialog.locator('.poster-switch-row').filter({ hasText: '隐藏具体金额' }).locator('.n-switch').click()
  await dialog.locator('.poster-capital-field input').fill('50000')
  await waitPreviewSynced(dialog)
  const customDownload = page.waitForEvent('download')
  await dialog.getByRole('button', { name: '下载高清 PNG' }).click()
  expect((await customDownload).suggestedFilename()).toMatch(/\.png$/)
  await expect(page).toHaveURL(/\/journal$/)
  await expect(page.locator('.poster-offscreen-host')).toHaveCount(0)
  await closeImageDialog(dialog)
})

test('公开分享页免登录可查看、分页加载日志、查看当天详情并导出', async ({ browser }) => {
  const api = await playwrightRequest.newContext({ baseURL: baseUrl })
  const createdResponse = await api.post('/api/dashboard-shares', {
    headers: { Cookie: ownerCookie },
    data: { title: 'E2E 分享看板', expires_in_days: 7 }
  })
  expect(createdResponse.status()).toBe(201)
  const created = await createdResponse.json<{ id: number; url: string; token: string }>()

  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    acceptDownloads: true,
    timezoneId: 'Asia/Shanghai'
  })
  await context.addInitScript(() => {
    ;(window as any).__exports = []
    const original = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (...args: any[]) {
      if (this.download) {
        ;(window as any).__exports.push({
          exporting: Boolean(document.querySelector('.dashboard-export.is-exporting')),
          todayHighlighted: document.querySelectorAll('.calendar-day.today').length
        })
      }
      return original.apply(this, args)
    }
  })
  const page = await context.newPage()
  try {
    await page.goto(`/share/dashboard/${created.token}`)
    await page.waitForSelector('.dashboard-export')
    await page.waitForFunction(() => document.querySelectorAll('.equity-line').length === 1)
    await expect(page.locator('.app-sidebar')).toHaveCount(0)
    await expect(page.locator('.dashboard-share-head h1')).toHaveText('E2E 分享看板')
    await expect(page.locator('.calendar-day.today')).toHaveCount(1)
    await expect(page.locator('.public-log-list.loading')).toHaveCount(0)
    await expect(page.locator('.public-log-card')).toHaveCount(20)
    const firstLog = await page.locator('.public-log-card').first().innerText()
    await expect(page.locator('.public-log-pager')).toContainText('第 1 / 2 页')
    const page2Response = page.waitForResponse((response) => response.url().includes('/trades?page=2'))
    await page.locator('.public-log-pager').getByRole('button', { name: '下一页' }).click()
    expect((await page2Response).status()).toBe(200)
    await expect(page.locator('.public-log-pager')).toContainText('第 2 / 2 页')
    await expect(page.locator('.public-log-card')).toHaveCount(5)
    expect(await page.locator('.public-log-card').first().innerText()).not.toBe(firstLog)

    // 点击日历中可用的日期，按需加载当天详情。
    const dayResponse = page.waitForResponse((response) => response.url().includes('/day?date='))
    await page.locator('.calendar-day:not([disabled])').first().click()
    await expect(page.locator('.day-modal')).toBeVisible()
    expect((await dayResponse).status()).toBe(200)
    await expect(page.locator('.day-modal .day-stats')).toBeVisible()
    expect(await page.locator('.day-modal .public-day-trade').count()).toBeGreaterThan(0)
    await page.keyboard.press('Escape')
    await expect(page.locator('.day-modal')).toBeHidden()

    // 公开页导出盈亏日历：使用独立报告预览原地导出，不改动访客正在看的月份与今天高亮。
    const prev = previousMonthLabel()
    await page.getByRole('button', { name: '下载图片' }).click()
    await page.locator('.n-dropdown-option').filter({ hasText: '盈亏日历（PNG）' }).click()
    const dialog = page.locator('.dashboard-image-dialog')
    await expect(dialog).toBeVisible()
    // 公开分享页免登录、不暴露私有汇率接口，只导出 USD 报告，不显示币种选择器。
    await expect(dialog.locator('.poster-currency-picker')).toHaveCount(0)
    await selectCalendarMonths(dialog, [prev.label])
    await dialog.locator('.poster-preview-stage[data-syncing="0"]').waitFor({ state: 'attached', timeout: 30_000 })
    const download = page.waitForEvent('download')
    await dialog.getByRole('button', { name: '下载高清 PNG' }).click()
    expect((await download).suggestedFilename()).toContain(prev.key)
    expect(page.url()).toContain(`/share/dashboard/${created.token}`)
    await expect(page.locator('.public-log-list.loading')).toHaveCount(0)
    await expect(page.locator('.calendar-head .calendar-nav button:not(.n-button)')).not.toHaveText(prev.label)
    await expect(page.locator('.calendar-day.today')).toHaveCount(1)
    await dialog.locator('.poster-dialog-actions').getByRole('button', { name: '关闭' }).click()
    await expect(dialog).toBeHidden()
  } finally {
    await context.close()
    await api.delete(`/api/dashboard-shares/${created.id}`, { headers: { Cookie: ownerCookie } })
    await api.dispose()
  }
})

test('手机端日志页按钮与导出弹窗可用且无横向溢出', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    acceptDownloads: true,
    timezoneId: 'Asia/Shanghai'
  })
  const page = await context.newPage()
  try {
    await login(page)
    await page.goto('/journal')
    await page.waitForSelector('.page-head .page-actions')
    expect((await page.locator('.page-head .page-actions > *').allInnerTexts()).map((text) => text.trim())).toEqual([
      '分享看板',
      '下载图片',
      '新增交易'
    ])
    const overflow = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      width: window.innerWidth
    }))
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1)

    // 交易详情使用贴底浮层，不再占满整屏。
    await page.locator('.trade-card').first().click()
    const detailModal = page.locator('.n-modal.trade-detail-modal')
    await expect(detailModal).toBeVisible()
    const detailBox = await detailModal.boundingBox()
    expect(detailBox).not.toBeNull()
    expect(detailBox!.y).toBeGreaterThan(60)
    expect(detailBox!.height).toBeLessThan(844 - 60)
    await page.keyboard.press('Escape')
    await expect(detailModal).toBeHidden()

    // 新增/编辑交易在手机端同样是贴底浮层，不占满整屏。
    await page.getByRole('button', { name: '新增交易' }).click()
    const tradeModal = page.locator('.n-modal.trade-modal')
    await expect(tradeModal).toBeVisible()
    const tradeBox = await tradeModal.boundingBox()
    expect(tradeBox).not.toBeNull()
    expect(tradeBox!.y).toBeGreaterThan(60)
    expect(tradeBox!.height).toBeLessThan(844 - 60)
    await page.keyboard.press('Escape')
    await expect(tradeModal).toBeHidden()

    await page.getByRole('button', { name: '下载图片' }).click()
    await page.locator('.n-dropdown-option').filter({ hasText: '盈亏日历（PNG）' }).click()
    const dialog = page.locator('.dashboard-image-dialog')
    await expect(dialog).toBeVisible()
    const box = await dialog.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(391)
    await dialog.locator('.export-preview-img').waitFor({ state: 'visible', timeout: 30_000 })
    await dialog.locator('.poster-preview-stage[data-syncing="0"]').waitFor({ state: 'attached', timeout: 30_000 })
    const download = page.waitForEvent('download')
    await dialog.getByRole('button', { name: '下载高清 PNG' }).click()
    expect((await download).suggestedFilename()).toMatch(/^盈亏日历-.*\.png$/)
    await expect(page).toHaveURL(/\/journal$/)
    await expect(page.locator('.page-head .page-actions')).toBeVisible()
    const modalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(modalOverflow).toBeLessThanOrEqual(1)
  } finally {
    await context.close()
  }
})

test('手机端设置页支持分组下钻、编辑选项与主题切换', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    timezoneId: 'Asia/Shanghai'
  })
  const page = await context.newPage()
  try {
    await login(page)
    await page.goto('/settings')
    await expect(page.locator('.settings-home-card').first()).toBeVisible()
    await page.locator('.settings-home-card').filter({ hasText: '时间级别' }).click()
    await expect(page).toHaveURL(/\/settings\/timeframe$/)
    await expect(page.locator('.option-row').first()).toBeVisible()

    // 新增选项
    await page.locator('.settings-fab').click()
    let sheet = page.locator('.sheet-panel')
    await expect(sheet).toBeVisible()
    const inputs = sheet.locator('input')
    await inputs.nth(0).fill('E2E 测试选项')
    await inputs.nth(1).fill('e2e-option-value')
    await sheet.getByRole('button', { name: '保存', exact: true }).click()
    await expect(sheet).toBeHidden()
    const row = page.locator('.option-row').filter({ hasText: 'E2E 测试选项' })
    await expect(row).toBeVisible()

    // 删除选项
    await row.click()
    sheet = page.locator('.sheet-panel')
    await expect(sheet).toBeVisible()
    await sheet.getByRole('button', { name: '删除' }).click()
    await page.locator('.n-dialog').getByRole('button', { name: '删除' }).click()
    await expect(sheet).toBeHidden()
    await expect(page.locator('.option-row').filter({ hasText: 'E2E 测试选项' })).toHaveCount(0)

    // 主题切换并持久化
    await page.goto('/settings/appearance')
    await page.locator('.theme-option').filter({ hasText: '深色' }).click()
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
    await page.reload()
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')

    const overflow = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      width: window.innerWidth
    }))
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1)
  } finally {
    await context.close()
  }
})

test('看板展示复盘洞察并在手机端正常展开更多指标', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    timezoneId: 'Asia/Shanghai'
  })
  const page = await context.newPage()
  try {
    await login(page)
    await expect(page.locator('.analysis-grid')).toBeVisible()
    await expect(page.locator('.analysis-card').filter({ hasText: '交易方向' })).toBeVisible()
    await expect(page.locator('.analysis-card').filter({ hasText: '盈亏分布' })).toBeVisible()
    await expect(page.locator('.analysis-card').filter({ hasText: '月度趋势' })).toBeVisible()
    await page.locator('.tag-tabs button').filter({ hasText: '交易形态' }).click()
    await expect(page.locator('.analysis-card').filter({ hasText: '标签表现' })).toBeVisible()

    // 手机端默认收起附加指标，点击后展开
    await expect(page.locator('.metric-card.extra').first()).toBeHidden()
    await page.locator('.metric-toggle').click()
    await expect(page.locator('.metric-card.extra').first()).toBeVisible()

    // 盈亏日历的当天详情使用贴底浮层，不再全屏。
    await page.locator('.calendar-day:not([disabled])').first().click()
    const dayModal = page.locator('.n-modal.day-modal')
    await expect(dayModal.locator('.day-stats')).toBeVisible()
    const dayBox = await dayModal.boundingBox()
    expect(dayBox).not.toBeNull()
    expect(dayBox!.y).toBeGreaterThan(60)
    expect(dayBox!.height).toBeLessThan(844 - 60)
    await page.keyboard.press('Escape')
    await expect(dayModal).toBeHidden()

    const overflow = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      width: window.innerWidth
    }))
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1)
  } finally {
    await context.close()
  }
})

test('交易日志去掉多余的纪律复盘页签，旧链接重定向到独立纪律页', async ({ page }) => {
  await login(page)
  await page.goto('/journal')
  await expect(page.locator('.journal-tabs')).toHaveCount(0)
  await expect(page.locator('.table-panel')).toBeVisible()
  await expect(page.locator('.discipline-panel')).toHaveCount(0)

  await page.goto('/journal?tab=review')
  await expect(page).toHaveURL(/\/discipline$/)
  await expect(page.locator('.discipline-panel')).toBeVisible()
  await expect(page.locator('.discipline-stats')).toBeVisible()
  await expect(page.locator('.discipline-controls input[type="date"]')).toHaveValue(beijingDateKey())
})

test('手机底部导航为看板/日志/纪律/图床/设置/MCP，退出登录在设置页底部', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    timezoneId: 'Asia/Shanghai'
  })
  const page = await context.newPage()
  try {
    await login(page)
    const tabbar = page.locator('.mobile-tabbar')
    await expect(tabbar.locator('button')).toHaveCount(6)
    const labels = await tabbar.locator('button span').allInnerTexts()
    expect(labels.map((item) => item.trim())).toEqual(['看板', '日志', '纪律', '图床', '设置', 'MCP'])
    await expect(tabbar.getByRole('button', { name: '退出登录' })).toHaveCount(0)

    await tabbar.locator('button').filter({ hasText: '纪律' }).click()
    await expect(page).toHaveURL(/\/discipline$/)
    await expect(page.locator('.cooling-card')).toBeVisible()
    for (const title of ['历史错误档案', '近期最严重错误', 'AI 记忆库', '历史补标']) {
      await expect(page.locator('.block-head').filter({ hasText: title })).toBeVisible()
    }
    // 顶部无滚动跳转栏；当日复盘在前，模块定位在折叠模块区内，历史补标默认折叠。
    await expect(page.locator('.discipline-jump-bar')).toHaveCount(0)
    const dailyBox = await page.locator('#disc-daily-review').boundingBox()
    const moduleIndexBox = await page.locator('.module-index').boundingBox()
    expect(dailyBox!.y).toBeLessThan(moduleIndexBox!.y)
    await expect(page.locator('.label-trade-card').first()).toBeHidden()
    await page.locator('.module-index-grid .module-index-item').filter({ hasText: '历史补标' }).click()
    await expect(page.locator('.label-trade-card').first()).toBeVisible()
    await page.locator('.block-head').filter({ hasText: '历史补标' }).click()
    await expect(page.locator('.label-trade-card').first()).toBeHidden()

    await tabbar.locator('button').filter({ hasText: '设置' }).click()
    await expect(page).toHaveURL(/\/settings/)
    await expect(page.locator('.settings-logout')).toBeVisible()
    await expect(page.locator('.settings-logout').getByRole('button', { name: '退出登录' })).toBeVisible()

    // 退出登录卡片只在设置首页底部出现，账户安全、数据备份与选项分类等子页面均不显示。
    for (const section of ['account', 'backup', 'currency', 'timeframe', 'system', 'discipline']) {
      await page.goto(`/settings/${section}`)
      await expect(page.locator('.settings-logout')).toHaveCount(0)
    }
    await page.goto('/settings/account')
    await expect(page.getByText('修改密码', { exact: true })).toBeVisible()
    await page.goto('/settings')
    await expect(page.locator('.settings-logout')).toHaveCount(1)
    await expect(page.locator('.settings-logout')).toContainText('当前登录账号')

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow).toBeLessThanOrEqual(1)
  } finally {
    await context.close()
  }
})

test('新增交易可保存精确到秒的开平仓时间', async ({ page, context }) => {
  await login(page)
  await page.goto('/journal')
  await page.getByRole('button', { name: '新增交易' }).click()
  const modal = page.locator('.n-modal.trade-modal')
  await expect(modal).toBeVisible()
  const today = beijingDateKey()
  await modal.locator('input[type="date"]').nth(0).fill(today)
  await modal.locator('input[type="time"]').nth(0).fill('10:11:12')
  await modal.locator('input[type="date"]').nth(1).fill(today)
  await modal.locator('input[type="time"]').nth(1).fill('10:12:45')
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  await expect(modal).toBeHidden()

  const listResponse = await context.request.get('/api/trades?limit=50')
  const list = await listResponse.json()
  const found = (list.trades as Array<{ id: number; entry_time: string; exit_time: string | null }>).find(
    (item) => item.entry_time === `${today} 10:11:12` && item.exit_time === `${today} 10:12:45`
  )
  expect(found).toBeTruthy()
  if (found) {
    await context.request.delete(`/api/trades/${found.id}`)
  }
})

test('交易详情开平仓时间价格合并卡片且不显示复盘删除按钮', async ({ page, context }) => {
  await login(page)
  const today = beijingDateKey()
  const created = await context.request.post('/api/trades', {
    data: {
      symbol: 'XAUUSD',
      entry_time: `${today} 11:20:05`,
      exit_time: `${today} 11:35:40`,
      entry_price: 2630.12,
      exit_price: 2628.5,
      direction: '多',
      lots: 0.1,
      timeframe: ['5M'],
      return_amount: -16.2,
      review: 'E2E 待删除复盘'
    }
  })
  expect(created.status()).toBe(201)
  const id = (await created.json()).id as number
  try {
    await page.goto(`/journal?trade=${id}`)
    const detail = page.locator('.trade-detail-modal')
    await expect(detail).toBeVisible()
    const execCards = detail.locator('.exec-card')
    await expect(execCards).toHaveCount(2)
    await expect(execCards.nth(0)).toContainText(`${today} 11:20:05`)
    await expect(execCards.nth(0)).toContainText('2,630.12')
    await expect(execCards.nth(1)).toContainText(`${today} 11:35:40`)
    await expect(execCards.nth(1)).toContainText('2,628.5')

    await expect(detail).toContainText('E2E 待删除复盘')
    await expect(detail.getByRole('button', { name: '删除复盘' })).toHaveCount(0)
  } finally {
    await context.request.delete(`/api/trades/${id}`)
  }
})

test('看板日历点击交易在当前页弹出详情与 AI 指正，不再跳转日志页', async ({ page }) => {
  await login(page)
  await page.goto('/dashboard')
  await page.waitForSelector('.calendar-panel .calendar-day:not([disabled])')
  await page.locator('.calendar-panel .calendar-day:not([disabled])').first().click()
  await expect(page.locator('.day-modal .day-trade').first()).toBeVisible()
  const beforeUrl = page.url()

  await page.locator('.day-modal .day-trade').first().click()
  const detail = page.locator('.trade-detail-modal')
  await expect(detail.locator('.ai-critique-card')).toBeVisible()
  await expect(detail.locator('.exec-card')).toHaveCount(2)
  expect(page.url()).toBe(beforeUrl)
  await expect(page.locator('.day-modal')).toBeVisible()
})

test('纪律页以逐笔指正日历替代逐笔列表，点日期与单笔均原地弹窗', async ({ page }) => {
  await login(page)
  await page.goto('/discipline')
  await expect(page.locator('.discipline-trades')).toHaveCount(0)
  const calendar = page.locator('.critique-calendar-panel')
  await expect(calendar).toBeVisible()

  const todayDay = Number(beijingDateKey().slice(8, 10))
  await calendar
    .locator('.calendar-day:not([disabled])', {
      has: page.locator('span', { hasText: new RegExp('^' + todayDay + '$') })
    })
    .first()
    .click()
  const dayModal = page.locator('.critique-day-modal')
  await expect(dayModal.locator('.critique-day-trade').first()).toBeVisible()
  const beforeUrl = page.url()

  await dayModal.locator('.critique-day-trade').first().click()
  const detail = page.locator('.trade-detail-modal')
  await expect(detail.locator('.ai-critique-card')).toBeVisible()
  await expect(detail.locator('.exec-card')).toHaveCount(2)
  expect(page.url()).toBe(beforeUrl)
  expect(page.url()).not.toContain('/journal')
})

test('分享看板手机端当日与交易详情均为半屏原地弹窗，免登录可用且不请求私有接口', async ({ browser, baseURL }) => {
  const api = await playwrightRequest.newContext({ baseURL: baseUrl })
  const created = await (
    await api.post('/api/dashboard-shares', {
      headers: { Cookie: ownerCookie },
      data: { title: 'E2E 半屏分享看板', expires_in_days: 7 }
    })
  ).json<{ id: number; token: string }>()

  const context = await browser.newContext({
    baseURL: baseURL || baseUrl,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    timezoneId: 'Asia/Shanghai'
  })
  const page = await context.newPage()
  const privateRequests: string[] = []
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname
    if (path.startsWith('/api/trades') || path.startsWith('/api/discipline')) privateRequests.push(path)
  })

  try {
    await page.goto(`/share/dashboard/${created.token}`)
    await page.waitForSelector('.calendar-day:not([disabled])')
    await page.locator('.calendar-day:not([disabled])').first().click()

    const dayModal = page.locator('.day-modal')
    await expect(dayModal.locator('.day-trade').first()).toBeVisible()
    // 当日列表只显示紧凑摘要，不堆砌原始 MT5 review 长文本。
    await expect(dayModal.locator('.day-trade').first()).not.toContainText('E2E 复盘日志')
    const dayBox = await dayModal.boundingBox()
    expect(dayBox).not.toBeNull()
    expect(dayBox!.height).toBeLessThanOrEqual(844 * 0.66)
    expect(dayBox!.y).toBeGreaterThanOrEqual(844 * 0.25)
    // 等待底部浮层上滑过渡动画结束后再验证贴底。
    await expect
      .poll(async () => {
        const box = await dayModal.boundingBox()
        return box ? Math.abs(box.y + box.height - 844) : 999
      })
      .toBeLessThanOrEqual(2)

    const beforeUrl = page.url()
    await dayModal.locator('.day-trade').first().click()
    const detail = page.locator('.trade-detail-modal')
    await expect(detail.locator('.exec-card')).toHaveCount(2)
    await expect(detail).toContainText('E2E 复盘日志')
    await expect(detail.locator('.ai-critique-card')).toHaveCount(0)
    expect(page.url()).toBe(beforeUrl)
    await expect(dayModal).toBeVisible()

    const detailBox = await detail.boundingBox()
    expect(detailBox).not.toBeNull()
    expect(detailBox!.height).toBeLessThanOrEqual(844 * 0.66)
    expect(detailBox!.y).toBeGreaterThanOrEqual(844 * 0.25)
    await expect
      .poll(async () => {
        const box = await detail.boundingBox()
        return box ? Math.abs(box.y + box.height - 844) : 999
      })
      .toBeLessThanOrEqual(2)

    await page.keyboard.press('Escape')
    await expect(detail).toBeHidden()
    await expect(dayModal).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dayModal).toBeHidden()

    // 下方交易日志卡片同样原地弹详情。
    await page.locator('.public-log-card').first().click()
    await expect(detail.locator('.exec-card')).toHaveCount(2)
    expect(page.url()).toBe(beforeUrl)
    expect(privateRequests).toEqual([])
  } finally {
    await context.close()
    await api.delete(`/api/dashboard-shares/${created.id}`, { headers: { Cookie: ownerCookie } })
    await api.dispose()
  }
})

test('纪律页状态胶囊读取真实检测接口、删除多余提示文字、标题跳 YAF 且评级标签对齐', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await login(page)

  const reviewDate = beijingDateKey()
  const noteUrl = `https://yaf.benttey.de5.net/#tag=${encodeURIComponent('交易日志/纪律复盘')}`
  await page.route('**/api/discipline/context*', async (route) => {
    const response = await route.fetch()
    const json = await response.json()
    json.review = {
      date: reviewDate,
      status: 'completed',
      summary: '测试结论',
      verdict: '一般',
      review: {
        summary: '测试复盘结论',
        verdict: '一般',
        problems: [],
        trades: [],
        tomorrow_rules: [],
        cooling_line: '先停一下'
      },
      markdown: '',
      model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      data_source: '行情 MCP（1 分钟，T-2~T）',
      kline_meta: { warnings: ['NAS100 使用纳斯达克100 ETF（QQQ）K 线替代：指数 1 分钟权限不在免费计划内'] },
      note_memo_id: 'memo-e2e-123',
      note_url: noteUrl,
      note_uploaded_at: '2026-12-25 16:41:34',
      note_error: null,
      updated_at: '2026-12-25 16:41:34'
    }
    await route.fulfill({ response, json })
  })

  let forceRefreshed = 0
  let statusOk = true
  await page.route('**/api/discipline/service-status**', async (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('refresh') === '1') forceRefreshed += 1
    const health = (detail: string) => ({ ok: statusOk, configured: true, detail, latency_ms: 123 })
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        market: health(statusOk ? 'K 线拉取正常（120 ms）' : '行情 MCP HTTP 401'),
        yaf_note: health(statusOk ? '真实读取正常（98 ms）' : '笔记服务 HTTP 401'),
        checked_at: new Date().toISOString(),
        cached: false
      })
    })
  })

  await page.goto('/discipline')
  await expect(page.locator('.discipline-result-head')).toBeVisible()
  await expect(page.locator('.note-status-pill')).toHaveText(/笔记：已连接/)
  await expect(page.locator('.market-status-pill')).toHaveText(/行情：已连接/)
  await expect(page.locator('.note-status-pill')).toHaveClass(/ok/)

  // 点击胶囊强制重新检测真实状态；服务异常时立刻显示连接异常而非硬编码已连接。
  statusOk = false
  await page.locator('.note-status-pill').click()
  await expect(page.locator('.note-status-pill')).toHaveText(/笔记：连接异常/)
  await expect(page.locator('.note-status-pill')).toHaveClass(/err/)
  await expect(page.locator('.market-status-pill')).toHaveText(/行情：连接异常/)
  expect(forceRefreshed).toBe(1)

  // 多余提示文字与黄色警告框均已移除。
  await expect(page.getByText('K 线不落库')).toHaveCount(0)
  await expect(page.locator('.discipline-warnings')).toHaveCount(0)
  await expect(page.locator('.discipline-panel')).not.toContainText('指数 1 分钟权限不在免费计划内')

  // 标题与已上传标签均指向 YAF 新标签页。
  const titleLink = page.locator('.discipline-review-title')
  await expect(titleLink).toHaveAttribute('href', noteUrl)
  await expect(titleLink).toHaveAttribute('target', '_blank')
  await expect(titleLink).toContainText(`${reviewDate} 纪律复盘`)
  await expect(page.locator('.discipline-note-link')).toHaveAttribute('href', noteUrl)

  // 评级标签内部横排且文字居中，与标题同行居中，不再错位。
  const alignment = await page.evaluate(() => {
    const tag = document.querySelector('.discipline-verdict-row .n-tag') as HTMLElement
    const content = tag.querySelector('.n-tag__content') as HTMLElement
    const title = document.querySelector('.discipline-review-title strong') as HTMLElement
    const tagRect = tag.getBoundingClientRect()
    const contentRect = content.getBoundingClientRect()
    const titleRect = title.getBoundingClientRect()
    return {
      flexDirection: getComputedStyle(tag).flexDirection,
      tagInnerOffset: contentRect.top + contentRect.height / 2 - (tagRect.top + tagRect.height / 2),
      tagTitleOffset: tagRect.top + tagRect.height / 2 - (titleRect.top + titleRect.height / 2)
    }
  })
  expect(alignment.flexDirection).toBe('row')
  expect(Math.abs(alignment.tagInnerOffset)).toBeLessThanOrEqual(2)
  expect(Math.abs(alignment.tagTitleOffset)).toBeLessThanOrEqual(2)
})

test('纪律页日历弹窗生成指正后自动刷新上方复盘卡片', async ({ page }) => {
  await login(page)
  const today = beijingDateKey()
  let generated = false
  let contextRequests = 0

  await page.route('**/api/discipline/context*', async (route) => {
    contextRequests += 1
    const review = generated
      ? {
          date: today,
          status: 'completed',
          summary: '日历生成的新结论',
          verdict: '合规',
          review: {
            summary: '日历生成的新结论',
            verdict: '合规',
            problems: [],
            trades: [],
            tomorrow_rules: [],
            cooling_line: '保持耐心'
          },
          markdown: '',
          model: '@cf/test-model',
          data_source: '无行情数据（仅交易记录）',
          kline_meta: {},
          note_memo_id: 'memo-from-calendar',
          note_url: 'https://yaf.benttey.de5.net/#tag=test',
          note_uploaded_at: '2026-12-26 00:41:34',
          note_error: null,
          updated_at: '2026-12-26 00:41:34'
        }
      : null
    const response = await route.fetch()
    const json = await response.json()
    json.review = review
    await route.fulfill({ response, json })
  })

  // 日历「生成本日逐笔指正」走后台任务中心：拦截任务创建与任务列表轮询，模拟完成回调驱动卡片刷新。
  await page.route('**/api/background-tasks/discipline-review', async (route) => {
    generated = true
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ job_id: 'e2e-calendar-bg-review', status: 'queued', deduped: false })
    })
  })
  await page.route('**/api/maintenance-jobs**', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ')
    const jobs = generated
      ? [
          {
            id: 'e2e-calendar-bg-review',
            kind: 'discipline_review',
            target_id: today,
            status: 'completed',
            progress: 100,
            total: 100,
            stage: '已完成',
            meta: { date: today, label: `AI 纪律复盘 · ${today}` },
            result: { date: today, verdict: '合规', summary: '日历生成的新结论', note_uploaded: true },
            error: null,
            created_at: nowSql,
            updated_at: nowSql,
            completed_at: nowSql
          }
        ]
      : []
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ jobs })
    })
  })

  await page.goto('/discipline')
  await expect(page.locator('.discipline-prompt')).toBeVisible()

  const todayDay = Number(today.slice(8, 10))
  await page
    .locator('.critique-calendar-panel .calendar-day:not([disabled])', {
      has: page.locator('span', { hasText: new RegExp('^' + todayDay + '$') })
    })
    .first()
    .click()

  const dayModal = page.locator('.critique-day-modal')
  await expect(dayModal.getByRole('button', { name: '生成本日逐笔指正' })).toBeVisible()
  await dayModal.getByRole('button', { name: '生成本日逐笔指正' }).click()

  // 无需刷新页面，上方当日复盘卡片即展示日历生成的新结论。
  await expect(page.locator('.discipline-result-head')).toBeVisible()
  await expect(page.locator('.discipline-summary')).toContainText('日历生成的新结论')
  await expect(page.locator('.discipline-verdict-meta')).toContainText('2026-12-26 00:41:34')
  expect(contextRequests).toBeGreaterThanOrEqual(2)
})

test('当日K线支持多张上传关联、单张移除与自动画买卖点K线保存', async ({ page, context }) => {
  await login(page)
  const date = '2026-11-16'
  await context.request.delete(`/api/daily-charts/${date}`)
  const pngBuffer = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  )

  // 通过接口准备一笔今日交易和两张手动上传的 K 线图。
  const tradeRes = await context.request.post('/api/trades', {
    data: {
      symbol: 'XAUUSD',
      entry_time: `${date} 09:02:00`,
      exit_time: `${date} 09:06:00`,
      direction: '多',
      lots: 0.1,
      return_amount: 12.5
    }
  })
  expect(tradeRes.status()).toBe(201)

  const uploadOne = async (name: string) => {
    const res = await context.request.post('/api/upload', {
      multipart: {
        file: { name, mimeType: 'image/png', buffer: pngBuffer },
        caption: name,
        display_name: name,
        tags: '日K线'
      }
    })
    expect(res.status()).toBeLessThan(300)
    return ((await res.json()) as { id: number }).id
  }
  const img1 = await uploadOne('e2e-kline-1.png')
  const img2 = await uploadOne('e2e-kline-2.png')
  for (const id of [img1, img2]) {
    const link = await context.request.post(`/api/daily-charts/${date}`, { data: { image_id: id, label: '手动上传' } })
    expect(link.status()).toBe(201)
  }

  // 自动获取接口用本地模拟 K 线（画图与上传关联走真实接口，不依赖外部行情）。
  const bars = Array.from({ length: 24 }, (_, i) => {
    const minute = 55 * 0 + i * 5
    const hh = String(9 + Math.floor(minute / 60)).padStart(2, '0')
    const mm = String(minute % 60).padStart(2, '0')
    const base = 2600 + i * 0.4
    return {
      time: `${date} ${hh}:${mm}`,
      open: base,
      high: base + 2.5,
      low: base - 1.5,
      close: base + 1.2,
      volume: 100 + i * 10
    }
  })
  await page.route('**/api/market/daily-chart-context*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        date,
        symbol: 'XAUUSD',
        interval: '5min',
        source_symbol: 'XAU/USD',
        is_proxy: false,
        proxy_note: null,
        day_symbols: ['XAUUSD'],
        bars,
        warmup_bars: bars.slice(0, 4),
        trades: [
          {
            id: 1,
            direction: '多',
            entry_time: `${date} 09:02:00`,
            exit_time: `${date} 09:06:00`,
            entry_price: 2600.5,
            exit_price: 2603.2,
            return_amount: 12.5
          }
        ],
        message: null
      })
    })
  })

  const missingResp1 = page.waitForResponse('**/api/daily-charts/missing-dates')
  await page.goto('/journal')
  await missingResp1
  const card = page.locator('.daily-chart-manager')
  await expect(card.locator('.daily-chart-status-tag')).not.toContainText('读取中')
  await card.locator('input[type="date"]').fill(date)
  await expect(card.locator('.daily-chart-status-tag')).toContainText('已上传 2 张')
  await expect(card.locator('.daily-chart-thumb-card')).toHaveCount(2)

  // 列表中该笔交易不因为两张图而重复出现，标签显示 K线×2。
  const rowTag = page.locator('.journal-table .n-tag').filter({ hasText: 'K线×2' })
  await expect(rowTag.first()).toBeVisible()

  // 打开任一今日交易详情，确认里面展示了 2 张 K 线图。
  const tradeList = (await (await context.request.get('/api/trades?limit=200')).json()) as {
    trades: Array<{ id: number; entry_time: string }>
  }
  const target = tradeList.trades.find((t) => t.entry_time.startsWith(`${date} 09:02`))
  expect(target).toBeTruthy()
  await page.goto(`/journal?trade=${target!.id}`)
  const detail = page.locator('.trade-detail-modal')
  await expect(detail.locator('.detail-image-cell')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(detail).toBeHidden()

  const missingResp2 = page.waitForResponse('**/api/daily-charts/missing-dates')
  await page.goto('/journal', { waitUntil: 'networkidle' })
  await missingResp2
  await card.locator('input[type="date"]').fill(date)
  await expect(card.locator('.daily-chart-status-tag')).toContainText('已上传 2 张')

  // 只移除一张关联。
  await card.locator('.daily-chart-thumb-card').first().getByRole('button', { name: '移除这张' }).click()
  await page.locator('.n-dialog').getByRole('button', { name: '移除这张' }).click()
  await expect(card.locator('.daily-chart-thumb-card')).toHaveCount(1)

  // 打开自动获取弹窗，Canvas 真实绘制后保存 PNG 并追加到当天。
  await page.locator('.auto-kline-open-btn').click()
  const autoModal = page.locator('.auto-kline-modal')
  await expect(autoModal).toBeVisible()
  await expect(autoModal.locator('.auto-kline-meta')).toContainText('已绘制全天 24 根 K 线')
  await expect(autoModal.locator('.auto-kline-meta')).toContainText('当日该品种交易 1 笔')
  // 默认 MT5 墙钟自动转北京 (+6h)，09:02 会落到 15:02（mock 只画到 10:55），切换「不偏移」后立即上图
  await autoModal.getByLabel('时区对齐模式').selectOption('none')
  await expect(autoModal.locator('.auto-kline-meta')).toContainText('已上图 1/1 笔')
  await autoModal.getByLabel('时区对齐模式').selectOption('mt5_auto')

  const canvasStats = await autoModal.locator('canvas').evaluate((el: HTMLCanvasElement) => {
    const ctx = el.getContext('2d')!
    const data = ctx.getImageData(0, 0, el.width, el.height).data
    let nonWhite = 0
    for (let i = 0; i < data.length; i += 40) {
      if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) nonWhite += 1
    }
    return { width: el.width, height: el.height, nonWhite }
  })
  expect(canvasStats.width).toBeGreaterThan(1500)
  expect(canvasStats.nonWhite).toBeGreaterThan(500)

  await autoModal.getByRole('button', { name: `保存并关联到 ${date}` }).click()
  await expect(autoModal.locator('.n-message, .n-alert'))
    .toHaveCount(0)
    .catch(() => {})
  // 等保存完成（按钮 loading 结束且卡片刷新为 2 张）。
  await expect(card.locator('.daily-chart-status-tag')).toContainText('已上传 2 张', { timeout: 20_000 })
  await expect(card.locator('.daily-chart-thumb-card')).toHaveCount(2)

  // 确认新生成的 PNG 在图床里真实可访问。
  const links = (await (await context.request.get(`/api/daily-charts/${date}`)).json()) as {
    charts: Array<{ image_url: string; image_id: number }>
  }
  const firstImg = await context.request.get(links.charts[0].image_url)
  expect(firstImg.status()).toBe(200)

  // 清理测试产生的关联与图床图片，保证测试可重复执行。
  await context.request.delete(`/api/daily-charts/${date}`)
  const allLinks = (await (await context.request.get(`/api/daily-charts/${date}`)).json()) as { charts: unknown[] }
  expect(allLinks.charts).toEqual([])
})

test('移动端每日K线缩略图完整不溢出、详情无重叠、全屏看图支持切换与Esc不穿透', async ({
  browser,
  baseURL,
  context
}) => {
  const page = await context.newPage()
  await page.setViewportSize({ width: 390, height: 844 })
  await login(page)
  const date = '2026-11-17'
  await context.request.delete(`/api/daily-charts/${date}`)

  // 在浏览器里生成一张真实 1920x1320 的 PNG，复现原图尺寸撑爆缩略图的场景。
  const bigPngBase64 = await page.evaluate(() => {
    const c = document.createElement('canvas')
    c.width = 1920
    c.height = 1320
    const g = c.getContext('2d')!
    g.fillStyle = '#ffffff'
    g.fillRect(0, 0, 1920, 1320)
    g.fillStyle = '#e5484d'
    g.fillRect(80, 80, 900, 500)
    return c.toDataURL('image/png').split(',')[1]
  })
  const pngBuffer = Buffer.from(bigPngBase64, 'base64')
  const uploadOne = async (name: string) => {
    const res = await context.request.post('/api/upload', {
      multipart: {
        file: { name, mimeType: 'image/png', buffer: pngBuffer },
        caption: name,
        display_name: name,
        tags: '日K线'
      }
    })
    expect(res.status()).toBeLessThan(300)
    return ((await res.json()) as { id: number }).id
  }
  const img1 = await uploadOne('mobile-kline-a.png')
  const img2 = await uploadOne('mobile-kline-b.png')
  for (const [index, id] of [img1, img2].entries()) {
    const link = await context.request.post(`/api/daily-charts/${date}`, {
      data: { image_id: id, label: index === 0 ? '5min 测试' : '15min 测试' }
    })
    expect(link.status()).toBe(201)
  }

  // 为该固定日期准备一笔可打开详情的交易（测试结束后删除）。
  const createdTrade = await context.request.post('/api/trades', {
    data: { symbol: 'XAUUSD', entry_time: `${date} 10:00:00`, direction: '多', lots: 0.1, return_amount: 10 }
  })
  expect(createdTrade.status()).toBe(201)
  const target = (await createdTrade.json()) as { id: number; entry_time: string }

  await page.goto('/journal', { waitUntil: 'networkidle' })
  const card = page.locator('.daily-chart-manager')
  await card.locator('input[type="date"]').fill(date)
  await expect(card.locator('.daily-chart-thumb-card')).toHaveCount(2)

  // 1. 管理卡片 2 列缩略图：<img> 渲染尺寸必须限制在卡片内，object-fit 为 contain，不再按 1920px 溢出。
  const thumbMetrics = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.daily-chart-manager .daily-chart-thumb-card')] as HTMLElement[]
    return cards.map((el) => {
      const img = el.querySelector('.daily-chart-thumb-img') as HTMLImageElement
      return {
        cardW: el.getBoundingClientRect().width,
        cardY: el.getBoundingClientRect().top,
        imgW: img.getBoundingClientRect().width,
        imgH: img.getBoundingClientRect().height,
        objectFit: getComputedStyle(img).objectFit
      }
    })
  })
  expect(thumbMetrics).toHaveLength(2)
  for (const m of thumbMetrics) {
    expect(m.imgW).toBeLessThanOrEqual(m.cardW)
    expect(m.imgW).toBeLessThan(300)
    expect(m.imgH).toBeLessThan(130)
    expect(m.objectFit).toBe('contain')
  }
  expect(Math.abs(thumbMetrics[0].cardY - thumbMetrics[1].cardY)).toBeLessThan(2)

  // 2. 点击缩略图进入全屏看图器：深黑高不透明遮罩、支持按钮与触屏滑动切换。
  await card.locator('.daily-chart-thumb-btn').first().click()
  const lightbox = page.locator('.image-lightbox')
  await expect(lightbox).toBeVisible()
  await expect(lightbox.locator('.ilb-counter')).toHaveText('1 / 2')
  const lbStyle = await lightbox.evaluate((el) => {
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return { bg: cs.backgroundColor, pos: cs.position, w: r.width, h: r.height }
  })
  expect(lbStyle.pos).toBe('fixed')
  expect(lbStyle.w).toBe(390)
  expect(lbStyle.h).toBe(844)
  expect(lbStyle.bg).toContain('0.94')

  await lightbox.getByRole('button', { name: '下一张' }).click()
  await expect(lightbox.locator('.ilb-counter')).toHaveText('2 / 2')

  // 模拟手指向左滑动（下一张）/ 向右滑动（上一张）
  await lightbox
    .locator('.ilb-stage')
    .dispatchEvent('touchstart', { touches: [{ identifier: 0, clientX: 320, clientY: 420 }] })
  await lightbox
    .locator('.ilb-stage')
    .dispatchEvent('touchend', { changedTouches: [{ identifier: 0, clientX: 180, clientY: 425 }] })
  await expect(lightbox.locator('.ilb-counter')).toHaveText('1 / 2')

  await lightbox.getByRole('button', { name: '关闭图片预览' }).click()
  await expect(lightbox).toBeHidden()

  // 3. 交易详情内：提示文字、图片、图注纵向排列互不重叠；Esc 只关看图器不关闭详情弹窗。
  await page.goto(`/journal?trade=${target.id}`, { waitUntil: 'networkidle' })
  const detail = page.locator('.trade-detail-modal')
  await expect(detail.locator('.detail-image-cell')).toHaveCount(2)
  const boxes = await page.evaluate(() => {
    const root = document.querySelector('.trade-detail-modal') as HTMLElement
    const hint = root.querySelector('.detail-image-hint')!.getBoundingClientRect()
    const cells = [...root.querySelectorAll('.detail-image-cell')].map((c) => {
      const img = c.querySelector('.detail-image-img')!.getBoundingClientRect()
      const cap = c.querySelector('.detail-image-caption')?.getBoundingClientRect()
      return {
        cellW: c.getBoundingClientRect().width,
        imgW: img.width,
        imgTop: img.top,
        imgBottom: img.bottom,
        capTop: cap?.top ?? Infinity
      }
    })
    return { hintBottom: hint.bottom, cells }
  })
  for (const c of boxes.cells) {
    expect(boxes.hintBottom).toBeLessThanOrEqual(c.imgTop + 1)
    expect(c.imgW).toBeGreaterThan(c.cellW - 4)
    expect(c.capTop).toBeGreaterThanOrEqual(c.imgBottom - 1)
  }

  await detail.locator('.detail-image-cell').first().click()
  await expect(lightbox).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(lightbox).toBeHidden()
  await expect(detail).toBeVisible()

  // 清理测试数据
  await context.request.delete(`/api/daily-charts/${date}`)
  for (const id of [img1, img2]) await context.request.delete(`/api/images/${id}`)
  await context.request.delete(`/api/trades/${target.id}`)
  await page.close()

  void browser
  void baseURL
})

test('TradingView 在线行情文案统一、无项目内嵌图表、点击直接新开当天行情且日期框完整不被覆盖', async ({
  page,
  context
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await login(page)
  const date = '2026-11-16'
  await page.request.delete(`/api/daily-charts/${date}`)

  const list = (await (await page.request.get('/api/trades?limit=200')).json()) as {
    trades: Array<{ id: number; entry_time: string; symbol: string }>
  }
  const target = list.trades.find((t) => t.entry_time.startsWith('2026-12-24')) || list.trades[0]
  const targetDate = String(target.entry_time || '').slice(0, 10)
  expect(targetDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  expect(target).toBeTruthy()

  let tvEmbeddedRequests = 0
  page.on('request', (req) => {
    const host = new URL(req.url()).hostname
    if (host.includes('tradingview-widget') || host.includes('s3.tradingview') || host.includes('s.tradingview')) {
      tvEmbeddedRequests += 1
    }
  })
  // 拦截 TV 网页版跳转（不真的访问外网），验证新标签页 URL
  await context.route('https://www.tradingview.com/**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Mock TV</title>' })
  })

  // 1. 日志页：按钮文案为 TradingView 在线行情、日期框宽度充足、不被异步待补日期覆盖
  const missingResp = page.waitForResponse('**/api/daily-charts/missing-dates')
  await page.goto('/journal', { waitUntil: 'networkidle' })
  await missingResp
  const card = page.locator('.daily-chart-manager')
  await expect(card).not.toContainText('TV 在线看图')
  const tvLink = card.getByTestId('journal-tv-link')
  await expect(tvLink).toHaveText('TradingView 在线行情')
  await expect(tvLink).toHaveAttribute('target', '_blank')

  const dateInput = card.locator('input[type="date"]')
  const inputBox = await dateInput.boundingBox()
  expect(inputBox).not.toBeNull()
  expect(inputBox!.width).toBeGreaterThanOrEqual(140) // 不再被压成 47px

  await dateInput.fill(date)
  await page.waitForTimeout(1200)
  expect(await dateInput.inputValue()).toBe(date) // 不被 missing-dates 覆盖跳走

  const href = await tvLink.getAttribute('href')
  expect(href).toBeTruthy()
  const u = new URL(href!)
  expect(u.origin + u.pathname).toBe('https://www.tradingview.com/chart/')
  const tsSec = Number(u.searchParams.get('date'))
  expect(tsSec).toBeGreaterThan(0)
  // 黄金默认对齐当天 MT5 开盘：2026-11-16 仍在冬令时（北京 06:00 = UTC 前一天 22:00）
  expect(new Date(tsSec * 1000).toISOString()).toBe('2026-11-15T22:00:00.000Z')

  // 点击直接在新标签页打开，同时把开盘日期时间复制到剪贴板（Alt+G 粘贴直达）
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const [popup] = await Promise.all([context.waitForEvent('page'), tvLink.click()])
  await popup.waitForLoadState('domcontentloaded')
  expect(popup.url()).toContain('https://www.tradingview.com/chart/')
  expect(popup.url()).toContain('date=')
  const clipText = await page.evaluate(() => navigator.clipboard.readText())
  expect(clipText).toBe('2026-11-16 06:00')
  expect(page.locator('.tv-modal-card')).toHaveCount(0)
  expect(page.locator('iframe.tv-iframe')).toHaveCount(0)
  await popup.close()

  // 2. 交易详情：同样有 TradingView 在线行情直跳链接，无内嵌面板
  await page.goto(`/journal?trade=${target.id}`, { waitUntil: 'networkidle' })
  const detail = page.locator('.trade-detail-modal')
  await expect(detail).toBeVisible()
  const detailTv = detail.getByTestId('tv-open-day-link')
  await expect(detailTv).toBeVisible()
  await expect(detailTv).toContainText('TradingView 在线行情')
  await expect(detailTv).toHaveAttribute('target', '_blank')
  await expect(detail.locator('.tv-fold-card')).toHaveCount(0)
  await expect(detail.locator('iframe.tv-iframe')).toHaveCount(0)
  expect(tvEmbeddedRequests).toBe(0)

  // 详情链接点击同样只开一个标签页，且剪贴板更新为该详情日期的开盘时间（不会开两个窗口或没触发复制）
  await page.evaluate(() => navigator.clipboard.writeText('CLEARED'))
  const pagesBeforeDetail = context.pages().length
  await detailTv.click({ noWaitAfter: true })
  await page.waitForTimeout(1000)
  const pagesAfterDetail = context.pages()
  expect(pagesAfterDetail.length).toBe(pagesBeforeDetail + 1) // 只新增 1 个标签页
  const clipDetail = await page.evaluate(() => navigator.clipboard.readText())
  expect(clipDetail).toMatch(new RegExp(`^${targetDate} \\d{2}:\\d{2}$`)) // 剪贴板开盘日期与所点交易日期一致
  const newTabUrl = pagesAfterDetail[pagesAfterDetail.length - 1].url()
  expect(newTabUrl).toContain('https://www.tradingview.com/chart/')
  await pagesAfterDetail[pagesAfterDetail.length - 1].close()
})

test('图床上传区分类占位直接显示且输入框不再塌陷为0高度', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await login(page)
  await page.goto('/images', { waitUntil: 'networkidle' })
  const meta = page.locator('.upload-meta')
  await expect(meta).toBeVisible()

  const selects = meta.locator('.n-select')
  await expect(selects.nth(0)).toContainText('放入文件夹（可选）')
  await expect(selects.nth(1)).toContainText('选择分类（可选）')
  // 不应处于空字符串被误判为已选中的状态
  await expect(selects.nth(1).locator('.n-base-selection--selected')).toHaveCount(0)

  const inputHeights = await meta
    .locator('.n-input')
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))
  expect(inputHeights.length).toBe(3)
  for (const h of inputHeights) {
    expect(h).toBeGreaterThanOrEqual(30)
  }
  // 可直接输入标签文本（之前因 display:none 完全无法输入）
  await meta.locator('.n-input').first().locator('input').fill('黄金,5M')
  await expect(meta.locator('.n-input').first().locator('input')).toHaveValue('黄金,5M')
})

test('纪律页模块定位支持点击展开后再点关闭，并与模块开关联动', async ({ page }) => {
  await login(page)
  let settingsOverride: Record<string, boolean> = {}
  await page.route('**/api/discipline/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const res = await route.fetch()
    const json = await res.json()
    Object.assign(json.settings, settingsOverride)
    await route.fulfill({ response: res, json })
  })

  await page.goto('/discipline', { waitUntil: 'networkidle' })
  const idx = page.locator('.module-index')
  await expect(idx).toBeVisible()

  // 初始「错误档案」收起
  const errItem = idx.locator('.module-index-item').filter({ hasText: '错误档案' })
  const errSection = page.locator('#disc-sec-errors')
  await expect(errItem).toHaveAttribute('aria-expanded', 'false')
  await expect(errSection.locator('.collapse-pill')).toContainText('展开')

  // 点第 1 次展开
  await errItem.click()
  await expect(errItem).toHaveAttribute('aria-expanded', 'true')
  await expect(errSection.locator('.collapse-pill')).toContainText('收起')

  // 再点第 2 次关闭（核心 bug 验证）
  await errItem.click()
  await expect(errItem).toHaveAttribute('aria-expanded', 'false')
  await expect(errSection.locator('.collapse-pill')).toContainText('展开')

  // 默认展开的「降温卡」同样可先点后收起、再点展开
  const coolItem = idx.locator('.module-index-item').filter({ hasText: '降温卡' })
  await expect(coolItem).toHaveAttribute('aria-expanded', 'true')
  await coolItem.click()
  await expect(coolItem).toHaveAttribute('aria-expanded', 'false')
  await coolItem.click()
  await expect(coolItem).toHaveAttribute('aria-expanded', 'true')

  // 设置中关闭「错误档案」模块后定位格与模块隐藏
  settingsOverride = { errors_enabled: false }
  await page.goto('/discipline', { waitUntil: 'networkidle' })
  await expect(page.locator('.module-index .module-index-item').filter({ hasText: '错误档案' })).toHaveCount(0)
  await expect(page.locator('#disc-sec-errors')).toHaveCount(0)
})

test('交易详情 AI 逐笔指正提供单独立即分析按钮且只分析当前一笔', async ({ page, context }) => {
  await login(page)
  const list = (await (await context.request.get('/api/trades?limit=200')).json()) as {
    trades: Array<{ id: number }>
  }
  const id = list.trades[0].id
  let singleCalls = 0
  let batchCalls = 0

  await page.route('**/api/background-tasks/single-analysis', async (route) => {
    singleCalls += 1
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ job_id: 'e2e-single-job', status: 'queued', deduped: false })
    })
  })
  await page.route('**/api/background-tasks/discipline-review', async (route) => {
    batchCalls += 1
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({ job_id: 'e2e-batch-job', status: 'queued', deduped: false })
    })
  })
  await page.route('**/api/maintenance-jobs**', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ')
    const jobs = singleCalls
      ? [
          {
            id: 'e2e-single-job',
            kind: 'discipline_single_analysis',
            target_id: String(id),
            status: 'completed',
            progress: 100,
            total: 100,
            stage: '已完成',
            meta: { trade_id: id, label: '单笔 AI 分析' },
            result: {
              trade_id: id,
              date: '2026-12-24',
              updated_at: '2026-12-26 12:00:00',
              model: '@cf/test-model',
              used_fallback: false,
              critique: {
                trade_id: id,
                verdict: 'mistake',
                issues: ['情绪化追单', '持仓过短'],
                comment: '单笔专属立即分析点评：这笔开仓后很快平仓。'
              }
            },
            error: null,
            created_at: nowSql,
            updated_at: nowSql,
            completed_at: nowSql
          }
        ]
      : []
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ jobs })
    })
  })

  await page.goto(`/journal?trade=${id}`, { waitUntil: 'networkidle' })
  const card = page.locator('.ai-critique-card')
  await expect(card).toBeVisible()
  const btn = card.locator('.single-analyze-btn')
  await expect(btn).toHaveText('立即分析')
  await btn.click()

  await expect(card).toContainText('单笔专属立即分析点评：这笔开仓后很快平仓。')
  await expect(card).toContainText('情绪化追单')
  await expect(card).toContainText('错误')
  expect(singleCalls).toBe(1)
  expect(batchCalls).toBe(0) // 未触发整天重跑接口
})

test('设置页包含纪律复盘入口、AI 额度展示与功能开关保存且不带退出登录卡片', async ({ page }) => {
  await login(page)
  const baseSettings = {
    ai_review_enabled: true,
    single_analysis_enabled: true,
    auto_upload_note: true,
    module_index_enabled: true,
    calendar_enabled: true,
    cooling_enabled: true,
    errors_enabled: true,
    recent_enabled: true,
    memory_enabled: true,
    label_enabled: true
  }
  const emptyDay = {
    calls: 0,
    success_calls: 0,
    failed_calls: 0,
    rule_fallbacks: 0,
    tokens_in: 0,
    tokens_out: 0,
    neurons: 0,
    has_estimated: false,
    by_model: {}
  }
  const receivedPatches: Array<Record<string, boolean>> = []

  await page.route('**/api/discipline/settings', async (route) => {
    const req = route.request()
    if (req.method() === 'PUT') {
      const patch = req.postDataJSON() as Record<string, boolean>
      receivedPatches.push(patch)
      Object.assign(baseSettings, patch)
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ settings: baseSettings })
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        settings: baseSettings,
        ai_usage: {
          today_key: '2026-12-26',
          free_quota_neurons: 10_000,
          today: {
            ...emptyDay,
            calls: 3,
            success_calls: 3,
            neurons: 650,
            tokens_in: 12000,
            tokens_out: 2000,
            by_model: { '@cf/meta/llama-3.3-70b-instruct-fp8-fast': 3 }
          },
          remaining_neurons: 9_350,
          used_percent: 6.5,
          total_calls_14d: 12,
          days_7: [{ date: '2026-12-26', ...emptyDay, calls: 3, neurons: 650 }],
          note: '测试用量说明'
        }
      })
    })
  })

  // 从设置首页系统分组点击「纪律复盘」卡片进入
  await page.goto('/settings', { waitUntil: 'networkidle' })
  const cardEntry = page.locator('.settings-home-card').filter({ hasText: '纪律复盘' })
  await expect(cardEntry).toBeVisible()
  await cardEntry.click()
  await expect(page).toHaveURL(/\/settings\/discipline/)

  await expect(page.getByText('AI 使用额度（Workers AI）')).toBeVisible()
  await expect(page.locator('.ai-neurons-num')).toHaveText('650')
  await expect(page.locator('.ai-remain-box b')).toContainText('9,350')
  await expect(page.locator('.settings-logout')).toHaveCount(0)

  // 关闭「模块定位卡片」开关 -> 调用 PUT 保存
  const switchRow = page.locator('.disc-switch-row').filter({ hasText: '模块定位卡片' })
  await switchRow.locator('.n-switch').click()
  await expect.poll(() => receivedPatches.length).toBeGreaterThan(0)
  expect(receivedPatches[0]).toEqual({ module_index_enabled: false })
  await expect(switchRow.locator('.n-switch')).toHaveAttribute('aria-checked', 'false')
  await expect(page.locator('.settings-logout')).toHaveCount(0)
})

test('全局任务中心在刷新网页后自动恢复进行中后台任务并在完成后更新状态', async ({ page }) => {
  await login(page)
  let running = true
  const jobId = 'e2e-refresh-recovery-job'
  await page.route('**/api/maintenance-jobs**', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ')
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        jobs: [
          {
            id: jobId,
            kind: 'reconcile_images',
            target_id: null,
            status: running ? 'running' : 'completed',
            progress: running ? 4 : 12,
            total: 12,
            stage: running ? '正在核对 R2 存储对象…' : '已完成',
            meta: { label: 'R2 存储对账' },
            result: running ? null : { checked: 12 },
            error: null,
            created_at: nowSql,
            updated_at: nowSql,
            completed_at: running ? null : nowSql
          }
        ]
      })
    })
  })

  await page.goto('/journal', { waitUntil: 'networkidle' })
  await expect(page.locator('.task-center-fab.has-active')).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('.task-center-fab.has-active')).toContainText('后台任务 1')

  // 模拟用户不小心刷新网页：进行中任务必须重新出现在任务中心。
  await page.reload({ waitUntil: 'networkidle' })
  const fab = page.locator('.task-center-fab.has-active')
  await expect(fab).toBeVisible({ timeout: 10_000 })
  await fab.click()
  const panel = page.locator('.task-center-panel')
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('R2 存储对账')
  await expect(panel).toContainText('正在核对 R2 存储对象…')

  // 服务端任务跑完后轮询自动更新为完成态，且不再显示为活跃任务。
  running = false
  await expect(page.locator('.task-center-fab.has-active')).toHaveCount(0, { timeout: 10_000 })
  await expect(panel).toContainText('已完成')
})
