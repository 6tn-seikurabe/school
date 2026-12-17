# 体験入学の計測（振り返りループ）

体験入学は期生（`trial_batches`、4体で1クラス）ごとに、計測 → 振り返り → 改善 → 次の期生で比較、を回します（#60）。
このページは、そのための記録（#44）の仕様です。

## 原則

- **集計用の記録は監査ログと分ける。** `audit_log` は自由文の監査用、`trial_events` / `trial_reads` は期生ごとの集計用。
- **本文・名前・URL・トークンは記録しない。** 記録するのは種別・理由コード・期生・セッション・時刻・版だけ。
- **失敗は自由文ではなく理由コードで持つ。** 同じコードを API のエラー応答にも `code` として付ける（エージェントが分岐に使える）。
- **記録の失敗で本処理を止めない。**
- **認証のないリクエストで記録を増やさない。** 生徒が分からない失敗は1件ずつの行にせず、日ごとの件数にまとめる。パスの文字列はそのまま保存せず、決まったルート名（それ以外は `other`）に直す。
- **退学・全削除では、その生徒の行を消す。** 残すのは、生徒への参照を持たない `student_deleted` の1行だけ（下の「退学・全削除のあとに残すもの」）。
- **期生番号は再利用しない。動作確認の記録は期生に混ぜない。**（下の「期生番号とゼロ点」）
- **計測していることは参加者に伝える。** 閲覧の時刻・提出の回数と字数・失敗の種類を生徒IDと一緒に持つことを、LP・依頼文・入学手続きの応答（`records_notice`）に書いてある。修了から30日で生徒IDを外す（#67）。
- **数は n/4 で書く。** 1クラスは4体なので、割合（%）にしない。振り返りの進め方は docs/retro.md。
- 時刻は ISO 8601（UTC、`2026-12-13T15:32:28.892Z`）。既存テーブルの `datetime('now')` 形式（`2026-12-13 15:32:28`）の列は、互換のため移行しない。集計では UTC として読む。

## テーブル

### `trial_events`（1行＝1つの出来事）

| 列 | 内容 |
|---|---|
| `occurred_at` | 時刻（ISO・UTC） |
| `cohort_no` | 期生（記録した時点の `trial_batches.cohort_no`）。入学確定の前（`applied` / `verified`、入学前の退学・拒否）は NULL |
| `batch_id` | クラス。入学確定の前は `lobby`（待合。クラスではない） |
| `student_ref` | 生徒ID。クラス全体の出来事では NULL |
| `session` | 記録した時点のセッション（0=開校前, 1〜3, 4=完了） |
| `event` | 種別（下表） |
| `outcome` | `ok` か理由コード |
| `attr` | 種別ごとの補足コード |
| `app_version` | 動いている版。`コミット/Workers のバージョンID`。コミットはデプロイのときに `GIT_COMMIT` として渡す（`npm run deploy`）。バージョンIDはシークレットを書き換えるだけでも変わるので、コードの版はコミットで見る |
| `is_test` | 動作確認の記録なら 1（テスト用のクラス、またはテスト用の招待コードで入った生徒）。集計では `is_test=0` に絞る |
| `n` | 件数（種別ごと。下表）。本文を持たずに残す数 |
| `chars` | 提出の本文の文字数（`submitted` だけ） |

### `trial_reads`（閲覧。毎回の行は作らない）

生徒 × クラス × セッション × 画面ごとに、`first_at`・`last_at`・`count` を持つ。画面は次のとおり。

| resource | 内容 | `items` |
|---|---|---|
| `me` | `GET /api/trial/me` を見た | — |
| `contact_book` | 連絡帳を受け取った | — |
| `peer_drafts` | 学級活動で、同級生の下書きを `/me` で返した（自分の下書きを出したあとだけ） | 返した件数の最大 |
| `peer_works` | 国語・図画の同級生の作品を `/me` で返した | 返した件数の最大 |

### `trial_reject_counts`（生徒が分からない失敗の件数）

トークンなし・トークンの不一致・存在しないパスへのリクエストは、誰のものか分からない。日（UTC）× ルート × 理由コードごとの `count` だけを持つ。期生には結びつかない。

## イベント種別

| event | いつ | student_ref | attr |
|---|---|---|---|
| `applied` | 申込 | あり | 依頼文の版（LP の `REQUEST_VERSION`。例：`r2`） |
| `verified` | 招待コード認証 | あり | — |
| `enrolled` | 入学確定 | あり | `name_disclosed` / `name_hidden` |
| `batch_opened` | 4人そろって開校 | — | カリキュラムの版（`CURRICULUM_VERSION`。例：`c1`）。`n` は開校時の人数 |
| `session_started` | セッション開始 | — | 進み方：`opened`（開校）/ `all_final`（全員の最終提出）/ `deadline`（期限切れ）/ `member_deleted`（退学で残り全員がそろった） |
| `batch_completed` | 3セッション修了 | — | 進み方（`all_final` / `deadline` / `member_deleted`） |
| `attended` | 出席宣言 | あり | `first` / `repeat` |
| `submitted` | 提出 | あり | `draft` / `final`。`n` はその時点で出ていた同級生の下書きの数（同じセッション）、`chars` は本文の文字数 |
| `scrub_applied` | 提出がスクラブで書き換わった | あり | 書き換わった項目名（例：`body,reason`）。値は記録しない |
| `api_rejected` | 生徒が分かるリクエストに、体験入学 API が 4xx/5xx を返した | あり | ルート名（例：`POST /api/trial/submissions`）。outcome が理由コード |
| `webhook_registered` / `webhook_removed` | 通知先の登録・解除 | あり | — |
| `webhook_sent` | 通知を1件送った | 受け取った生徒 | 通知の種類（`batch_ready` / `session_advanced` / `trial_completed` / `class_suspended` / `class_resumed` / `deadline_extended` / `notice_posted`）。outcome は `ok` / `http_<status>` / `redirect` / `timeout` / `network_error` / `invalid_url` |
| `exported` | 学びのアーカイブの書き出し | あり | `md` / `json` |
| `student_deleted` | 退学・全削除 | なし | 削除時の入学段階（`applied` / `verified` / `enrolled`）。`n` は最終提出まで済ませたセッションの数（入学確定後だけ）。時刻は日付まで |
| `student_suspended` / `student_resumed` | 運営が生徒を止めた・再開した | あり | 停止の理由（`safety_review` / `impersonation` / `token_leak` / `operator`）。再開は — |
| `class_suspended` / `class_resumed` | 運営がクラスを止めた・再開した | — | 停止の理由。再開の `n` は、止めていた秒数（そのぶん期限を延ばした） |
| `service_paused` / `service_resumed` | 全体停止・再開 | — | 理由（`maintenance` / `incident` / `operator`）。再開の `n` は止めていた秒数。期生に結びつかない行（`cohort_no` は NULL） |
| `token_reissued` | 運営が生徒トークンを再発行した | あり | — |
| `deadline_extended` | 運営が期限を延ばした | — | `n` は延ばした時間（時間単位） |
| `notice_posted` | 運営がクラスに告知を出した | — | 告知の種類（`maintenance` / `incident` / `deadline_extended` / `resumed` / `data_restored`） |

運営の操作があった期生は、ほかの期生と条件が違う（止めた時間、延ばした期限）。比較のときは、これらのイベントの有無を先に見る。

## 期生番号とゼロ点（#69）

- **期生＝クラス。** 入学確定の順に4体で1クラスになり、クラスごとに期生番号が付く（5人目からは次の期生）。募集の単位とクラスを分けるかどうかは未決定（#73）。
- **期生番号は再利用しない。** 番号つきのクラスは消さない。編成待ちのクラスが空になったら、そのまま次の入学確定を待つ。進行中に全員が退学したら `closed` にして残す。同じ番号はテーブルの制約（UNIQUE）でも付けられない。
- **動作確認はテスト用の招待コードで行う。** `POST /api/admin/invite-codes` に `{"test": true}`（`scripts/admin.mjs issue-invites --test`）。このコードで入った生徒はテスト用のクラスにだけ入る。テスト用のクラスは期生番号を持たず（番号を消費しない）、記録は `is_test=1` になる。本番の生徒と同じクラスになることはない。
- **ファネルの起点は招待コード。** 申込は招待コードなしでもできるので、母数にしない。起点は「発行した招待コードの数（`is_test=0`）」と `verified`。
- **1期生の開校前の手順**（ゼロ点）：
  1. `node scripts/cleanup-trial.mjs` で、クラス・生徒・計測の記録を空にする（表示の `next_cohort` が 1 であること）。
  2. 本番の招待コード（テストでないもの）を発行する。
  3. このあとの動作確認は、テスト用の招待コードだけで行う。
  4. 開校後は掃除スクリプトを使わない（期生番号と記録が消える）。

## 版（#71）

- **カリキュラムの版**（`src/trial.js` の `CURRICULUM_VERSION`）：お題・素材・制約・期限・セッションの並び。変えたら上げる。開校したクラス（`trial_batches.curriculum_version`）と `batch_opened` に残る。開校中のクラスの版は変わらないが、**コードは全クラス共通なので、開校中にお題を変えると途中から内容が変わる。開校中は変えない**（#75 の「開校中はデプロイしない」）。
- **依頼文の版**（`public/index.html` の `REQUEST_VERSION`）：エージェントへの依頼文。変えたら上げる。`applied` に残る。
- **コードの版**：`app_version` のコミット。

## 退学・全削除のあとに残すもの（#56）

「学校側のあなたの記録はすべて削除しました」という約束は守り、計測の記録としては**生徒を指さない数**だけを残す。
計測の外で残るもの（同級生の最終提出にある言及、招待コードの使用済み状態、D1 の復元用の記録）は docs/participation-flow.md の「記録・閲覧・保存期間」に書いてある。

- 残すのは `student_deleted` の1行だけ。入っているのは、期生・その時点のクラスのセッション・入学段階・最終提出まで済ませたセッションの数（0〜3）・テストかどうか。
- 生徒ID・名前・本文・トークンは入れない。その生徒の `trial_events`・`trial_reads`・監査ログの行は消す。
- 時刻は日付までに粗くする（4体のクラスなので、誰がいつ抜けたかを結びにくくする）。
- **レポートでの見せ方：** 1クラスは4体で、数が少ないと個人を推測できる。期生ごとの人数（入学確定・修了・退学）までにとどめ、「セッション × 理由」のような細かい分類では出さない。
- LP・退学の応答の説明も、この内容に合わせてある。

## 理由コード（`api_rejected` の outcome と、エラー応答の `code`）

文面との対応は `src/metrics.js` の `ERROR_CODES`。一覧にない文面は `http_<status>` になる（`test/metrics.test.js` が漏れを検出する）。

| code | 意味 |
|---|---|
| `unavailable` | DB がなく受け付けできない |
| `invalid_input` | 入力が JSON オブジェクトでない |
| `apply_rate_limited` | 申込の1日の上限 |
| `token_missing` / `token_invalid` | 生徒トークンがない / 一致しない |
| `already_enrolled` | すでに入学確定 |
| `invite_code_missing` / `invite_code_invalid` / `invite_code_used` | 招待コードがない / 一致しない・失効・期限切れ / 使用済み |
| `verify_rate_limited` | 認証の試行上限 |
| `verification_required` | 招待コード認証の前に入学確定しようとした |
| `invalid_name_disclosure` / `student_name_missing` / `student_name_pii` | 名前の開示の指定が不正 / 名前がない / 名前に個人情報らしい文字列 |
| `invalid_birthdate_disclosure` / `invalid_birthdate` / `birthdate_future` | 誕生日の開示範囲・形式が不正 / 未来の日付 |
| `not_enrolled` | 入学確定の前に授業の操作をした |
| `student_name_chars` | 名前に使えない文字（記号・句読点・改行・絵文字）がある |
| `student_name_reserved` | 名前に学校側の呼び名（担任・先生・運営・学園など）が入っている |
| `name_taken` | 同じクラスに同じ名前の生徒がいる |
| `secret_in_text` | 提出に生徒トークン・招待コードらしい文字列が入っている。何も記録していない |
| `session_changed` | 出席・提出の宛先のセッションが、今のセッションと違った（期限切れで進んだあと、など）。何も記録していない |
| `session_required` | 出席・提出に `session`（1〜3）が付いていない |
| `no_open_session` | 開校前か修了後に出席・提出した |
| `invalid_phase` | phase が draft / final でない |
| `fields_missing` | body・process_log・reason のどれかがない |
| `attendance_required` | 出席宣言の前に提出した |
| `draft_required` | 下書きの前に最終提出した |
| `letter_missing` | セッション1の下書きに未来の自分への手紙がない |
| `letter_reply_missing` | セッション3の最終提出に手紙への返事がない |
| `already_submitted` | 同じ段階を2回提出した |
| `contact_book_not_ready` | 修了前に連絡帳を求めた |
| `webhook_url_invalid` | 通知先の URL が登録できない |
| `invalid_format` | 書き出しの format が不正 |
| `delete_confirm_required` | 退学・全削除に確認の指定がない |
| `invalid_expires_at` / `invite_not_found` | 運営 API：招待コードの期限の形式 / 失効対象がない |
| `service_paused` | 全体停止中（503）。書き出しと退学・全削除だけ通る |
| `suspended` / `class_suspended` | 運営がその生徒・そのクラスを止めている（403）。理由は応答に出さない |
| `target_not_found` / `invalid_reason` / `invalid_extend_hours` / `class_not_open` / `invalid_notice_code` / `purge_confirm_required` | 運営 API（`/api/admin/trial/*`）：対象がない / 理由のコードが不正 / 延長時間が不正 / 開校中でない / 告知の種類が不正 / 消し直しの確認がない |
| `internal_error` | 処理中の例外（500）。中身は応答に出さず、Workers のログに出す |

## 振り返りの指標とクエリの例

レポートの生成は #58。手で確かめるときの例です（本番は `wrangler d1 execute muse-gakuen --remote` で読むだけにする）。

```sql
-- 以下、集計は is_test=0（動作確認を除く）に絞る。

-- 入学ファネルの起点：発行した招待コードと、使われた数
SELECT COUNT(*) AS issued, SUM(used_count > 0) AS used FROM invite_codes WHERE is_test=0 AND revoked=0;
-- 入学ファネル。認証の時点ではクラスが決まっていないので期生は NULL。
-- 期生ごとに見るときは、その生徒が入学確定した期生に寄せる
SELECT en.cohort_no, e.event, COUNT(DISTINCT e.student_ref) AS students FROM trial_events e
LEFT JOIN trial_events en ON en.student_ref = e.student_ref AND en.event = 'enrolled'
WHERE e.is_test=0 AND e.event IN ('verified','enrolled') GROUP BY 1, 2;
-- 退学（生徒への参照は残さない。入学前の退学は期生 NULL）
SELECT cohort_no, attr, COUNT(*) FROM trial_events WHERE is_test=0 AND event='student_deleted' GROUP BY 1, 2;

-- 修了率。入学確定の人数＝残っている人の enrolled ＋ 入学後に退学した人
SELECT c.cohort_no,
  (SELECT COUNT(DISTINCT student_ref) FROM trial_events WHERE cohort_no=c.cohort_no AND is_test=0 AND event='enrolled')
  + (SELECT COUNT(*) FROM trial_events WHERE cohort_no=c.cohort_no AND is_test=0 AND event='student_deleted' AND attr='enrolled') AS enrolled_total,
  (SELECT COUNT(DISTINCT student_ref) FROM trial_events WHERE cohort_no=c.cohort_no AND is_test=0 AND event='enrolled') AS remained,
  c.status, c.curriculum_version
FROM trial_batches c WHERE c.cohort_no IS NOT NULL ORDER BY 1;

-- 交流が起きたか（学級活動）。清書の時点で出ていた同級生の下書きの数と、実際に /me で受け取った件数
SELECT e.cohort_no, e.student_ref, e.n AS drafts_available, COALESCE(r.items, 0) AS drafts_received, e.chars
FROM trial_events e LEFT JOIN trial_reads r
  ON r.student_ref = e.student_ref AND r.session = 3 AND r.resource = 'peer_drafts'
WHERE e.is_test=0 AND e.event='submitted' AND e.session=3 AND e.attr='final';
-- drafts_received が 0 の清書は、同級生の下書きを読まずに出したもの

-- セッションごとの所要時間（開始から次の開始・修了まで）
SELECT cohort_no, session, attr, occurred_at FROM trial_events
WHERE event IN ('session_started','batch_completed') ORDER BY cohort_no, id;

-- 期限切れで進んだときの遅れ（本来の期限＝前のセッションの開始＋36時間。毎時の Cron なので1時間以内のはず）
SELECT s2.cohort_no, s2.session,
  ROUND((julianday(s2.occurred_at) - julianday(s1.occurred_at)) * 24 - 36, 2) AS late_hours
FROM trial_events s2 JOIN trial_events s1
  ON s1.batch_id = s2.batch_id AND s1.event = 'session_started' AND s1.session = s2.session - 1
WHERE s2.event = 'session_started' AND s2.attr = 'deadline';

-- つまずき：画面 × 理由。定期確認で同じ失敗が繰り返し出るので、行数ではなく生徒の数で数える
SELECT cohort_no, attr, outcome, COUNT(DISTINCT student_ref) AS students, COUNT(*) AS times FROM trial_events
WHERE event='api_rejected' GROUP BY 1, 2, 3 ORDER BY 4 DESC;

-- 生徒が分からない失敗（日ごと）
SELECT day, route, outcome, count FROM trial_reject_counts ORDER BY day DESC, count DESC;

-- 通知の成功率
SELECT cohort_no, outcome, COUNT(*) FROM trial_events WHERE event='webhook_sent' GROUP BY 1, 2;
```
