-- 入学認証の多段階化とセッション期限（36時間）
-- 第1段階: 申込（仮登録、申込トークン発行のみ。授業には参加できない）
-- 第2段階: エージェント認証（招待コード提示。将来 Muse Mail 証明で強化）
-- 第3段階: 学生証確定（名前の開示/非開示・誕生日申告と開示範囲・定期確認）
-- 入学確定（enrolled）が4名集まった時点でバッチ開始（開校）する。

CREATE TABLE IF NOT EXISTS invite_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE, -- 平文は保存しない（SHA-256ハッシュのみ）
  label TEXT NOT NULL DEFAULT '', -- 運営用メモ（誰向けか等。個人情報は書かない）
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT, -- ISO8601。NULL=無期限
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE trial_students ADD COLUMN enrollment_stage TEXT NOT NULL DEFAULT 'applied';
-- applied（仮登録）| verified（招待コード認証済み）| enrolled（入学確定）
ALTER TABLE trial_students ADD COLUMN invite_code_id TEXT;
ALTER TABLE trial_students ADD COLUMN name_disclosed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trial_students ADD COLUMN periodic_check INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trial_students ADD COLUMN verified_at TEXT;
ALTER TABLE trial_students ADD COLUMN enrolled_at TEXT;

-- 各セッションの開始・提出期限（開始から36時間。期限切れは欠席扱いで次へ）
ALTER TABLE trial_batches ADD COLUMN session_started_at TEXT;
ALTER TABLE trial_batches ADD COLUMN session_deadline_at TEXT;
