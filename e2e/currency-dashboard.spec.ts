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

test('数据看板 USD/CNY Tab 切换、刷新保持、三种口径切换、对账表与人民币海报导出', async ({ page }) => {
  await login(page)

  // 状态化模拟后端汇率接口（按保存的 mode/fixed_rate 计算）
  let serverMode: 'latest' | 'daily' | 'fixed' = 'latest'
  let serverFixedRate: number | null = null
  const baseDays = [
    { date: '2026-12-23', usd: 100, rate: 6.7 },
    { date: '2026-12-24', usd: -40, rate: 6.8 },
    { date: '2026-12-25', usd: 60, rate: 6.78 }
  ]
  await page.route('**/api/currency/settings', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback()
    const body = route.request().postDataJSON() as { mode?: typeof serverMode; fixed_rate?: number }
    if (body.mode) serverMode = body.mode
    if (body.fixed_rate !== undefined) serverFixedRate = body.fixed_rate
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ settings: { mode: serverMode, fixed_rate: serverFixedRate } })
    })
  })

  await page.route('**/api/currency/overview**', async (route) => {
    const trades: any[] = []
    const daily = baseDays.map((d, idx) => {
      const rate = serverMode === 'fixed' && serverFixedRate ? serverFixedRate : serverMode === 'daily' ? d.rate : 7.0
      const cny = Math.round(d.usd * rate * 100) / 100
      trades.push({
        id: idx + 1,
        symbol: 'XAUUSD',
        direction: d.usd >= 0 ? '多' : '空',
        lots: 0.1,
        entry_time: `${d.date} 10:00:00`,
        exit_time: `${d.date} 10:30:00`,
        return_amount: cny,
        usd_amount: d.usd,
        rate_used: rate,
        rate_date: d.date,
        result: d.usd >= 0 ? '胜' : '负'
      })
      return {
        date: d.date,
        trade_count: 1,
        usd_net: d.usd,
        cny_net: cny,
        rate_avg: rate,
        mixed: false,
        wins: d.usd > 0 ? 1 : 0,
        losses: d.usd < 0 ? 1 : 0
      }
    })
    const totalCny = Math.round(daily.reduce((s, x) => s + x.cny_net, 0) * 100) / 100
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        settings: { mode: serverMode, fixed_rate: serverFixedRate },
        rate_info: {
          mode: serverMode,
          effective_rate: serverMode === 'fixed' && serverFixedRate ? serverFixedRate : 7.0,
          source: serverMode === 'fixed' ? 'manual' : 'fx_mcp',
          source_label: serverMode === 'fixed' ? '手动固定汇率' : '最新汇率（FX USD/CNH 离岸人民币）',
          rate_date: '2026-12-26',
          fetched_at: '2026-12-26 20:30:00',
          cached_days: 30,
          warning: null
        },
        trades,
        daily_reconcile: daily.reverse(),
        meta_total_cny: totalCny
      })
    })
  })

  await page.goto('/dashboard?currency=cny', { waitUntil: 'networkidle' })
  const panel = page.locator('.cny-dashboard-panel')
  await expect(panel).toBeVisible()
  await expect(page.locator('.currency-tab-btn.cny-tab')).toHaveAttribute('aria-selected', 'true')

  // 固定六项导航未被破坏：桌面侧边导航链接数仍为 6
  const navCount = await page.locator('.mobile-tabbar > button, .mobile-tabbar > a').count()
  expect(navCount).toBe(6)

  // 默认口径 latest=7.0：USD 净盈亏 120 → CNY 840
  await expect(panel.locator('.cny-kpi-grid .metric-card').first()).toContainText('+¥840.00')
  await expect(panel.locator('.cny-kpi-grid .metric-card').first()).toContainText('+120.00 USD')
  await expect(page.locator('.cny-reconcile-table tfoot')).toContainText('+¥840.00')

  // 切换「按平仓日历史汇率」：100*6.7 + (-40)*6.8 + 60*6.78 = 670 - 272 + 406.8 = 804.8
  await page.getByRole('button', { name: '按平仓日历史汇率' }).click()
  await expect(panel.locator('.cny-kpi-grid .metric-card').first()).toContainText('+¥804.80')
  expect(page.url()).toContain('currency=cny')

  // 切换「手动固定汇率」并填入 7.5：120 * 7.5 = 900
  await page.getByRole('button', { name: '手动固定汇率' }).click()
  await page.locator('.cny-fixed-input').fill('7.5')
  await page.getByRole('button', { name: '应用固定汇率' }).click()
  await expect(panel.locator('.cny-kpi-grid .metric-card').first()).toContainText('+¥900.00')

  // 刷新网页仍停留在人民币看板
  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.locator('.cny-dashboard-panel')).toBeVisible()
  await expect(page.locator('.currency-tab-btn.cny-tab')).toHaveAttribute('aria-selected', 'true')

  // 下载人民币报告：预览生成并下载成功，且不请求私有 USD 统计接口
  const usdPosterRequests: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('/api/stats/series')) usdPosterRequests.push(req.url())
  })
  await page.locator('.cny-export-btn').click()
  const dlg = page.locator('.dashboard-image-dialog')
  await expect(dlg).toBeVisible()
  await dlg.locator('.export-preview-img').waitFor({ state: 'visible', timeout: 30_000 })
  await dlg.locator('.poster-preview-stage[data-syncing="0"]').waitFor({ state: 'attached', timeout: 30_000 })
  expect(usdPosterRequests).toEqual([])
  const dlPromise = page.waitForEvent('download', { timeout: 60_000 })
  await dlg.getByRole('button', { name: '下载高清 PNG' }).click()
  expect((await dlPromise).suggestedFilename()).toMatch(/\.png$/)

  // 手机端无横向溢出检查
  const mobilePage = await page.context().newPage()
  await mobilePage.setViewportSize({ width: 390, height: 844 })
  await mobilePage.goto('/dashboard?currency=cny', { waitUntil: 'networkidle' })
  await expect(mobilePage.locator('.cny-dashboard-panel')).toBeVisible()
  const overflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(1)
})
