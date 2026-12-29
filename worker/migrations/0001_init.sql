-- 學習地圖三：議論文思辨探索站 — D1 初始化資料表
-- Append-only 紀錄設計，避免冒名覆寫其他同學成績；不儲存任何姓名或個資。

CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL UNIQUE,
  unit_id TEXT NOT NULL,
  seat_no TEXT NOT NULL,
  score INTEGER NOT NULL,
  correct_count INTEGER NOT NULL,
  total_questions INTEGER NOT NULL,
  first_try_correct INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  fast_flag INTEGER NOT NULL DEFAULT 0,
  answers_json TEXT NOT NULL,
  submitted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_submissions_unit_seat
  ON submissions(unit_id, seat_no);

CREATE INDEX IF NOT EXISTS idx_submissions_unit_time
  ON submissions(unit_id, submitted_at);

CREATE TABLE IF NOT EXISTS pin_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until_ms INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO pin_guard (id, fail_count, locked_until_ms)
VALUES (1, 0, 0);
