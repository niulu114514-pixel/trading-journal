import { defineConfig } from '@playwright/test'

const port = Number(process.env.E2E_PORT || 8793)

export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    timezoneId: 'Asia/Shanghai',
    locale: 'zh-CN',
    acceptDownloads: true,
    trace: 'retain-on-failure'
  },
  webServer: {
    command: 'bash e2e/start-server.sh',
    url: `http://127.0.0.1:${port}/api/auth/status`,
    reuseExistingServer: false,
    timeout: 180_000
  }
})
