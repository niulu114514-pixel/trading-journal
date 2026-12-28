-- 统一调度器（借鉴 cloud-reminder 的单 Cron 多任务模式）：
-- 单 Cron 每分钟心跳 -> 按预计算 next_run 索引查到期任务 -> D1 run_key 唯一约束原子占位防重 -> Workflow 执行。
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('backup', 'discipline_review', 'reminder')),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  builtin INTEGER NOT NULL DEFAULT 0,
  schedule_type TEXT NOT NULL DEFAULT 'cron' CHECK (schedule_type IN ('cron', 'interval', 'once')),
  cron_expr TEXT NOT NULL DEFAULT '',
  interval_unit TEXT NOT NULL DEFAULT '',
  interval_value INTEGER NOT NULL DEFAULT 0,
  run_at INTEGER,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  params_json TEXT NOT NULL DEFAULT '{}',
  next_run INTEGER,
  last_run INTEGER,
  last_status TEXT NOT NULL DEFAULT '',
  last_detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks(enabled, next_run);

CREATE TABLE IF NOT EXISTS scheduled_task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_name TEXT NOT NULL,
  task_type TEXT NOT NULL,
  run_key TEXT NOT NULL UNIQUE,
  trigger_kind TEXT NOT NULL DEFAULT 'cron' CHECK (trigger_kind IN ('cron', 'manual')),
  scheduled_for INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'skipped')),
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_scheduled_runs_task ON scheduled_task_runs(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scheduled_runs_created ON scheduled_task_runs(created_at DESC);

-- 内置默认任务：与原每天北京时间 02:00 自动备份 + GC 完全对齐（Asia/Shanghai 无夏令时，等价 UTC 18:00）。
INSERT OR IGNORE INTO scheduled_tasks
  (id, type, name, enabled, builtin, schedule_type, cron_expr, interval_unit, interval_value, run_at, timezone, params_json, next_run)
VALUES
  ('builtin-backup-daily', 'backup', '每日自动备份与对象回收', 1, 1, 'cron', '0 2 * * *', '', 0, NULL, 'Asia/Shanghai', '{"retention":7,"run_gc":true}', NULL),
  ('builtin-ai-daily-review', 'discipline_review', '每日 AI 纪律复盘', 0, 1, 'cron', '0 2 * * *', '', 0, NULL, 'Asia/Shanghai', '{"date_mode":"yesterday","skip_existing":true,"neuron_guard":6000}', NULL);
