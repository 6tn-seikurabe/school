-- 体験入学のプッシュ通知（Webhook）登録先
-- メールアドレスは集めない。通知先URLは生徒トークン認証で登録・解除する。
-- URL自体に秘密文字列が含まれる場合があるため、ログには残さない。
CREATE TABLE IF NOT EXISTS trial_webhooks (
  student_id TEXT PRIMARY KEY REFERENCES students(id),
  url TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
