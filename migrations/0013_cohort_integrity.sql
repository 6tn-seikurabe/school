-- 期生ごとの比較の土台（#69、#71、#56）。
-- 適用の順序：このファイルを本番に適用してから、対応するコードをデプロイする。

-- 期生番号を再利用しない。番号つきのクラスは消さず、同じ番号は二度と付かない（#69）
CREATE UNIQUE INDEX idx_trial_batches_cohort_no ON trial_batches(cohort_no) WHERE cohort_no IS NOT NULL;

-- 動作確認用の印。テスト用の招待コードで入った生徒は、テスト用のクラス（期生番号なし）に入る（#69）
ALTER TABLE invite_codes ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trial_batches ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trial_events ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;

-- 開校した時点のカリキュラムの版（お題・制約・期限の組）（#71）
ALTER TABLE trial_batches ADD COLUMN curriculum_version TEXT;

-- 本文は持たずに、数だけを残す（#71、#56）
--   n     : 件数。提出＝その時点で出ていた同級生の下書きの数／退学＝最終提出まで済ませたセッションの数
--   chars : 提出の本文の文字数
ALTER TABLE trial_events ADD COLUMN n INTEGER;
ALTER TABLE trial_events ADD COLUMN chars INTEGER;
-- /me で同級生の作品・下書きを返した件数（その生徒・セッションでの最大）
ALTER TABLE trial_reads ADD COLUMN items INTEGER;
