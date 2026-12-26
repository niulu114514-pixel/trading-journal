import { z } from 'zod'

const SETTINGS_CONFIG_KEY = 'discipline_settings'

export const DEFAULT_DISCIPLINE_SETTINGS = {
  ai_review_enabled: true, // 当日 AI 纪律复盘开关
  single_analysis_enabled: true, // 交易详情单笔立即分析开关
  auto_upload_note: true, // 复盘后自动上传/替换 YAF 笔记
  module_index_enabled: true, // 模块定位卡片
  calendar_enabled: true, // 逐笔指正日历
  cooling_enabled: true, // 降温卡
  errors_enabled: true, // 错误档案
  recent_enabled: true, // 近期最严重错误
  memory_enabled: true, // AI 记忆库
  label_enabled: true, // 历史补标
  auto_mistake_tags_enabled: true, // 规则引擎自动识别行为标签并合并进错误档案（不写改手动标签原值）
  rule_check_enabled: true, // AI 日评包含昨日规则今日验收
  trade_reminder_enabled: true, // 新增交易弹窗显示「今日纪律红线」只读提醒
  auto_daily_review_enabled: false // 每日定时自动复盘（默认关闭，防忘点导致复盘断档）
}

export type DisciplineSettings = typeof DEFAULT_DISCIPLINE_SETTINGS

export const disciplineSettingsPatchSchema = z
  .object({
    ai_review_enabled: z.boolean().optional(),
    single_analysis_enabled: z.boolean().optional(),
    auto_upload_note: z.boolean().optional(),
    module_index_enabled: z.boolean().optional(),
    calendar_enabled: z.boolean().optional(),
    cooling_enabled: z.boolean().optional(),
    errors_enabled: z.boolean().optional(),
    recent_enabled: z.boolean().optional(),
    memory_enabled: z.boolean().optional(),
    label_enabled: z.boolean().optional(),
    auto_mistake_tags_enabled: z.boolean().optional(),
    rule_check_enabled: z.boolean().optional(),
    trade_reminder_enabled: z.boolean().optional(),
    auto_daily_review_enabled: z.boolean().optional(),
    auto_daily_review_time: z.enum(['06:30', '23:30']).optional()
  })
  .strict()

export async function readDisciplineSettings(db: D1Database): Promise<DisciplineSettings> {
  const merged: Record<string, boolean> = { ...DEFAULT_DISCIPLINE_SETTINGS }
  try {
    const row = await db
      .prepare('SELECT config_value FROM app_config WHERE config_key=?')
      .bind(SETTINGS_CONFIG_KEY)
      .first<{ config_value: string }>()
    if (row?.config_value) {
      const parsed = JSON.parse(row.config_value) as Record<string, unknown>
      for (const key of Object.keys(DEFAULT_DISCIPLINE_SETTINGS) as Array<keyof DisciplineSettings>) {
        if (typeof parsed[key] === 'boolean') merged[key] = parsed[key]
      }
    }
  } catch {
    // 读取失败回退默认开启
  }
  return merged as unknown as DisciplineSettings
}

export type AutoDailyReviewTime = '06:30' | '23:30'

export async function readAutoDailyReviewTime(db: D1Database): Promise<AutoDailyReviewTime> {
  try {
    const row = await db
      .prepare('SELECT config_value FROM app_config WHERE config_key=?')
      .bind(SETTINGS_CONFIG_KEY)
      .first<{ config_value: string }>()
    const parsed = row?.config_value ? (JSON.parse(row.config_value) as Record<string, unknown>) : {}
    return parsed.auto_daily_review_time === '23:30' ? '23:30' : '06:30'
  } catch {
    return '06:30'
  }
}

export async function saveDisciplineSettings(db: D1Database, patch: unknown): Promise<DisciplineSettings> {
  const parsed = disciplineSettingsPatchSchema.parse(patch || {})
  const currentBooleans = await readDisciplineSettings(db)
  const nextTime: AutoDailyReviewTime = parsed.auto_daily_review_time ?? (await readAutoDailyReviewTime(db))
  const next: DisciplineSettings = { ...currentBooleans }
  for (const key of Object.keys(DEFAULT_DISCIPLINE_SETTINGS) as Array<keyof DisciplineSettings>) {
    const val = (parsed as Record<string, unknown>)[key]
    if (typeof val === 'boolean') next[key] = val
  }
  const stored = { ...next, auto_daily_review_time: nextTime }
  await db
    .prepare(
      `INSERT INTO app_config (config_key, config_value, description) VALUES (?, ?, '纪律复盘功能开关设置')
       ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`
    )
    .bind(SETTINGS_CONFIG_KEY, JSON.stringify(stored))
    .run()
  return next
}
