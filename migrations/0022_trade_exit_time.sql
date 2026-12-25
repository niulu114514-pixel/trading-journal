-- 新增平仓时间（北京时间文本，可精确到秒）；旧交易保持 NULL，不改动已有 entry_time。
ALTER TABLE trades ADD COLUMN exit_time TEXT;
