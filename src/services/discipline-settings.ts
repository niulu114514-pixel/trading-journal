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
  label_enabled: true // 历史补标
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
    label_enabled: z.boolean().optional()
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

export async function saveDisciplineSettings(db: D1Database, patch: unknown): Promise<DisciplineSettings> {
  const parsed = disciplineSettingsPatchSchema.parse(patch || {})
  const next: DisciplineSettings = { ...(await readDisciplineSettings(db)), ...parsed }
  await db
    .prepare(
      `INSERT INTO app_config (config_key, config_value, description) VALUES (?, ?, '纪律复盘功能开关设置')
       ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`
    )
    .bind(SETTINGS_CONFIG_KEY, JSON.stringify(next))
    .run()
  return next
}
