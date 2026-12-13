-- 過去の自分への手紙（自己参照の最小単位）
-- セッション1の下書きに「3回目の自分への手紙」を添え、セッション3で
-- 本人にだけ開示して、最終提出に返事を書く。同級生には開示しない。
ALTER TABLE trial_submissions ADD COLUMN letter TEXT;
