-- 全局后台任务中心：扩展 maintenance_jobs 支持纪律 AI 复盘、单笔立即分析、YAF 笔记重传等后台任务，
-- 增加阶段文案 stage、展示元数据 meta_json 与活跃任务去重键 dedupe_key（部分唯一索引防并发重复提交）。
CREATE TABLE maintenance_jobs_v2 (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('verify_backup', 'restore_backup', 'delete_folder', 'reconcile_images', 'gc_backup_objects', 'export_backup', 'import_backup', 'discipline_review', 'discipline_single_analysis', 'discipline_upload_note')),
  target_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  progress INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  stage TEXT,
  meta_json TEXT,
  dedupe_key TEXT,
  result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

INSERT INTO maintenance_jobs_v2 (id,kind,target_id,status,progress,total,result_json,error,created_at,updated_at,completed_at)
  SELECT id,kind,target_id,status,progress,total,result_json,error,created_at,updated_at,completed_at FROM maintenance_jobs;

DROP TABLE maintenance_jobs;
ALTER TABLE maintenance_jobs_v2 RENAME TO maintenance_jobs;

CREATE INDEX idx_maintenance_jobs_created ON maintenance_jobs(created_at DESC);
CREATE INDEX idx_maintenance_jobs_status ON maintenance_jobs(status, updated_at DESC);
CREATE UNIQUE INDEX idx_maintenance_jobs_active_dedupe ON maintenance_jobs(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');
