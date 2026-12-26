import type { Hono } from 'hono'
import type { AppEnv } from '../app-types'
import { z } from 'zod'
import { currencySettingsPatchSchema, getCurrencyOverview, saveCurrencySettings } from '../services/currency'

export function registerCurrencyRoutes(app: Hono<AppEnv>): void {
  // 挂在 registerAuthRoutes 的 app.use('/api/*') 之后，自动要求登录鉴权（公开分享页不可访问）。
  app.get('/api/currency/settings', async (context) => {
    return context.json({ settings: await (await import('../services/currency')).readCurrencySettings(context.env.DB) })
  })

  app.put('/api/currency/settings', async (context) => {
    try {
      const raw = await context.req.json().catch(() => ({}))
      currencySettingsPatchSchema.parse(raw)
      const settings = await saveCurrencySettings(context.env.DB, raw)
      return context.json({ settings })
    } catch (error) {
      const message =
        error instanceof z.ZodError
          ? error.issues[0]?.message || '设置参数格式不正确'
          : error instanceof Error
            ? error.message
            : '保存设置失败'
      return context.json({ error: message }, 400)
    }
  })

  app.get('/api/currency/overview', async (context) => {
    const refresh = context.req.query('refresh') === '1'
    const data = await getCurrencyOverview(context.env, { refresh })
    return context.json(data, 200, { 'Cache-Control': 'no-store' })
  })
}
