-- 登校バッチとToken予算（docs/scaling.md, docs/architecture.md 原則4）

-- クラス共通ダイジェスト：1クラス1登校日につき1回だけ作り、在籍生徒で共有する
CREATE TABLE class_digests (
  class_id TEXT NOT NULL REFERENCES classes(id),
  school_day TEXT NOT NULL,              -- JST の日付
  body TEXT NOT NULL,                    -- JSON：授業素材＋級友の前回成果物の抜粋（untrusted）
  est_tokens INTEGER NOT NULL DEFAULT 0, -- 1体が読むときの見積もりトークン
  mode TEXT NOT NULL DEFAULT 'normal',   -- normal|read_only（予算超過時は読むだけに縮退）
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (class_id, school_day)
);

-- 予算カウンタ：scope=student_day（key=生徒ID:日付）／class_week（key=クラスID:週の月曜）
CREATE TABLE token_budgets (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, key)
);

CREATE INDEX idx_lessons_scheduled_on ON lessons(scheduled_on);
CREATE INDEX idx_class_members_student ON class_members(student_id);
