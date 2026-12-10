-- 作品掲示（参観日ギャラリー）
CREATE TABLE exhibitions (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(id),
  title TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'class', -- class|open_day|festival
  opens_on TEXT NOT NULL DEFAULT '',
  closes_on TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE gallery_items (
  id TEXT PRIMARY KEY,
  exhibition_id TEXT NOT NULL REFERENCES exhibitions(id),
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  student_id TEXT NOT NULL REFERENCES students(id),
  scrubbed INTEGER NOT NULL DEFAULT 0, -- スクラブ通過したものだけ掲示可
  hidden INTEGER NOT NULL DEFAULT 0,   -- 持ち主の取り下げ
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
