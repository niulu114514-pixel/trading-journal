import type { Bindings } from '../app-types'
import { readDisciplineSettings, readAutoDailyReviewTime, type AutoDailyReviewTime } from './discipline-settings'
import { readAiUsageSummary } from './ai-usage'
import { runDayReview } from './discipline-jobs'
import { startWorkflowMaintenanceTask, updateMaintenanceJob } from './maintenance-jobs'

/** 每日自动复盘的 Neurons 用量保护阈值：达到该值后当天不再自动发起 AI 复盘，防止额度失控。 */
export const AUTO_REVIEW_NEURON_GUARD = 6000

export const AUTO_REVIEW_CRONS: Record<AutoDailyReviewTime, string> = {
  '06:30': '30 22 * * *', // UTC 22:30 = 北京时间次日 06:30，复盘昨日
  '23:30': '30 15 * * *' // UTC 15:30 = 北京时间 23:30，复盘当天
}

export function cronToAutoTimeSlot(cron: string): AutoDailyReviewTime | null {
  if (cron === AUTO_REVIEW_CRONS['06:30']) return '06:30'
  if (cron === AUTO_REVIEW_CRONS['23:30']) return '23:30'
  return null
}

/** 计算自动复盘目标交易日（北京时间日期）：06:30 槽位复盘昨日，23:30 槽位复盘当天。 */
export function autoReviewTargetDate(now: Date, slot: AutoDailyReviewTime): string {
  const beijing = new Date(now.getTime() + 8 * 3600 * 1000)
  const todayKey = beijing.toISOString().slice(0, 10)
  if (slot === '23:30') return todayKey
  const [y, m, d] = todayKey.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10)
}

export interface AutoReviewDecision {
  started: boolean
  reason?: string
  date?: string
  job_id?: string
  deduped?: boolean
}

/**
 * Cron 触发时判断是否需要为指定日期补跑自动纪律复盘：
 * - 默认关闭，只有用户在「设置 → 纪律复盘」开启才生效；
 * - 仅启动 Workflow 后台任务（不在 Cron 请求内跑长任务），日评自身的去重索引防并发重复；
 * - 已有复盘、当天无交易、当日 AI 用量超过保护阈值时一律跳过（不覆盖已有笔记、不重复烧额度）。
 */
export async function maybeRunScheduledDisciplineReview(
  env: Bindings,
  executionCtx: ExecutionContext,
  cron: string,
  now: Date = new Date()
): Promise<AutoReviewDecision> {
  const slot = cronToAutoTimeSlot(cron)
  if (!slot) return { started: false, reason: 'not_review_cron' }

  const settings = await readDisciplineSettings(env.DB)
  if (!settings.auto_daily_review_enabled) return { started: false, reason: 'disabled' }
  if (!settings.ai_review_enabled) return { started: false, reason: 'ai_review_disabled' }

  const timeSetting = await readAutoDailyReviewTime(env.DB)
  if (slot !== timeSetting) return { started: false, reason: 'slot_mismatch' }

  const date = autoReviewTargetDate(now, slot)
  const existing = await env.DB.prepare('SELECT trade_date FROM discipline_reviews WHERE trade_date=?')
    .bind(date)
    .first<{ trade_date: string }>()
  if (existing) return { started: false, reason: 'already_exists', date }

  const hasTrade = await env.DB.prepare('SELECT id FROM trades WHERE substr(entry_time,1,10)=? LIMIT 1')
    .bind(date)
    .first()
  if (!hasTrade) return { started: false, reason: 'no_trades', date }

  const usage = await readAiUsageSummary(env.DB)
  if (Number(usage.today.neurons || 0) >= AUTO_REVIEW_NEURON_GUARD) {
    return { started: false, reason: 'quota_guard', date }
  }

  const started = await startWorkflowMaintenanceTask(
    { env, executionCtx },
    {
      kind: 'discipline_review',
      action: 'discipline_review',
      targetId: date,
      dedupeKey: `discipline_review:${date}`,
      stage: '定时自动复盘排队中',
      meta: { date, label: `定时 AI 纪律复盘 · ${date}`, scheduled: true },
      params: { date },
      runInline: async (jobId) => {
        try {
          await runDayReview(env, date, { jobId })
        } catch (error) {
          await updateMaintenanceJob(env, jobId, 'failed', {
            stage: '失败',
            error: String(error instanceof Error ? error.message : error).slice(0, 500)
          })
        }
      }
    }
  )

  return {
    started: !started.deduped,
    reason: started.deduped ? 'deduped_active' : undefined,
    date,
    job_id: started.job_id,
    deduped: started.deduped
  }
}
