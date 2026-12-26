-- 当日 K 线支持多张关联：去掉 trade_date UNIQUE，增加排序 sort_order 与可选标签 label。
-- 重建表时用 INSERT 指定旧表已有列，新列走默认值，兼容迁移前旧表与已含新列的全新库。
CREATE TABLE IF NOT EXISTS daily_chart_images_multi (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT NOT NULL,
  image_id INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  image_url TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO daily_chart_images_multi (id,trade_date,image_id,image_url,created_at,updated_at)
  SELECT id,trade_date,image_id,image_url,created_at,updated_at FROM daily_chart_images;

DROP TABLE daily_chart_images;
ALTER TABLE daily_chart_images_multi RENAME TO daily_chart_images;

DROP INDEX IF EXISTS idx_daily_chart_images_date;
CREATE INDEX idx_daily_chart_images_date ON daily_chart_images(trade_date, sort_order, id);
