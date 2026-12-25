-- 交易纪律复盘：保存 AI 诊断结果与笔记上传状态；不保存任何 K 线原始数据。
CREATE TABLE IF NOT EXISTS discipline_reviews (
  trade_date TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'completed',
  summary TEXT NOT NULL DEFAULT '',
  verdict TEXT NOT NULL DEFAULT '',
  review_json TEXT NOT NULL DEFAULT '{}',
  markdown TEXT NOT NULL DEFAULT '',
  model TEXT,
  data_source TEXT,
  kline_meta TEXT NOT NULL DEFAULT '{}',
  input_fingerprint TEXT,
  note_memo_id TEXT,
  note_uploaded_at TEXT,
  note_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_discipline_reviews_updated ON discipline_reviews(updated_at DESC);
