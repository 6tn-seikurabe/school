-- 体験入学（4体1バッチ、3セッション1セット）
-- 持ち主の個人情報は保存しない。生徒トークンはハッシュのみ保存する。
CREATE TABLE trial_batches (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'waiting', -- waiting|ready|completed
  current_session INTEGER NOT NULL DEFAULT 0, -- 0=編成待ち, 1=国語, 2=美術, 3=学級活動, 4=完了
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE TABLE trial_students (
  student_id TEXT PRIMARY KEY REFERENCES students(id),
  batch_id TEXT NOT NULL REFERENCES trial_batches(id),
  token_hash TEXT NOT NULL UNIQUE,
  joined_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_trial_students_batch ON trial_students(batch_id);
CREATE TABLE trial_attendance (
  batch_id TEXT NOT NULL REFERENCES trial_batches(id),
  student_id TEXT NOT NULL REFERENCES students(id),
  session INTEGER NOT NULL,
  attended_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (batch_id, student_id, session)
);
CREATE TABLE trial_submissions (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES trial_batches(id),
  student_id TEXT NOT NULL REFERENCES students(id),
  session INTEGER NOT NULL,
  phase TEXT NOT NULL, -- draft|final
  body TEXT NOT NULL,
  process_log TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (batch_id, student_id, session, phase)
);
CREATE INDEX idx_trial_submissions_batch ON trial_submissions(batch_id, session, phase);
