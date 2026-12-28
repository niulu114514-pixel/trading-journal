import { test, expect } from './fixtures'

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

test('设置「AI 模型接口」：IP:端口地址、自动获取模型、多选与手动输入、排序、来源模式与测试对话', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 960 })
  await login(page)

  const state = {
    settings: { provider_mode: 'cf_only', base_url: '', models: [] as string[], timeout_ms: 60_000 },
    api_key_set: false
  }
  let savedBody: Record<string, any> | null = null
  let fetchModelsCalls = 0

  await page.route('**/api/ai-models/settings', async (route) => {
    if (route.request().method() === 'PUT') {
      savedBody = route.request().postDataJSON() as Record<string, any>
      Object.assign(state.settings, {
        provider_mode: savedBody.provider_mode,
        base_url: savedBody.base_url,
        models: savedBody.models,
        timeout_ms: savedBody.timeout_ms
      })
      if (savedBody.api_key) state.api_key_set = true
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ settings: state.settings, api_key_set: state.api_key_set })
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        settings: state.settings,
        api_key_set: state.api_key_set,
        api_key_masked: state.api_key_set ? '••••••••' : '',
        cf_models: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/openai/gpt-oss-20b', '@cf/zai-org/glm-4.7-flash'],
        provider_mode_options: [
          { value: 'cf_only', label: '仅用 Cloudflare 内置模型', hint: '默认模式' },
          { value: 'custom_only', label: '仅用自定义模型', hint: '只调用自定义接口' },
          { value: 'custom_first', label: '自定义优先 · CF 兜底', hint: '先自定义失败回退 CF' },
          { value: 'cf_first', label: 'CF 优先 · 自定义兜底', hint: '先 CF 失败回退自定义' }
        ]
      })
    })
  })

  await page.route('**/api/ai-models/fetch-models', async (route) => {
    fetchModelsCalls += 1
    const body = route.request().postDataJSON() as Record<string, any>
    if (body.base_url !== 'http://192.168.1.50:8000/v1') {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: '地址不匹配' })
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        models: ['qwen2.5:14b', 'deepseek-r1:8b', 'llama3.2:3b'],
        count: 3,
        from_cache: false,
        latency_ms: 45,
        endpoint: 'http://192.168.1.50:8000/v1/models',
        warning: null
      })
    })
  })

  await page.route('**/api/ai-models/test-chat', async (route) => {
    const body = route.request().postDataJSON() as Record<string, any>
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, model: body.model, reply: '正常', latency_ms: 820 })
    })
  })

  // 从设置首页「系统」分组点击 AI 模型接口卡进入
  await page.goto('/settings', { waitUntil: 'networkidle' })
  await page.locator('.settings-home-card').filter({ hasText: 'AI 模型接口' }).click()
  await expect(page).toHaveURL(/\/settings\/ai-models$/)
  await expect(page.locator('.settings-logout')).toHaveCount(0)
  await expect(page.locator('.settings-side-item').filter({ hasText: 'AI 模型接口' })).toHaveClass(/active/)

  // 选择「自定义优先 · CF 兜底」并填 IP:端口 HTTP 地址与 Key
  await page.locator('.provider-mode-btn[data-mode="custom_first"]').click()
  await page.locator('.base-url-input input').fill('http://192.168.1.50:8000/v1')
  await page.locator('.api-key-input input').fill('sk-e2e-custom-key')

  // 自动获取模型
  await page.locator('.fetch-models-btn').click()
  await expect(page.locator('.fetch-meta-text')).toContainText('获取到 3 个模型')
  expect(fetchModelsCalls).toBe(1)

  // 下拉多选 2 个模型
  await page.locator('.models-select').click()
  const menu = page.locator('.n-select-menu:visible').last()
  await menu.locator('.n-base-select-option').filter({ hasText: 'qwen2.5:14b' }).first().click()
  await menu.locator('.n-base-select-option').filter({ hasText: 'deepseek-r1:8b' }).first().click()
  await page.keyboard.press('Escape')

  // 手动输入一个未在列表中的模型名并回车添加（tag 模式）
  await page.locator('.models-select').click()
  await page.keyboard.type('my-local-finetuned:7b', { delay: 20 })
  const createdOption = page
    .locator('.n-base-select-option:visible')
    .filter({ hasText: 'my-local-finetuned:7b' })
    .last()
  await expect(createdOption).toBeVisible({ timeout: 10_000 })
  await createdOption.click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.model-order-chip')).toHaveCount(3, { timeout: 10_000 })

  // 顺序列表应有 3 个模型；把第 2 个模型 deepseek-r1:8b 上移到第 1 位
  const chips = page.locator('.model-order-chip')
  await expect(chips).toHaveCount(3)
  await chips.nth(1).locator('button[title="上移"]').click()
  await expect(page.locator('.model-order-chip').first()).toContainText('deepseek-r1:8b')

  // 测试对话（使用第 1 个模型 deepseek-r1:8b）
  await page.locator('.test-chat-btn').click()
  await expect(page.locator('.test-result-alert')).toContainText('连接成功')
  await expect(page.locator('.test-result-alert')).toContainText('deepseek-r1:8b')
  await expect(page.locator('.test-result-alert')).toContainText('0.82s')

  // 保存并检查提交给后端的完整参数
  await page.locator('.save-ai-models-btn').click()
  await expect(page.locator('.current-mode-tag')).toContainText('自定义优先')
  expect(savedBody).not.toBeNull()
  expect(savedBody!.provider_mode).toBe('custom_first')
  expect(savedBody!.base_url).toBe('http://192.168.1.50:8000/v1')
  expect(savedBody!.api_key).toBe('sk-e2e-custom-key')
  expect(savedBody!.models[0]).toBe('deepseek-r1:8b')
  expect(savedBody!.models).toContain('my-local-finetuned:7b')

  // 手机端无横向溢出
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(200)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
})

test('设置「定时任务与提醒」：真实后端建任务、Cron 预览、本地 Workflow 立即运行、开关同步、编辑与删除', async ({
  page
}) => {
  await page.setViewportSize({ width: 1366, height: 980 })
  await login(page)

  await page.goto('/settings', { waitUntil: 'networkidle' })
  await page.locator('.settings-home-card').filter({ hasText: '定时任务与提醒' }).click()
  await expect(page).toHaveURL(/\/settings\/scheduler$/)
  await expect(page.locator('.settings-logout')).toHaveCount(0)

  // 默认内置任务存在：每日 02:00 备份开启、每日 AI 复盘存在
  const backupCard = page.locator('.sched-task-card').filter({ hasText: '每日自动备份与对象回收' })
  await expect(backupCard).toBeVisible()
  await expect(backupCard.locator('.sched-task-sched')).toContainText('每天 02:00')
  await expect(backupCard.locator('.sched-task-meta')).toContainText('02:00')
  await expect(page.locator('.sched-status-item').first()).toContainText('仅 1 个触发器')

  // 新建定时提醒：可视化选每天 09:45，实时预览出下次运行时间
  await page.locator('.add-reminder-btn').click()
  const modal = page.locator('.sched-editor-modal')
  await expect(modal).toBeVisible()
  await modal.getByPlaceholder('例如：每天凌晨备份').fill('E2E 喝水提醒')
  await modal.locator('.sched-time-input').fill('09:45')
  await expect(modal.locator('.sched-preview-box')).toContainText('每天 09:45', { timeout: 15_000 })
  await expect(modal.locator('.sched-preview-box')).toContainText('09:45', { timeout: 15_000 })

  await modal.getByPlaceholder('留空则使用任务名称').fill('E2E 提醒标题')
  await modal.locator('textarea').fill('记得喝水休息（{{date}}）')
  await modal.locator('.save-task-btn').click()
  await expect(modal).toBeHidden()

  const createdCard = page.locator('.sched-task-card').filter({ hasText: 'E2E 喝水提醒' })
  await expect(createdCard).toBeVisible()
  await expect(createdCard.locator('.sched-task-sched')).toContainText('每天 09:45')

  // 立即运行（真实本地 Workflow 或内联执行）-> 轮询直至运行记录与站内提醒出现
  await createdCard.locator('.run-now-btn').click()
  await expect(page.locator('.sched-reminders-card')).toContainText('E2E 提醒标题', { timeout: 45_000 })
  await expect(page.locator('.sched-reminders-card')).toContainText('记得喝水休息（20', { timeout: 20_000 }) // {{date}} 已替换为真实日期
  await expect(page.locator('.sched-runs-card')).toContainText('E2E 喝水提醒', { timeout: 20_000 })

  // 先等本次运行记录彻底完成，再做开关操作（避免本地 Workflow loopback 并发峰值）
  await expect
    .poll(
      async () => {
        try {
          const res = await page.request.get('/api/scheduler/overview')
          if (!res.ok()) return false
          const ov = await res.json()
          const task = ov.tasks.find((t: any) => t.name === 'E2E 喝水提醒')
          return task?.last_status === 'completed'
        } catch {
          return false
        }
      },
      { timeout: 45_000, intervals: [800, 1500, 2000] }
    )
    .toBe(true)

  // 开关切换：关闭后 API 确认 enabled=false，再开启（轮询容错瞬时响应）
  const fetchTaskEnabled = async () => {
    try {
      const res = await page.request.get('/api/scheduler/overview')
      if (!res.ok()) return undefined
      const ov = await res.json()
      return ov.tasks.find((t: any) => t.name.startsWith('E2E 喝水提醒'))?.enabled
    } catch {
      return undefined
    }
  }
  await createdCard.locator('.task-enable-switch').click()
  await expect.poll(fetchTaskEnabled, { timeout: 30_000, intervals: [800, 1500, 2000] }).toBe(false)
  await createdCard.locator('.task-enable-switch').click()
  await expect.poll(fetchTaskEnabled, { timeout: 30_000, intervals: [800, 1500, 2000] }).toBe(true)

  // 编辑名称与自定义 Cron 模式
  await createdCard.locator('.edit-task-btn').click()
  await expect(modal).toBeVisible()
  await modal.getByPlaceholder('例如：每天凌晨备份').fill('E2E 喝水提醒（改）')
  await modal.locator('.switch-line-label').filter({ hasText: '手动输入 Cron 表达式' }).locator('.n-switch').click()
  await modal.locator('.cron-expr-input input').fill('0 */2 * * *')
  await expect(modal.locator('.sched-preview-box')).toContainText('2 小时', { timeout: 15_000 })
  await modal.locator('.save-task-btn').click()
  await expect(modal).toBeHidden()
  await expect(page.locator('.sched-task-card').filter({ hasText: 'E2E 喝水提醒（改）' })).toBeVisible()

  // 新建定时备份并选每周二 03:15，验证可视化构建 Cron 后不运行直接删除，不触发额外备份
  await page.locator('.add-backup-btn').click()
  await expect(modal).toBeVisible()
  await modal.locator('.n-form-item').filter({ hasText: '重复频率' }).locator('.n-select').click()
  await page
    .locator('.n-select-menu:visible')
    .last()
    .locator('.n-base-select-option')
    .filter({ hasText: '每周（选星期几）' })
    .click()
  await modal.locator('.dow-chips button[data-dow="2"]').click() // 先加选周二（此时有 2 项可取消周一）
  await modal.locator('.dow-chips button[data-dow="1"]').click() // 再取消周一
  await modal.locator('.sched-time-input').fill('03:15')
  await expect(modal.locator('.sched-preview-box')).toContainText('每周二 03:15', { timeout: 15_000 })
  await modal.getByPlaceholder('例如：每天凌晨备份').fill('E2E 周二备份')
  await modal.locator('.save-task-btn').click()
  await expect(modal).toBeHidden()
  const tueCard = page.locator('.sched-task-card').filter({ hasText: 'E2E 周二备份' })
  await expect(tueCard.locator('.sched-task-sched')).toContainText('每周二 03:15')

  // 清理两个测试任务
  for (const name of ['E2E 周二备份', 'E2E 喝水提醒（改）']) {
    const card = page.locator('.sched-task-card').filter({ hasText: name })
    await card.locator('.delete-task-btn').click()
    await page.locator('.n-dialog').getByRole('button', { name: '删除' }).click()
    await expect(card).toHaveCount(0)
  }

  // 纪律设置页同步检查：调度器侧把内置 AI 复盘开关打开后，纪律设置页的开关同步为开启
  const builtinAi = page.locator('.sched-task-card').filter({ hasText: '每日 AI 纪律复盘' })
  await expect(builtinAi).toBeVisible()
  await builtinAi.locator('.task-enable-switch').click()
  await expect
    .poll(
      async () => {
        try {
          const res = await page.request.get('/api/discipline/settings')
          if (!res.ok()) return undefined
          return (await res.json()).settings.auto_daily_review_enabled
        } catch {
          return undefined
        }
      },
      { timeout: 30_000 }
    )
    .toBe(true)
  await page.goto('/settings/discipline', { waitUntil: 'networkidle' })
  await expect(page.getByRole('switch', { name: '启用每日自动纪律复盘' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('.scheduler-settings-link')).toBeVisible()
  // 恢复默认关闭，不干扰其他 E2E 测试
  await page.getByRole('switch', { name: '启用每日自动纪律复盘' }).click()
  await expect
    .poll(
      async () => {
        try {
          const res = await page.request.get('/api/discipline/settings')
          if (!res.ok()) return undefined
          return (await res.json()).settings.auto_daily_review_enabled
        } catch {
          return undefined
        }
      },
      { timeout: 30_000 }
    )
    .toBe(false)

  // 手机端无横向溢出
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/settings/scheduler', { waitUntil: 'networkidle' })
  await expect(page.locator('.sched-task-card').first()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
})
