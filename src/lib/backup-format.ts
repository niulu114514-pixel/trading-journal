// 备份包在 R2 中的存储格式：目录布局、清单结构。备份/恢复/校验/导出共用这一份定义。

export const BACKUP_PREFIX = '__backups/'
export const BACKUP_TABLES = [
  'users',
  'app_config',
  'settings',
  'trades',
  'monthly_stats',
  'discipline_reviews',
  'discipline_memories',
  'image_folders',
  'images',
  'daily_chart_images',
  'share_links',
  'dashboard_shares',
  'mcp_tokens',
  'scheduled_tasks'
] as const
export const BACKUP_DELETE_ORDER = [...BACKUP_TABLES].reverse()
export type BackupTable = (typeof BACKUP_TABLES)[number]
/** 旧版备份里存在、现已移除的功能表：导入 / 恢复 / 导出旧备份时整表跳过。 */
export const LEGACY_REMOVED_BACKUP_TABLES = new Set<string>([
  'trading_rules',
  'trading_systems',
  'trading_system_nodes',
  'mindmap_versions',
  'trade_strategy_snapshots',
  'trade_rule_checks'
])
/** 旧版备份 trades 记录里已移除的字段，恢复或导入时忽略。 */
export const LEGACY_REMOVED_TRADE_COLUMNS = new Set<string>(['trading_system_id'])
export function isBackupTable(table: string): table is BackupTable {
  return (BACKUP_TABLES as readonly string[]).includes(table)
}
/** 去掉旧备份行里当前表结构已不存在的字段，避免恢复时 INSERT 引用已删除的列。 */
export function omitLegacyColumns(table: string, row: Record<string, unknown>): Record<string, unknown> {
  if (table !== 'trades') return row
  const keys = Object.keys(row).filter((column) => !LEGACY_REMOVED_TRADE_COLUMNS.has(column))
  return Object.fromEntries(keys.map((column) => [column, row[column] ?? null]))
}
// storage='tg' 的条目来自 Telegram 图床：key 是恢复后写入 R2 的位置，image_id 用于同步切换图片记录的存储方式。
export type BackupObject = {
  key: string
  backup_key: string
  size: number
  etag: string
  uploaded: string
  image_id?: number
  storage?: 'r2' | 'tg'
}
export type LegacyBackupManifest = {
  format: 'trading-journal-full-backup'
  version: 1 | 2 | 3
  id: string
  label: string
  created_at: string
  tables: Record<BackupTable, Record<string, unknown>[]>
  objects: BackupObject[]
}
export type BackupTableChunk = { table: BackupTable; key: string; row_count: number; byte_size: number }
export type BackupObjectChunk = { key: string; object_count: number; total_size: number; reused_object_count: number }
export type ChunkedBackupManifest = {
  format: 'trading-journal-full-backup'
  version: 4
  id: string
  label: string
  created_at: string
  table_chunks: BackupTableChunk[]
  object_chunks: BackupObjectChunk[]
  table_count: number
  row_count: number
  object_count: number
  reused_object_count: number
  total_size: number
  warnings?: string[]
}
export type BackupManifest = LegacyBackupManifest | ChunkedBackupManifest

export function isChunkedBackup(manifest: BackupManifest): manifest is ChunkedBackupManifest {
  return manifest.version === 4
}
