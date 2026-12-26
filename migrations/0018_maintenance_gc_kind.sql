-- Allow the backup object GC job to be recorded in maintenance_jobs.
-- SQLite cannot ALTER a CHECK constraint in place, so rebuild the table while
-- preserving existing rows and indexes.
CREATE TABLE maintenance_jobs_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('verify_backup', 'restore_backup', 'delete_folder', 'reconcile_images', 'gc_backup_objects')),
  target_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  progress INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
INSERT INTO maintenance_jobs_new (id,kind,target_id,status,progress,total,result_json,error,created_at,updated_at,completed_at)
  SELECT id,kind,target_id,status,progress,total,result_json,error,created_at,updated_at,completed_at FROM maintenance_jobs;
DROP TABLE maintenance_jobs;
ALTER TABLE maintenance_jobs_new RENAME TO maintenance_jobs;
CREATE INDEX idx_maintenance_jobs_created ON maintenance_jobs(created_at DESC);
