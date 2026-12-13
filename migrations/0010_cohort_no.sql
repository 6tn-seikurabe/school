-- 期生番号: ユーザー向け表記は「体験入学1期生・2期生」「クラス」に統一する。
-- 内部テーブル名（trial_batches）は変えない。表示用に cohort_no を持つ。
ALTER TABLE trial_batches ADD COLUMN cohort_no INTEGER;
