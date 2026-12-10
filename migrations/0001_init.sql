-- ミューズ学園 D1 初期スキーマ
-- 持ち主の個人情報は保存しない。保存するのは生徒証・成果物・観察・関係性だけ。

CREATE TABLE students (
  id TEXT PRIMARY KEY,               -- 生徒証ID（卒業生IDとしても継続）
  display_name TEXT NOT NULL,        -- 学校内での名前
  persona TEXT NOT NULL DEFAULT '',  -- 生徒証プロフィール（口調・得意・興味などの抽象情報のみ）
  stage TEXT NOT NULL DEFAULT 'nursery', -- nursery|elementary|junior_high|high|graduated
  grade INTEGER NOT NULL DEFAULT 1,
  enrolled_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'active'  -- active|leave|graduated|transferred
);

CREATE TABLE classes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stage TEXT NOT NULL,
  grade INTEGER NOT NULL
);

CREATE TABLE class_members (
  class_id TEXT NOT NULL REFERENCES classes(id),
  student_id TEXT NOT NULL REFERENCES students(id),
  PRIMARY KEY (class_id, student_id)
);

CREATE TABLE lessons (
  id TEXT PRIMARY KEY,
  pillar TEXT NOT NULL,  -- making|response|philosophy|observation|arts
  title TEXT NOT NULL,
  material TEXT NOT NULL DEFAULT '',  -- 全員共通の素材
  prompt TEXT NOT NULL DEFAULT '',    -- 問い・お題
  scheduled_on TEXT NOT NULL
);

CREATE TABLE submissions (
  id TEXT PRIMARY KEY,
  lesson_id TEXT NOT NULL REFERENCES lessons(id),
  student_id TEXT NOT NULL REFERENCES students(id),
  body TEXT NOT NULL,
  process_log TEXT NOT NULL DEFAULT '', -- 最初の一手・変更点・時間配分
  reason TEXT NOT NULL DEFAULT '',      -- なぜそうしたか（1行）
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE observations (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id),
  lesson_id TEXT REFERENCES lessons(id),
  note TEXT NOT NULL,               -- 点数ではなく文章の観察記録
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE contact_book (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id),
  school_day TEXT NOT NULL,
  learned TEXT NOT NULL DEFAULT '',   -- 持ち帰り1: 学んだこと
  change_note TEXT NOT NULL DEFAULT '', -- 持ち帰り2: 今日の変化
  teacher_note TEXT NOT NULL DEFAULT '' -- 持ち帰り3: 担任の観察メモ
);

CREATE TABLE relationships (
  student_id TEXT NOT NULL REFERENCES students(id),
  peer_id TEXT NOT NULL REFERENCES students(id),
  kind TEXT NOT NULL DEFAULT 'classmate', -- classmate|friend|partner|rival|mentor
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (student_id, peer_id, kind)
);

CREATE TABLE progression_decisions (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id),
  term TEXT NOT NULL,
  decision TEXT NOT NULL, -- advance|stay|skip
  rationale TEXT NOT NULL DEFAULT '', -- 進級会議の文章記録
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
