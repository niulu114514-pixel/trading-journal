import { Hono } from 'hono'
import { runSchedulerTick } from './services/scheduler'
import { getSchedulerBackupRunner } from './routes/backups'
import { registerAiModelRoutes } from './routes/ai-models'
import { registerSchedulerRoutes } from './routes/scheduler'
import { registerPushRoutes } from './routes/push'
import type { AppEnv, Bindings } from './app-types'
import { d1SessionConstraint, sessionBackedDatabase } from './lib/d1-session'
import { registerSecurityMiddleware } from './middleware/security'
import { registerAuthRoutes } from './routes/auth'
import { registerSettingsRoutes } from './routes/settings'
import { registerStatsRoutes } from './routes/stats'
import { registerTradeRoutes } from './routes/trades'
import { registerMcpTokenRoutes } from './routes/mcp-tokens'
import { registerShareRoutes } from './routes/shares'
import { registerDashboardShareRoutes } from './routes/dashboard-shares'
import { registerBackupRoutes } from './routes/backups'
import { registerMcpRoutes } from './mcp/handler'
import { rebuildMonth, updateMonthlyStats } from './services/monthly-stats'
import { registerImageRoutes, serveTelegramImage } from './routes/images'
import { registerDisciplineRoutes } from './routes/discipline'
import { registerMarketRoutes } from './routes/market'
import { registerCurrencyRoutes } from './routes/currency'
import { registerBackgroundTaskRoutes } from './routes/background-tasks'

export { hashSessionToken } from './routes/auth'
export { base64ToArrayBuffer } from './routes/images'
export {
  BackupWorkflow,
  backupTelegramImages,
  restoreChunkedBackupWithSteps,
  runBackupObjectGc
} from './routes/backups'

const app = new Hono<AppEnv>()
registerSecurityMiddleware(app)
registerAuthRoutes(app)
registerSettingsRoutes(app)
registerStatsRoutes(app)
registerTradeRoutes(app, { updateMonthlyStats, rebuildMonth })
registerMcpTokenRoutes(app)
registerShareRoutes(app, { serveTelegramImage })
registerDashboardShareRoutes(app)
registerBackupRoutes(app)
registerMcpRoutes(app)
registerImageRoutes(app)
registerBackgroundTaskRoutes(app)
registerDisciplineRoutes(app)
registerMarketRoutes(app)
registerCurrencyRoutes(app)
registerAiModelRoutes(app)
registerSchedulerRoutes(app)
registerPushRoutes(app)

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    let session: D1DatabaseSession
    try {
      session = env.DB.withSession(d1SessionConstraint(request))
    } catch {
      session = env.DB.withSession('first-primary')
    }
    const requestEnv: Bindings = { ...env, DB: sessionBackedDatabase(env.DB, session), REQUEST_DB_SESSION: session }
    const response = await app.fetch(request, requestEnv, ctx)
    const bookmark = session.getBookmark()
    if (bookmark) response.headers.set('X-D1-Bookmark', bookmark)
    return response
  },
  // 借鉴 cloud-reminder：账户只挂这 1 个 Cron（* * * * * 每分钟心跳），在心跳内派发任意多个用户自定义定时任务。
  // 默认任务仍包含每天北京时间 02:00 的完整备份与对象回收（配置存 D1 scheduled_tasks 表，时间可在设置页改）。
  async scheduled(controller: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    const now = new Date(controller.scheduledTime || Date.now())
    ctx.waitUntil(
      runSchedulerTick(env, ctx, now, getSchedulerBackupRunner()).catch((err) =>
        console.error('[scheduler-tick-error]', String(err instanceof Error ? err.message : err))
      )
    )
  }
}
