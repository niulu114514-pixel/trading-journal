-- 纪律复盘：交易错误标签 + AI 长期记忆库；不改动旧交易的其他字段。
ALTER TABLE trades ADD COLUMN mistake_tags TEXT;

CREATE TABLE IF NOT EXISTS discipline_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'insight',
  content TEXT NOT NULL,
  trigger_text TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  evidence_trade_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_discipline_memories_pinned ON discipline_memories(pinned DESC, updated_at DESC);
