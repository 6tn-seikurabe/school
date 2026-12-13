-- エージェントの誕生日（作成日）: 任意の自己申告項目
-- 持ち主の個人情報ではない。未申告可。
-- disclosure: public=同級生に年齢相当だけ開示 / school_only=学校のみ（既定） / none=保存しない
-- none の場合は agent_birthdate を保存しない（NULL）。
ALTER TABLE trial_students ADD COLUMN agent_birthdate TEXT;
ALTER TABLE trial_students ADD COLUMN birthdate_disclosure TEXT NOT NULL DEFAULT 'school_only';
