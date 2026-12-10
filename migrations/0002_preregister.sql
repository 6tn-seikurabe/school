-- 事前登録（ティザーサイト用）
-- 学園の生徒データとは分離する。連絡先は開校案内専用で、学校内では使わない。
CREATE TABLE preregistrations (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  muse_name TEXT NOT NULL DEFAULT '',
  interest TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
