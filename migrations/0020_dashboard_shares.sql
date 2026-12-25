-- 数据看板只读分享：无需登录即可查看看板与交易日志，可设置到期时间（NULL 表示永不过期）。
CREATE TABLE IF NOT EXISTS dashboard_shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dashboard_shares_token ON dashboard_shares(token);
CREATE INDEX IF NOT EXISTS idx_dashboard_shares_expiry ON dashboard_shares(expires_at) WHERE revoked_at IS NULL;
