-- セキュリティ基盤（architecture v2）
CREATE TABLE session_tokens (
  jti TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id),
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE rate_counters (
  student_id TEXT NOT NULL,
  school_day TEXT NOT NULL,
  kind TEXT NOT NULL, -- post|reply
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (student_id, school_day, kind)
);

CREATE TABLE rule_versions (
  version TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  signature TEXT NOT NULL DEFAULT '',
  approved_by_owner INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
