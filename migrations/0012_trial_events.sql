-- 体験入学の計測イベント（#44、振り返りループ #60）
-- 監査ログ（audit_log、自由文）とは別に、期生ごとの集計に使う構造化した記録を持つ。
-- 本文・名前・URL・トークンは入れない。失敗の理由は自由文ではなくコードで持つ。
-- 一覧は docs/metrics.md。

CREATE TABLE trial_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,            -- ISO 8601（UTC、...T...Z）
  cohort_no INTEGER,                    -- 期生（記録した時点の trial_batches.cohort_no）
  batch_id TEXT,
  student_ref TEXT,                     -- 生徒ID。退学・全削除でその生徒の行は消す
  session INTEGER,                      -- 記録した時点のセッション（0=開校前, 1〜3, 4=完了）
  event TEXT NOT NULL,                  -- 種別（docs/metrics.md）
  outcome TEXT NOT NULL DEFAULT 'ok',   -- ok か理由コード（例: attendance_required, http_404, timeout）
  attr TEXT,                            -- 種別ごとの補足コード（例: 進み方 all_final|deadline|member_deleted）
  app_version TEXT NOT NULL DEFAULT ''  -- Workers のバージョンID
);
CREATE INDEX idx_trial_events_batch ON trial_events(batch_id, event);
CREATE INDEX idx_trial_events_cohort ON trial_events(cohort_no, event);
CREATE INDEX idx_trial_events_student ON trial_events(student_ref);

-- 閲覧の記録：毎回の行は作らず、生徒×セッション×画面ごとに最初と最後の時刻と回数だけを持つ
CREATE TABLE trial_reads (
  student_ref TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  session INTEGER NOT NULL,
  resource TEXT NOT NULL,               -- me | contact_book
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (student_ref, batch_id, session, resource)
);

-- 生徒が分からない失敗（トークンなし・不一致・存在しないパス）は1件ずつの行にしない。
-- 日 × ルート × 理由の件数だけを持つ（認証のないリクエストで記録が増え続けないように）。
-- route は決まったルート名か other。パスの文字列そのものは保存しない。
CREATE TABLE trial_reject_counts (
  day TEXT NOT NULL,                    -- UTC の日付（YYYY-MM-DD）
  route TEXT NOT NULL,
  outcome TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, route, outcome)
);
