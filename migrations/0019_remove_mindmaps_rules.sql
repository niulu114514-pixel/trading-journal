-- 移除脑图与交易规则功能：清理相关表、交易关联列、分享记录与设置分类。
-- 交易、图片、月度统计、账号、MCP 密钥等其它数据保持不变。
-- 旧版备份（含已移除的表 / trades.trading_system_id 字段）仍可导入与恢复：
-- 应用层会跳过这些表并忽略该字段，因此这里可以直接删除。

PRAGMA defer_foreign_keys = TRUE;

-- 1. 清理指向脑图的分享记录（以及对应的密码尝试记录）
DELETE FROM share_unlock_attempts WHERE share_id IN (SELECT id FROM share_links WHERE target_type = 'mindmap');
DELETE FROM share_links WHERE target_type = 'mindmap';

-- 2. 按外键依赖顺序删除脑图与规则相关的表
DROP TABLE IF EXISTS trade_rule_checks;
DROP TABLE IF EXISTS trade_strategy_snapshots;
DROP TABLE IF EXISTS mindmap_versions;
DROP TABLE IF EXISTS trading_system_nodes;
DROP TABLE IF EXISTS trading_rules;
DROP TABLE IF EXISTS trading_systems;

-- 3. trades 去掉 trading_system_id 列（重建表，保留全部交易记录）
CREATE TABLE trades_without_system (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL DEFAULT 'XAUUSD',
  code TEXT,
  entry_time TEXT NOT NULL DEFAULT (datetime('now')),
  lots REAL NOT NULL DEFAULT 1.0,
  direction TEXT NOT NULL DEFAULT '多',
  timeframe TEXT NOT NULL DEFAULT '5M',
  trade_type TEXT,
  market_cycle TEXT,
  patterns TEXT,
  trade_logic TEXT,
  exit_type TEXT,
  return_amount REAL,
  risk_reward_ratio REAL DEFAULT 1.0,
  result TEXT,
  review TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  entry_price REAL,
  exit_price REAL
);
INSERT INTO trades_without_system (
  id, symbol, code, entry_time, lots, direction, timeframe, trade_type, market_cycle, patterns,
  trade_logic, exit_type, return_amount, risk_reward_ratio, result, review, created_at, updated_at,
  entry_price, exit_price
)
SELECT
  id, symbol, code, entry_time, lots, direction, timeframe, trade_type, market_cycle, patterns,
  trade_logic, exit_type, return_amount, risk_reward_ratio, result, review, created_at, updated_at,
  entry_price, exit_price
FROM trades;
DROP TABLE trades;
ALTER TABLE trades_without_system RENAME TO trades;
CREATE INDEX IF NOT EXISTS idx_trades_entry_time ON trades(entry_time);
CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades(symbol);
CREATE INDEX IF NOT EXISTS idx_trades_result_entry_time ON trades(result, entry_time DESC);

-- 4. share_links 只允许图片与图片文件夹两种分享目标（重建表，保留原有分享）
CREATE TABLE share_links_without_mindmap (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  target_type TEXT NOT NULL CHECK (target_type IN ('image', 'folder')),
  target_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  password_hash TEXT,
  password_salt TEXT,
  expires_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  burn_after_read INTEGER NOT NULL DEFAULT 0,
  burned_at TEXT,
  burn_access_hash TEXT
);
INSERT INTO share_links_without_mindmap (
  id, token, target_type, target_id, title, password_hash, password_salt, expires_at,
  access_count, last_accessed_at, revoked_at, created_at, burn_after_read, burned_at, burn_access_hash
)
SELECT
  id, token, target_type, target_id, title, password_hash, password_salt, expires_at,
  access_count, last_accessed_at, revoked_at, created_at, burn_after_read, burned_at, burn_access_hash
FROM share_links;
DROP TABLE share_links;
ALTER TABLE share_links_without_mindmap RENAME TO share_links;
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_links_token ON share_links(token);
CREATE INDEX IF NOT EXISTS idx_share_links_target ON share_links(target_type, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_share_links_expiry ON share_links(expires_at) WHERE revoked_at IS NULL;

-- 5. 清理脑图与规则专属的设置分类
DELETE FROM settings WHERE category IN ('mindmap_category', 'system_node_type', 'rule_category');
