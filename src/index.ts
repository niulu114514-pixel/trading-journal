import { Hono } from 'hono'
import { maybeRunScheduledDisciplineReview } from './services/discipline-cron'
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
  async scheduled(controller: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    // 自动纪律复盘专用 cron（UTC 22:30=北京06:30、UTC 15:30=北京23:30）：只创建 Workflow 实例立即返回，不在 Cron 内跑长任务。
    if (controller.cron !== '0 18 * * *') {
      ctx.waitUntil(
        maybeRunScheduledDisciplineReview(env, ctx, controller.cron).then((result) => {
          console.info('[auto-discipline-review]', JSON.stringify({ cron: controller.cron, ...result }))
        })
      )
      return
    }
    const id = `scheduled-${controller.scheduledTime}`
    // 单个 cron 同时完成备份与未引用对象回收，避免占用额外的 cron 触发器额度。
    ctx.waitUntil(
      env.BACKUP_WORKFLOW.create({
        id,
        params: { backupId: id, scheduled: true, retention: 7 },
        retention: { successRetention: '14 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
    )
    ctx.waitUntil(
      env.BACKUP_WORKFLOW.create({
        id: `gc-${id}`,
        params: { action: 'gc_backup_objects' },
        retention: { successRetention: '7 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
    )
  }
}
