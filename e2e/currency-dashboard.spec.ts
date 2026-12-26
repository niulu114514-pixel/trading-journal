import { test, expect, type Page } from '@playwright/test'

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

async function login(page: Page) {
  await page.goto('/login')
  await page.locator('input[type="password"]').first().fill(PASSWORD)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL('**/dashboard')
  await page.waitForSelector('.equity-panel', { timeout: 30_000 })
}

function round2(value: number) {
  return Math.round(value * 100) / 100
}

interface MockBaseTrade {
  id: number
  symbol: string
  direction: string
  lots: number
  entry_time: string
  exit_time: string | null
  usd: number | null
  result: string | null
  dailyRate: number
}

/**
 * 页面级接口模拟：让 USD 原看板与 CNY 折算返回同一批交易，验证原版看板组件直接复用与数值折算。
 * 所有状态只保存在当前测试闭包中，不污染本地 E2E 数据库。
 */
async function installMockRoutes(page: Page) {
  const ym = new Date().toISOString().slice(0, 7)
  const localYm = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
  const month = localYm || ym
  const d1 = `${month}-05`
  const d2 = `${month}-06`
  const d3 = `${month}-07`

  const baseTrades: MockBaseTrade[] = [
    {
      id: 1,
      symbol: 'XAUUSD',
      direction: '多',
      lots: 0.1,
      entry_time: `${d1} 10:00:00`,
      exit_time: `${d1} 10:30:00`,
      usd: 100,
      result: '胜',
      dailyRate: 6.7
    },
    {
      id: 2,
      symbol: 'XAUUSD',
      direction: '空',
      lots: 0.1,
      entry_time: `${d2} 11:00:00`,
      exit_time: `${d2} 11:20:00`,
      usd: -40,
      result: '败',
      dailyRate: 6.8
    },
    {
      id: 3,
      symbol: 'EURUSD',
      direction: '多',
      lots: 0.1,
      entry_time: `${d3} 09:00:00`,
      exit_time: `${d3} 09:20:00`,
      usd: 60,
      result: '胜',
      dailyRate: 6.78
    },
    {
      id: 4,
      symbol: 'EURUSD',
      direction: '多',
      lots: 0.1,
      entry_time: `${d3} 15:00:00`,
      exit_time: null,
      usd: null,
      result: null,
      dailyRate: 7.0
    }
  ]

  const serverSettings: {
    display_currency: 'USD' | 'CNY'
    dual_currency_enabled: boolean
    mode: 'latest' | 'daily' | 'fixed'
    fixed_rate: number | null
  } = {
    display_currency: 'USD',
    dual_currency_enabled: false,
    mode: 'latest',
    fixed_rate: null
  }

  const summaryOf = (rows: Array<{ return_amount: number | null; result: string | null; lots: number }>) => {
    const settled = rows.filter((r) => r.return_amount !== null).map((r) => Number(r.return_amount))
    const pos = settled.filter((v) => v > 0)
    const neg = settled.filter((v) => v < 0)
    const sum = round2(settled.reduce((s, v) => s + v, 0))
    return {
      total: rows.length,
      wins: rows.filter((r) => r.result === '胜').length,
      losses: rows.filter((r) => r.result === '败').length,
      breakevens: rows.filter((r) => r.result === '平').length,
      avg_rr: 2.5,
      rr_count: 3,
      total_lots: round2(rows.reduce((s, r) => s + Number(r.lots || 0), 0)),
      total_return: sum,
      expectancy: settled.length ? round2(sum / settled.length) : 0,
      gross_profit: round2(pos.reduce((s, v) => s + v, 0)),
      gross_loss: round2(Math.abs(neg.reduce((s, v) => s + v, 0))),
      best_trade: settled.length ? Math.max(...settled) : 0,
      worst_trade: settled.length ? Math.min(...settled) : 0,
      avg_win: pos.length ? round2(pos.reduce((s, v) => s + v, 0) / pos.length) : 0,
      avg_loss: neg.length ? round2(neg.reduce((s, v) => s + v, 0) / neg.length) : 0
    }
  }

  const buildCurrencyPayload = () => {
    const latestRate = 7.0
    const converted = baseTrades.map((t) => {
      const rate =
        serverSettings.mode === 'fixed' && serverSettings.fixed_rate !== null
          ? serverSettings.fixed_rate
          : serverSettings.mode === 'daily'
            ? t.dailyRate
            : latestRate
      const cny = t.usd === null ? null : round2(t.usd * rate)
      return {
        ...t,
        return_amount: cny,
        usd_amount: t.usd,
        rate_used: rate,
        rate_date: serverSettings.mode === 'fixed' ? null : t.entry_time.slice(0, 10),
        timeframe: 'M15',
        trade_type: '趋势',
        market_cycle: '上升',
        patterns: '突破',
        risk_reward_ratio: 2.5,
        effective_rr: 2.5
      }
    })
    const settled = converted
      .filter((t) => t.return_amount !== null)
      .map((t) => ({ ...t, return_amount: Number(t.return_amount), usd_amount: Number(t.usd_amount) }))

    const daySummaries: Record<string, ReturnType<typeof summaryOf>> = {}
    for (const day of [d1, d2, d3]) {
      const dayRows = converted.filter((t) => t.entry_time.startsWith(day))
      daySummaries[day] = summaryOf(dayRows)
    }

    const dailySeries = Object.keys(daySummaries)
      .sort((a, b) => b.localeCompare(a))
      .map((day) => {
        const s = daySummaries[day]
        return { period: day, trades: s.total, wins: s.wins, losses: s.losses, total_return: s.total_return }
      })

    const reconcileDays = new Map<string, { usd: number; cny: number; count: number; wins: number; losses: number }>()
    for (const t of settled) {
      const day = t.entry_time.slice(0, 10)
      const item = reconcileDays.get(day) || { usd: 0, cny: 0, count: 0, wins: 0, losses: 0 }
      item.usd += t.usd_amount
      item.cny += t.return_amount
      item.count += 1
      if (t.return_amount > 0) item.wins += 1
      else if (t.return_amount < 0) item.losses += 1
      reconcileDays.set(day, item)
    }
    const dailyReconcile = [...reconcileDays.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, v]) => ({
        date,
        trade_count: v.count,
        usd_net: round2(v.usd),
        cny_net: round2(v.cny),
        rate_avg:
          serverSettings.mode === 'daily'
            ? round2((v.cny / v.usd) * 10000) / 10000
            : serverSettings.mode === 'fixed' && serverSettings.fixed_rate
              ? serverSettings.fixed_rate
              : latestRate,
        mixed: serverSettings.mode === 'daily',
        wins: v.wins,
        losses: v.losses
      }))

    const symbols = [
      {
        symbol: 'XAUUSD',
        trades: 2,
        wins: 1,
        total_return: settled.filter((t) => t.symbol === 'XAUUSD').reduce((s, t) => s + t.return_amount, 0),
        avg_rr: 2.5
      },
      {
        symbol: 'EURUSD',
        trades: 2,
        wins: 1,
        total_return: round2(settled.filter((t) => t.symbol === 'EURUSD').reduce((s, t) => s + t.return_amount, 0)),
        avg_rr: 2.5
      }
    ].map((s) => ({ ...s, total_return: round2(s.total_return) }))

    const effectiveRate =
      serverSettings.mode === 'fixed' && serverSettings.fixed_rate !== null ? serverSettings.fixed_rate : latestRate

    return {
      settings: { ...serverSettings },
      rate_info: {
        mode: serverSettings.mode,
        effective_rate: effectiveRate,
        source: serverSettings.mode === 'fixed' ? 'manual' : 'fx_mcp',
        source_label:
          serverSettings.mode === 'fixed'
            ? '手动固定汇率'
            : serverSettings.mode === 'daily'
              ? '按平仓日历史汇率（USD/CNH 离岸日线收盘）'
              : '最新汇率（FX USD/CNH 离岸人民币）',
        rate_date: serverSettings.mode === 'fixed' ? null : '2026-12-26',
        fetched_at: '2026-12-26 20:30:00',
        cached_days: 60,
        warning: null
      },
      overview: summaryOf(converted),
      symbols,
      daily_series: dailySeries,
      day_summaries: daySummaries,
      usd: (() => {
        const usdDaySummaries: Record<string, ReturnType<typeof summaryOf>> = {}
        for (const day of [d1, d2, d3]) {
          usdDaySummaries[day] = summaryOf(
            converted
              .filter((t) => t.entry_time.startsWith(day))
              .map((t) => ({ return_amount: t.usd_amount, result: t.result, lots: t.lots }))
          )
        }
        const usdDailySeries = Object.keys(usdDaySummaries)
          .sort((a, b) => b.localeCompare(a))
          .map((day) => {
            const s = usdDaySummaries[day]
            return { period: day, trades: s.total, wins: s.wins, losses: s.losses, total_return: s.total_return }
          })
        return {
          overview: summaryOf(baseTrades.map((t) => ({ return_amount: t.usd, result: t.result, lots: t.lots }))),
          symbols: [
            { symbol: 'XAUUSD', trades: 2, wins: 1, total_return: 60, avg_rr: 2.5 },
            { symbol: 'EURUSD', trades: 2, wins: 1, total_return: 60, avg_rr: 2.5 }
          ],
          daily_series: usdDailySeries,
          day_summaries: usdDaySummaries
        }
      })(),
      day_trades: [...converted].sort((a, b) => b.entry_time.localeCompare(a.entry_time) || b.id - a.id),
      trades: settled,
      daily_reconcile: dailyReconcile
    }
  }

  await page.route('**/api/currency/settings', async (route) => {
    if (route.request().method() === 'PUT') {
      const patch = route.request().postDataJSON() as Partial<typeof serverSettings>
      if (patch.display_currency === 'USD' || patch.display_currency === 'CNY') {
        serverSettings.display_currency = patch.display_currency
      }
      if (typeof patch.dual_currency_enabled === 'boolean') {
        serverSettings.dual_currency_enabled = patch.dual_currency_enabled
      }
      if (patch.mode) serverSettings.mode = patch.mode
      if (patch.fixed_rate !== undefined) serverSettings.fixed_rate = patch.fixed_rate
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ settings: { ...serverSettings } })
    })
  })

  await page.route('**/api/currency/overview**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(buildCurrencyPayload())
    })
  })

  // 原 USD 看板接口使用同一批基础交易，验证 USD 原币显示精确还原。
  await page.route('**/api/stats/**', async (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const usdRows = baseTrades.map((t) => ({
      id: t.id,
      symbol: t.symbol,
      direction: t.direction,
      lots: t.lots,
      entry_time: t.entry_time,
      exit_time: t.exit_time,
      return_amount: t.usd,
      result: t.result,
      timeframe: 'M15',
      exit_type: '止盈',
      risk_reward_ratio: 2.5,
      effective_rr: 2.5,
      trade_type: '趋势',
      market_cycle: '上升',
      patterns: '突破'
    }))
    let body: unknown
    if (path.endsWith('/stats/overview')) {
      body = summaryOf(usdRows)
    } else if (path.endsWith('/stats/symbols')) {
      body = [
        { symbol: 'XAUUSD', trades: 2, wins: 1, total_return: 60, avg_rr: 2.5 },
        { symbol: 'EURUSD', trades: 2, wins: 1, total_return: 60, avg_rr: 2.5 }
      ]
    } else if (path.endsWith('/stats/series')) {
      const from = url.searchParams.get('from') || ''
      const to = url.searchParams.get('to') || '9999-12-31'
      const byDay = new Map<string, typeof usdRows>()
      for (const r of usdRows) {
        const day = r.entry_time.slice(0, 10)
        if (day < from || day >= to) continue
        byDay.set(day, [...(byDay.get(day) || []), r])
      }
      const series = [...byDay.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([period, list]) => {
          const s = summaryOf(list)
          return { period, trades: s.total, wins: s.wins, losses: s.losses, total_return: s.total_return }
        })
      body = { granularity: 'day', series }
    } else if (path.endsWith('/stats/equity')) {
      body = { trades: usdRows.filter((r) => r.return_amount !== null) }
    } else if (path.endsWith('/stats/day')) {
      const date = url.searchParams.get('date') || ''
      const list = usdRows.filter((r) => r.entry_time.startsWith(date))
      body = { date, summary: summaryOf(list), trades: list }
    } else {
      await route.fallback()
      return
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })

  return { serverSettings, dates: { d1, d2, d3 } }
}

/** 用 Range 真实文字墨迹宽度与高度检测格子内各纯文字叶子节点不越界、不折行（捕获格内顶出但整页无横向滚动的问题）。 */
async function expectCellTextContained(page: Page, cellSelector: string, leafSelector: string) {
  const issues = await page.evaluate(
    ({ cellSel, leafSel }) => {
      const out: string[] = []
      for (const cell of document.querySelectorAll(cellSel)) {
        const cr = cell.getBoundingClientRect()
        for (const el of cell.querySelectorAll(leafSel)) {
          if (el.children.length > 0) continue
          const node = el as HTMLElement
          if (getComputedStyle(node).display === 'none' || !node.textContent?.trim()) continue
          const range = document.createRange()
          range.selectNodeContents(node)
          const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0)
          if (!rects.length) continue
          const lineTops: number[] = []
          for (const r of rects) {
            if (!lineTops.some((top) => Math.abs(top - r.top) < 3)) lineTops.push(r.top)
          }
          const maxRight = Math.max(...rects.map((r) => r.right))
          const maxBottom = Math.max(...rects.map((r) => r.bottom))
          const minLeft = Math.min(...rects.map((r) => r.left))
          if (maxRight > cr.right - 1.5 || minLeft < cr.left + 1 || maxBottom > cr.bottom - 1 || lineTops.length > 1) {
            out.push(
              `${node.textContent?.trim()}: cellW=${cr.width.toFixed(1)} rightOver=${(maxRight - (cr.right - 1.5)).toFixed(1)} bottomOver=${(maxBottom - (cr.bottom - 1)).toFixed(1)} lines=${lineTops.length}`
            )
          }
        }
      }
      return out
    },
    { cellSel: cellSelector, leafSel: leafSelector }
  )
  expect(issues, `${cellSelector} 内文字超出小卡片`).toEqual([])
}

test('设置里切换 USD/CNY：看板始终复用原版结构与组件，对账明细用日历视图且金额不脱离小卡片', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 })
  const { serverSettings, dates } = await installMockRoutes(page)
  await login(page)

  // 1. 默认 USD：原版看板结构，无顶部 Tab、无独立 CNY 面板、无对账表。
  await expect(page.locator('.page-head h1')).toHaveText('数据看板')
  await expect(page.locator('.currency-tab-btn')).toHaveCount(0)
  await expect(page.locator('.dashboard-currency-tabs')).toHaveCount(0)
  await expect(page.locator('.cny-dashboard-panel')).toHaveCount(0)
  await expect(page.locator('.cny-kpi-grid')).toHaveCount(0)
  await expect(page.locator('.metric-grid .metric-card')).toHaveCount(7)
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+120.00')
  await expect(page.locator('.equity-panel')).toBeVisible()
  await expect(page.locator('.calendar-panel')).toBeVisible()
  await expect(page.locator('.symbols-panel')).toBeVisible()
  await expect(page.locator('.analysis-wrap')).toBeVisible()
  expect(await page.locator('.mobile-tabbar > button').count()).toBe(6)

  // 2. 从设置首页进入「币种与汇率」：文案精简，对账明细默认用日历展示（不再是表格）。
  await page.goto('/settings', { waitUntil: 'networkidle' })
  await page.locator('.settings-home-card').filter({ hasText: '币种与汇率' }).click()
  await expect(page).toHaveURL(/\/settings\/currency$/)
  await expect(page.locator('.settings-logout')).toHaveCount(0)
  await expect(page.locator('.currency-cny-btn')).toBeVisible()
  await expect(page.locator('.currency-cny-btn small')).toHaveText('按金额汇率折算成人民币')
  await expect(page.locator('.currency-usd-btn small')).toHaveText('按原始美元金额显示')
  await expect(page.locator('.currency-reconcile-table')).toHaveCount(0)

  const cal = page.locator('.reconcile-calendar')
  await expect(cal).toBeVisible()
  await expect(page.locator('.reconcile-month-summary')).toContainText('+120.00')
  await expect(page.locator('.reconcile-month-summary')).toContainText('+¥840.00')

  // 默认选中当月最近交易日（d3 = +60 USD / +¥420 CNY）；点击 d1 切换下方精确明细。
  await expect(page.locator('.reconcile-day-detail')).toContainText(dates.d3)
  await expect(page.locator('.reconcile-day-detail')).toContainText('+¥420.00')
  const d1Cell = page.locator(`.reconcile-cell[aria-label^="${dates.d1}"]`)
  await expect(d1Cell).toBeVisible()
  // 格子内无汇率、USD 在上 CNY 在下；汇率只保留在下方明细条的小字里
  await expect(d1Cell).not.toContainText('7.0000')
  await expect(d1Cell.locator('.reconcile-cell-usd')).toContainText('USD +100.00')
  await expect(d1Cell.locator('.reconcile-cell-cny')).toContainText('+¥700.00')
  const usdBox = await d1Cell.locator('.reconcile-cell-usd').boundingBox()
  const cnyBox = await d1Cell.locator('.reconcile-cell-cny').boundingBox()
  expect(usdBox && cnyBox ? usdBox.y < cnyBox.y : false).toBe(true)
  await expect(page.locator('.reconcile-month-summary')).not.toContainText('平均汇率')
  await d1Cell.click()
  await expect(page.locator('.reconcile-day-detail')).toContainText(dates.d1)
  await expect(page.locator('.reconcile-day-detail')).toContainText('+¥700.00')
  await expect(page.locator('.reconcile-day-detail')).toContainText('+100.00')
  await expect(page.locator('.reconcile-day-detail')).toContainText('7.0000')

  // 翻月与回本月
  await page.locator('.reconcile-nav-arrow[aria-label="上个月"]').click()
  await expect(page.locator('.reconcile-month-summary')).not.toContainText('+120.00')
  await page.locator('.reconcile-today-btn').click()
  await expect(page.locator('.reconcile-month-summary')).toContainText('+120.00')

  // 宽屏对账日历文字全部留在格内
  await expectCellTextContained(
    page,
    '.reconcile-cell:not(:disabled)',
    '.reconcile-day-num, .usd-line, .usd-compact, .val-full, .val-compact'
  )

  // 3. 设置切到 CNY：跳回数据看板后 URL 无 currency 参数，全部原版组件原样保留，数值折算为 CNY。
  await page.locator('.currency-cny-btn').click()
  await expect(page.locator('.currency-cny-btn')).toHaveAttribute('aria-checked', 'true')
  await page.locator('.open-dashboard-btn').click()
  await expect(page).toHaveURL(/\/dashboard$/)
  await expect(page.locator('.currency-tab-btn')).toHaveCount(0)
  await expect(page.locator('.cny-dashboard-panel')).toHaveCount(0)
  await expect(page.locator('.metric-grid .metric-card')).toHaveCount(7)
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+840.00')
  await expect(page.locator('.page-head p')).toContainText('人民币 CNY')
  await expect(page.locator('.equity-panel')).toBeVisible()
  await expect(page.locator('.calendar-panel')).toBeVisible()
  await expect(page.locator('.symbols-panel')).toBeVisible()
  await expect(page.locator('.analysis-wrap')).toBeVisible()

  // 日历格子金额与原版当日弹窗都用折算后金额，当日总笔数包含未出结果交易（与原口径一致）。
  const dayCell = page.locator('.calendar-day').filter({ hasText: '+700.00' }).first()
  await expect(dayCell).toBeVisible()
  await dayCell.click()
  await expect(page.locator('.day-modal')).toBeVisible()
  await expect(page.locator('.day-modal').first()).toContainText('· CNY')
  await expect(page.locator('.day-modal .day-stats')).toContainText('+700.00')
  await expect(page.locator('.day-modal .day-trade')).toHaveCount(1)
  await expect(page.locator('.day-modal .day-trade').first()).toContainText('+700.00')
  await page.keyboard.press('Escape')
  await expect(page.locator('.day-modal')).toBeHidden()

  // 4. 设置切汇率口径：按平仓日历史汇率 100*6.7 + (-40)*6.8 + 60*6.78 = 804.8；刷新保持。
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  await page.locator('.currency-mode-btn[data-mode="daily"]').click()
  await expect(page.locator('.currency-mode-btn[data-mode="daily"]')).toHaveAttribute('aria-checked', 'true')
  expect(serverSettings.mode).toBe('daily')
  await page.goto('/dashboard', { waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+804.80')
  await page.reload({ waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+804.80')
  await expect(page).toHaveURL(/\/dashboard$/)

  // 5. 手动固定汇率 7.5 → 120 * 7.5 = 900。
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  await page.locator('.currency-mode-btn[data-mode="fixed"]').click()
  await expect(page.locator('.fixed-rate-input input')).toBeVisible()
  await page.locator('.fixed-rate-input input').fill('7.5')
  await page.locator('.save-fixed-rate-btn').click()
  await expect(page.locator('.currency-mode-btn[data-mode="fixed"]')).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('.fx-rate-card')).toContainText('7.5000')
  await page.goto('/dashboard', { waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+900.00')

  // 6. 切回 USD：原版美元数值与原版副标题原样恢复。
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  await page.locator('.currency-usd-btn').click()
  await expect(page.locator('.currency-usd-btn')).toHaveAttribute('aria-checked', 'true')
  await page.goto('/dashboard', { waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+120.00')
  await expect(page.locator('.page-head p')).toHaveText('交易绩效、收益曲线、盈亏日历与复盘洞察')

  // 7. 在 CNY 模式下验证 360/375/390px 手机宽度日历格文字（Range 墨迹宽度）完全不顶出小卡片，再切回 USD。
  // 恢复最新汇率口径（第 5 步曾切为固定 7.5）并切到 CNY。
  serverSettings.mode = 'latest'
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  await page.locator('.currency-cny-btn').click()
  await expect(page.locator('.currency-cny-btn')).toHaveAttribute('aria-checked', 'true')
  await page.goto('/dashboard', { waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+840.00')
  await expect(page.locator('.calendar-panel.calendar-cny')).toBeVisible()

  for (const width of [360, 375, 390, 768, 1366]) {
    await page.setViewportSize({ width, height: 900 })
    await page.waitForTimeout(120)
    await expectCellTextContained(page, '.calendar-cny .calendar-day:not(:disabled)', ':scope > strong, :scope > small')
  }

  // 设置页对账日历在 360/375px 下同样不允许任何文字伸出小卡片。
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  await expect(page.locator('.reconcile-calendar')).toBeVisible()
  for (const width of [360, 375, 390, 768, 1366]) {
    await page.setViewportSize({ width, height: 900 })
    await page.waitForTimeout(120)
    await expectCellTextContained(
      page,
      '.reconcile-cell:not(:disabled)',
      '.reconcile-day-num, .usd-line, .usd-compact, .val-full, .val-compact'
    )
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
  }

  // 最终把模拟设置切回 USD，确认 USD 日历样式与首卡金额完全恢复原样。
  await page.locator('.currency-usd-btn').click()
  await expect(page.locator('.currency-usd-btn')).toHaveAttribute('aria-checked', 'true')
  await page.goto('/dashboard', { waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+120.00')
  await expect(page.locator('.calendar-panel.calendar-cny')).toHaveCount(0)
})

test('下载图片弹窗内可独立选择 USD 或 CNY：默认跟随设置、实时预览切换、导出互不影响看板设置', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 })
  const { serverSettings } = await installMockRoutes(page)
  serverSettings.display_currency = 'CNY'
  serverSettings.mode = 'latest'

  let cnyOverviewRequests = 0
  let usdEquityRequests = 0
  page.on('request', (req) => {
    if (req.url().includes('/api/currency/overview')) cnyOverviewRequests += 1
    if (req.url().includes('/api/stats/equity')) usdEquityRequests += 1
  })

  await login(page)
  await page.goto('/journal', { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: '下载图片' }).click()
  await page.locator('.n-dropdown-option').filter({ hasText: '收益曲线（PNG）' }).click()

  const dialog = page.locator('.dashboard-image-dialog')
  await expect(dialog).toBeVisible()
  const picker = dialog.locator('.poster-currency-picker')
  await expect(picker).toBeVisible()
  const usdBtn = dialog.locator('.poster-currency-btn.usd')
  const cnyBtn = dialog.locator('.poster-currency-btn.cny')
  const stage = dialog.locator('.poster-preview-stage')

  // 未手动选过报告币种时，跟随设置中的看板币种 CNY。
  await expect(cnyBtn).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 })
  await expect(dialog.locator('.poster-capital-field')).toContainText('CNY')
  await expect(stage).toHaveAttribute('data-syncing', '0', { timeout: 30_000 })
  await expect(dialog.locator('.export-preview-img')).toBeVisible()
  expect(cnyOverviewRequests).toBeGreaterThan(0)

  // CNY 报告下载：文件名带 -CNY 标识。
  const cnyDownloadPromise = page.waitForEvent('download', { timeout: 60_000 })
  await dialog.getByRole('button', { name: '下载高清 PNG' }).click()
  const cnyFilename = (await cnyDownloadPromise).suggestedFilename()
  expect(cnyFilename).toContain('-CNY-')
  expect(cnyFilename.endsWith('.png')).toBe(true)

  // 同一弹窗内切换到 USD：实时预览平滑更新，不再拉取 CNY 接口，文件名不带 -CNY。
  const cnyCallsBeforeUsd = cnyOverviewRequests
  await usdBtn.click()
  await expect(usdBtn).toHaveAttribute('aria-checked', 'true')
  await expect(dialog.locator('.poster-capital-field')).toContainText('USD')
  await expect(stage).toHaveAttribute('data-syncing', '1')
  await expect(stage).toHaveAttribute('data-syncing', '0', { timeout: 30_000 })
  expect(usdEquityRequests).toBeGreaterThan(0)
  expect(cnyOverviewRequests).toBe(cnyCallsBeforeUsd)

  const usdDownloadPromise = page.waitForEvent('download', { timeout: 60_000 })
  await dialog.getByRole('button', { name: '下载高清 PNG' }).click()
  const usdFilename = (await usdDownloadPromise).suggestedFilename()
  expect(usdFilename).not.toContain('-CNY')
  expect(usdFilename).toMatch(/^收益曲线-.*\.png$/)

  // 弹窗内选择 USD 不改动设置里的看板币种（仍为 CNY），也不跳转离开当前页面。
  expect(serverSettings.display_currency).toBe('CNY')
  expect(page.url()).toMatch(/\/journal$/)
  await expect(page.locator('.poster-offscreen-host')).toHaveCount(0)
  await dialog.locator('.poster-dialog-actions').getByRole('button', { name: '关闭' }).click()
  await expect(dialog).toBeHidden()
})

test('设置里的「双币种展示」按钮开启后看板显示 USD/CNY 双币、主币随单选，关闭后恢复原样', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 })
  const { serverSettings, dates } = await installMockRoutes(page)
  serverSettings.display_currency = 'USD'
  serverSettings.dual_currency_enabled = false
  serverSettings.mode = 'latest'

  const patches: Array<Record<string, unknown>> = []
  page.on('request', (req) => {
    if (req.url().includes('/api/currency/settings') && req.method() === 'PUT') {
      patches.push(req.postDataJSON() as Record<string, unknown>)
    }
  })

  await login(page)
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  const dualSwitch = page.locator('.dual-currency-switch')
  await expect(dualSwitch).toBeVisible()
  await expect(dualSwitch).toHaveAttribute('aria-checked', 'false')

  // 1. 打开双币开关：立即保存 dual_currency_enabled=true，不重复拉汇率重算。
  await dualSwitch.click()
  await expect(dualSwitch).toHaveAttribute('aria-checked', 'true')
  expect(serverSettings.dual_currency_enabled).toBe(true)
  expect(patches.some((p) => p.dual_currency_enabled === true)).toBe(true)

  await page.locator('.open-dashboard-btn').click()
  await expect(page).toHaveURL(/\/dashboard$/)
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+120.00')
  await expect(page.locator('.dashboard-dual')).toBeVisible()
  await expect(page.locator('.dual-amount-chip').first()).toContainText('+¥840.00')
  await expect(page.locator('.page-head p')).toContainText('USD/CNY 双币')

  // 日历格直接显示双行金额：主币 +100.00，副币 +¥700.00
  await expect(page.locator('.calendar-panel.calendar-dual')).toBeVisible()
  const d1DualCell = page.locator('.calendar-dual .calendar-day').filter({ hasText: '+100.00' }).first()
  await expect(d1DualCell.locator('.dual-cell-main')).toHaveText('+100.00')
  await expect(d1DualCell.locator('.dual-cell-other')).toContainText('+¥700.00')

  // 当日弹窗与逐笔同时显示 USD 与 CNY
  await d1DualCell.click()
  await expect(page.locator('.day-modal').first()).toContainText('· USD/CNY')
  await expect(page.locator('.day-modal .dual-modal-sub').first()).toContainText('+¥700.00')
  await expect(page.locator('.day-modal .dual-trade-ref').first()).toContainText('+¥700.00')
  await page.keyboard.press('Escape')
  await expect(page.locator('.day-modal')).toBeHidden()

  // 各屏幕宽度下双行格内所有可见文字都不越界、不折行
  for (const width of [360, 375, 390, 768, 1024, 1366]) {
    await page.setViewportSize({ width, height: 900 })
    await page.waitForTimeout(100)
    await expectCellTextContained(
      page,
      '.calendar-dual .calendar-day:not(:disabled)',
      ':scope .dual-cell-head > span, .dual-cell-head > small, .dual-cell-main, .other-full, .other-compact'
    )
  }

  // 2. 主币跟单选走：切单选到 CNY（双币开关仍开），主金额变 CNY、副币附 USD。
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  await expect(page.locator('.dual-currency-switch')).toHaveAttribute('aria-checked', 'true')
  await page.locator('.currency-cny-btn').click()
  await expect(page.locator('.currency-cny-btn')).toHaveAttribute('aria-checked', 'true')
  await page.goto('/dashboard', { waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+840.00')
  await expect(page.locator('.dual-amount-chip').first()).toContainText('+$120.00')
  const cnyMainCell = page.locator('.calendar-dual .calendar-day').filter({ hasText: '+700.00' }).first()
  await expect(cnyMainCell.locator('.dual-cell-main')).toHaveText('+700.00')
  await expect(cnyMainCell.locator('.dual-cell-other')).toContainText('+$100.00')

  // 3. 关闭双币开关：恢复单币 CNY（仍是 CNY 主币，但无双行格、无副币胶囊）。
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  await page.locator('.dual-currency-switch').click()
  await expect(page.locator('.dual-currency-switch')).toHaveAttribute('aria-checked', 'false')
  expect(serverSettings.dual_currency_enabled).toBe(false)
  await page.goto('/dashboard', { waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+840.00')
  await expect(page.locator('.dashboard-dual')).toHaveCount(0)
  await expect(page.locator('.calendar-dual')).toHaveCount(0)
  await expect(page.locator('.dual-amount-chip')).toHaveCount(0)
  await expect(page.locator('.calendar-cny')).toBeVisible()

  // 再切回 USD 单币：与原版完全一致的数字与结构
  await page.goto('/settings/currency', { waitUntil: 'networkidle' })
  await page.locator('.currency-usd-btn').click()
  await expect(page.locator('.currency-usd-btn')).toHaveAttribute('aria-checked', 'true')
  await page.goto('/dashboard', { waitUntil: 'networkidle' })
  await expect(page.locator('.metric-card').first().locator('.metric-value')).toHaveText('+120.00')
  await expect(page.locator('.calendar-dual')).toHaveCount(0)
  expect(dates.d1).toBeTruthy()
})
