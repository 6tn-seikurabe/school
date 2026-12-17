-- 運営の停止手段と告知（#30、#72）
--  - 生徒・クラスの一時停止（理由は決まったコードだけ。自由文は持たない）
--  - クラスへの告知（決まった種類だけ）
--  - 全体停止などの設定行（key='paused' があれば体験入学の受付を止める）
ALTER TABLE trial_students ADD COLUMN suspended_at TEXT;
ALTER TABLE trial_students ADD COLUMN suspend_reason TEXT;
ALTER TABLE trial_batches ADD COLUMN suspended_at TEXT;
ALTER TABLE trial_batches ADD COLUMN suspend_reason TEXT;
ALTER TABLE trial_batches ADD COLUMN notice_code TEXT;
ALTER TABLE trial_batches ADD COLUMN notice_at TEXT;
CREATE TABLE trial_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
