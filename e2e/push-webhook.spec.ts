import { test, expect } from './fixtures'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const PASSWORD = 'e2e-strong-password'
const SETUP_TOKEN = 'e2e-setup-token'

interface ReceivedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  rawBody: string
}

const received: ReceivedRequest[] = []
let server: http.Server
let hookBaseUrl = ''

test.beforeAll(async ({ request, baseURL }) => {
  // 启动真实 HTTP 接收服务器，供本地 wrangler dev Worker 真实发出 Webhook 请求
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf-8')
      received.push({
        method: req.method || 'GET',
        url: req.url || '/',
        headers: req.headers,
        rawBody
      })
      res.setHeader('Content-Type', 'application/json')
      if (req.url?.startsWith('/bizfail')) {
        res.statusCode = 200
        res.end(JSON.stringify({ errcode: 40001, errmsg: '机器人关键词不匹配' }))
        return
      }
      if (req.url?.startsWith('/httpfail')) {
        res.statusCode = 503
        res.end(JSON.stringify({ error: 'service unavailable' }))
        return
      }
      res.statusCode = 200
      res.end(JSON.stringify({ ok: true, received: true }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  hookBaseUrl = `http://127.0.0.1:${port}`

  const base = baseURL || 'http://127.0.0.1:8793'
  const status = await (await request.get(`${base}/api/auth/status`)).json<{ initialized: boolean }>()
  if (!status.initialized) {
    await request.post(`${base}/api/auth/setup`, {
      data: { password: PASSWORD, setup_token: SETUP_TOKEN }
    })
  }
})

test.afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function login(page: import('@playwright/test').Page) {
  await page.goto('/login')
  await page.locator('input[type="password"]').first().fill(PASSWORD)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL('**/dashboard')
  await page.waitForSelector('.equity-panel', { timeout: 30_000 })
}

test('「消息推送」中心：全自定义 Webhook（模板/Headers/Body）、免保存测试、手动推送与历史记录', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 960 })
  await login(page)

  // 从设置首页「系统」分组进入「消息推送」
  await page.goto('/settings')
  await page.locator('.settings-home-card').filter({ hasText: '消息推送' }).click()
  await expect(page).toHaveURL(/\/settings\/push$/)
  await expect(page.locator('.settings-logout')).toHaveCount(0)

  // 清理可能残留的旧测试渠道，保证从干净状态开始
  await page.request.put('/api/push/settings', { data: { channels: [] } })
  await page.reload()
  await expect(page.locator('.push-empty')).toBeVisible()

  // 1. 新建企业微信预设渠道并自定义请求头
  await page.locator('.new-push-channel-btn').click()
  const modal = page.locator('.push-editor-modal')
  await expect(modal).toBeVisible()
  await modal
    .locator('.preset-pill')
    .filter({ hasText: /^企业微信$/ })
    .click()
  await expect(modal.locator('.push-name-input input')).toHaveValue('企业微信')
  await modal.locator('.push-name-input input').fill('E2E 企微推送群')
  await modal.locator('.push-url-input input').fill(`${hookBaseUrl}/wecom?key=e2e-secret-key-999`)
  await modal.locator('.header-mini-btn').filter({ hasText: '+ Authorization' }).click()
  await modal.locator('.header-row-item').last().locator('.header-val-input input').fill('Bearer e2e-bearer-token')

  await modal.locator('.test-current-push-btn').click()
  await expect(modal.locator('.push-test-result.ok')).toBeVisible({ timeout: 20_000 })
  await expect(modal.locator('.push-test-result.ok')).toContainText('推送测试成功')
  await expect(modal.locator('.push-test-result.ok')).toContainText('HTTP 200')

  // 真实 HTTP 服务器收到了 Worker 发出的报文，验证 method、headers、body 模板与换行
  await expect.poll(() => received.filter((r) => r.url.startsWith('/wecom')).length).toBeGreaterThanOrEqual(1)
  const firstReq = received.filter((r) => r.url.startsWith('/wecom'))[0]
  expect(firstReq.method).toBe('POST')
  expect(firstReq.headers['authorization']).toBe('Bearer e2e-bearer-token')
  expect(String(firstReq.headers['content-type'])).toContain('application/json')
  const firstBody = JSON.parse(firstReq.rawBody)
  expect(firstBody.msgtype).toBe('text')
  expect(firstBody.text.content).toContain('交易日志推送测试')
  expect(firstBody.text.content).toContain('\n') // text 为 title+换行+body

  // 请求详情预览里敏感 key 已打码
  await modal.locator('.push-test-result .n-collapse-item__header').click()
  await expect(modal.locator('.rendered-preview')).toContainText('key=***')

  // 2. 保存渠道并检查卡片上的 URL 脱敏展示
  await modal.locator('.save-push-channel-btn').click()
  await expect(modal).toBeHidden()
  const card = page.locator('.push-channel-item').filter({ hasText: 'E2E 企微推送群' })
  await expect(card).toBeVisible()
  await expect(card.locator('.push-channel-url')).toContainText('key=***')
  await expect(card.locator('.push-channel-url')).not.toContainText('e2e-secret-key-999')

  // 3. 手动推送一条含引号与换行的消息
  await page.locator('.manual-title-input input').fill('E2E 手动推送标题')
  await page.locator('.manual-body-input textarea').fill('第一行含 "英文引号" 与 \\反斜杠\n第二行中文与数字 123')
  await page.locator('.send-manual-push-btn').click()
  await expect(page.locator('.manual-result-row.ok').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('.push-log-list')).toContainText('E2E 手动推送标题')

  await expect.poll(() => received.filter((r) => r.rawBody.includes('E2E 手动推送标题')).length).toBe(1)
  const manualReq = received.find((r) => r.rawBody.includes('E2E 手动推送标题'))!
  const manualJson = JSON.parse(manualReq.rawBody)
  expect(manualJson.text.content).toContain('第一行含 "英文引号" 与 \\反斜杠\n第二行中文与数字 123')

  // 4. 测试平台 HTTP 200 但返回 errcode 业务失败
  await page.locator('.new-push-channel-btn').click()
  await expect(modal).toBeVisible()
  await modal.locator('.push-name-input input').fill('会失败的业务测试')
  await modal.locator('.push-url-input input').fill(`${hookBaseUrl}/bizfail`)
  await modal.locator('.test-current-push-btn').click()
  await expect(modal.locator('.push-test-result:not(.ok)')).toBeVisible({ timeout: 20_000 })
  await expect(modal.locator('.push-test-result:not(.ok)')).toContainText('机器人关键词不匹配')
  await modal.getByRole('button', { name: '取消' }).click()
  await expect(modal).toBeHidden()

  // 手机端不溢出
  await page.setViewportSize({ width: 375, height: 812 })
  await page.waitForTimeout(200)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
})

test('定时提醒任务联动「消息推送渠道」，渠道启停与删除持久化生效', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 960 })
  await login(page)

  received.length = 0
  const hookUrl = `${hookBaseUrl}/linked-hook`

  // 直接通过 API 准备一个「未订阅任何自动事件」的渠道，验证定时任务里明确指定渠道时也会推送
  const putRes = await page.request.put('/api/push/settings', {
    data: {
      channels: [
        {
          name: 'E2E 联动专用渠道',
          enabled: true,
          url: hookUrl,
          method: 'POST',
          body_type: 'json',
          headers: [],
          body_template: '{"msgtype":"text","text":{"content":"{{text}}"}}',
          timeout_ms: 10000,
          events: [],
          preset: 'wecom'
        }
      ]
    }
  })
  expect(putRes.ok()).toBeTruthy()
  const savedChannels = (await putRes.json()).channels
  const channelId = savedChannels[0].id

  // 创建提醒定时任务，选择刚建的推送渠道，时间设在 23:59 避免自动触发干扰
  await page.goto('/settings/scheduler')
  await page.locator('.add-reminder-btn').click()
  const taskModal = page.locator('.sched-editor-modal')
  await expect(taskModal).toBeVisible()
  await taskModal.getByPlaceholder('例如：每天凌晨备份').fill('E2E 推送渠道联动提醒')
  await taskModal.locator('.sched-time-input').fill('23:59')
  await taskModal.getByPlaceholder('留空则使用任务名称').fill('喝水休息提醒')
  await taskModal.getByPlaceholder(/休息一下眼睛|复盘当前持仓/).fill('站起来活动五分钟，时间 {{time}}')

  // 选择推送渠道下拉
  await taskModal.locator('.reminder-push-channels-select').click()
  await page.locator('.n-base-select-option:visible').filter({ hasText: 'E2E 联动专用渠道' }).first().click()
  await page.keyboard.press('Escape')

  await taskModal.locator('.save-task-btn').click()
  await expect(taskModal).toBeHidden()

  const taskCard = page.locator('.sched-task-card').filter({ hasText: 'E2E 推送渠道联动提醒' })
  await expect(taskCard).toBeVisible()
  await taskCard.locator('.run-now-btn').click()

  // 等待本地服务器真实收到 POST /linked-hook
  await expect
    .poll(() => received.filter((r) => r.url === '/linked-hook').length, { timeout: 60_000 })
    .toBeGreaterThanOrEqual(1)
  const linkedReq = received.find((r) => r.url === '/linked-hook')!
  const linkedBody = JSON.parse(linkedReq.rawBody)
  expect(linkedBody.msgtype).toBe('text')
  expect(linkedBody.text.content).toContain('喝水休息提醒')
  expect(linkedBody.text.content).toContain('站起来活动五分钟')

  // 回到消息推送页验证启停持久化与删除
  await page.goto('/settings/push')
  const card = page.locator('.push-channel-item').filter({ hasText: 'E2E 联动专用渠道' })
  await expect(card).toBeVisible()
  await card.locator('.push-channel-switch').click()
  await expect(card.locator('.n-tag').filter({ hasText: '已停用' })).toBeVisible({ timeout: 15_000 })

  await page.reload()
  const cardAfterReload = page.locator('.push-channel-item').filter({ hasText: 'E2E 联动专用渠道' })
  await expect(cardAfterReload.locator('.n-tag').filter({ hasText: '已停用' })).toBeVisible()

  await cardAfterReload.locator('.delete-push-btn').click()
  await page
    .getByRole('button', { name: /^(确定|确认)$/ })
    .last()
    .click()
  await expect(page.locator('.push-channel-item').filter({ hasText: 'E2E 联动专用渠道' })).toHaveCount(0)

  // 清理定时任务
  const tasksRes = await (await page.request.get('/api/scheduler/overview')).json()
  for (const t of tasksRes.tasks || []) {
    if (String(t.name).includes('E2E 推送渠道联动提醒')) {
      await page.request.delete(`/api/scheduler/tasks/${t.id}`)
    }
  }
  void channelId
})
