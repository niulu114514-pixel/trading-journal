import { test as base, expect } from '@playwright/test'

/**
 * 共享 E2E fixture：测试结束关闭页面前先等待网络排空（在途 API 响应正常完成后再关闭连接）。
 * 避免浏览器直接硬断仍在流式返回的连接导致本地 wrangler ProxyWorker 报 Network connection lost 并退出整个 dev server。
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    await use(page)
    if (!page.isClosed()) {
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined)
    }
  }
})

export { expect, type Page, type Locator } from '@playwright/test'
