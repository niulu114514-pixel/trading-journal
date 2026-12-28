export interface InAppReminderItem {
  id: string
  title: string
  body: string
  task_name: string
  created_at: string
}

export async function readInAppReminders(db: D1Database): Promise<InAppReminderItem[]> {
  const row = await db
    .prepare('SELECT config_value FROM app_config WHERE config_key=?')
    .bind('in_app_reminders')
    .first<{ config_value: string }>()
  try {
    const list = row?.config_value ? JSON.parse(row.config_value) : []
    return Array.isArray(list) ? list.slice(0, 50) : []
  } catch {
    return []
  }
}

export async function appendInAppReminder(db: D1Database, item: InAppReminderItem): Promise<void> {
  const current = await readInAppReminders(db)
  if (current.some((r) => r.id === item.id)) return // 幂等：Workflow 步骤重试不会重复插入同一条提醒
  await db
    .prepare(
      `INSERT INTO app_config (config_key, config_value, description) VALUES ('in_app_reminders', ?, '定时提醒最近站内消息（最多保留 50 条）')
       ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`
    )
    .bind(JSON.stringify([item, ...current].slice(0, 50)))
    .run()
}
